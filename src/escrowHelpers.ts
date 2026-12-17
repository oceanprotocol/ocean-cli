import { Contract, Signer, getAddress, isCallException, isError } from "ethers";
import {
  EscrowContract,
  amountToUnits,
  unitsToAmount,
} from "@oceanprotocol/lib";

type AbiEntry = {
  type?: string;
  name?: string;
  outputs?: { components?: { name?: string }[] }[];
  [key: string]: unknown;
};

/**
 * The escrow ABI as a legacy (pre-v2) deployment answers it: `getAuthorizations` returns the
 * six-field `auth` tuple, without the trailing `expiryTimestamp` Escrow v2 added. Decoding a
 * legacy reply with the seven-field ABI overruns the returned data and throws, so reads must
 * use this shape. Everything else is left as-is. Pure.
 */
export function legacyEscrowAbi<T>(abi: T[]): T[] {
  return abi.map((entry) => {
    const item = entry as AbiEntry;
    if (item?.type !== "function" || item.name !== "getAuthorizations") {
      return entry;
    }
    return {
      ...item,
      outputs: (item.outputs ?? []).map((out) => ({
        ...out,
        components: (out.components ?? []).filter(
          (c) => c.name !== "expiryTimestamp",
        ),
      })),
    } as T;
  });
}

/**
 * A legacy escrow is one with no on-chain `version()` (the call reverts or returns no data) or
 * one that reports version 1; Escrow v2 returns 2. Any other failure (RPC down, timeout) is NOT
 * taken as "legacy": decoding a v2 reply with the six-field ABI would silently misread it, so
 * when in doubt the current ABI is kept.
 */
export async function isLegacyEscrow(
  address: string,
  signer: Signer,
): Promise<boolean> {
  const probe = new Contract(
    address,
    ["function version() view returns (uint16)"],
    signer,
  );
  try {
    return Number(await probe.version()) < 2;
  } catch (error) {
    return isCallException(error) || isError(error, "BAD_DATA");
  }
}

const AUTH_FIELDS = [
  "payee",
  "maxLockedAmount",
  "currentLockedAmount",
  "maxLockSeconds",
  "maxLockCounts",
  "currentLocks",
] as const;

/**
 * A six-field legacy authorization in the v2 shape: the same values by index and by name,
 * plus `expiryTimestamp` = 0 (indefinite) as the seventh. Needed because an ethers `Result`
 * THROWS on an out-of-range index, so the usual `auth.expiryTimestamp ?? auth[6] ?? 0`
 * fallback (here and inside the lib's funds check) cannot be applied to the raw tuple. Pure.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function withIndefiniteExpiry(auth: any): any {
  const values: unknown[] = AUTH_FIELDS.map((_, i) => auth[i]);
  values.push(0n);
  const named: Record<string, unknown> = { expiryTimestamp: 0n };
  AUTH_FIELDS.forEach((name, i) => (named[name] = values[i]));
  return Object.assign(values, named);
}

class LegacyEscrowContract extends EscrowContract {
  async getAuthorizations(
    token: string,
    payer: string,
    payee: string,
  ): Promise<any[]> {
    const raw = await super.getAuthorizations(token, payer, payee);
    return Array.from(raw ?? []).map(withIndefiniteExpiry);
  }
}

const legacyByEscrow = new Map<string, Promise<boolean>>();

/**
 * An `EscrowContract` whose authorization reads decode with the ABI matching the deployed
 * escrow version: the six-field tuple for a legacy escrow, the lib's default ABI otherwise.
 * Legacy authorizations come back in the v2 shape with `expiryTimestamp` = 0, so every reader
 * (the CLI and the lib's own funds check) sees them as indefinite. The version probe is
 * cached per chain and address.
 */
export async function escrowContractFor(
  address: string,
  signer: Signer,
  chainId: number,
): Promise<EscrowContract> {
  const escrowAddress = getAddress(address);
  const escrow = new EscrowContract(escrowAddress, signer, chainId);
  const key = `${chainId}:${escrowAddress}`;
  let legacy = legacyByEscrow.get(key);
  if (!legacy) {
    legacy = isLegacyEscrow(escrowAddress, signer);
    legacyByEscrow.set(key, legacy);
  }
  if (!(await legacy)) return escrow;
  return new LegacyEscrowContract(
    escrowAddress,
    signer,
    chainId,
    undefined,
    legacyEscrowAbi(escrow.getDefaultAbi()),
  );
}

/**
 * The escrow quote the node returns for a persistent-storage pack payment.
 * IMPORTANT: `amount` is already in HUMAN token units (NOT wei) — unlike the compute flow, it must
 * be passed to the escrow helpers as-is, never through `unitsToAmount`.
 */
export interface StoragePaymentQuote {
  escrowAddress: string;
  token: string;
  payee: string;
  amount: string;
  chainId: number;
  minLockSeconds: number;
}

/**
 * Make sure the signer has escrow funds + an authorization for `quote.payee` sufficient to pay for a
 * storage pack, so the node's subsequent create/pay can lock + claim. Deposits the shortfall and
 * authorizes the node when either is missing. Mirrors the compute escrow flow, but the quote amount
 * is already human-readable (see StoragePaymentQuote), so it is used directly. Returns ok=false with
 * a user-facing message instead of throwing on an insufficient-funds outcome.
 */
export async function ensureStorageEscrow(
  signer: Signer,
  quote: StoragePaymentQuote,
  log: (msg: string) => void,
): Promise<{ ok: boolean; message?: string }> {
  const escrow = await escrowContractFor(quote.escrowAddress, signer, quote.chainId);
  const amountHuman = quote.amount; // HUMAN units — do NOT unitsToAmount this.
  const minLock = String(quote.minLockSeconds);
  const payer = await signer.getAddress();
  const token = getAddress(quote.token);
  const payee = getAddress(quote.payee);

  const requiredUnits = BigInt(
    (await amountToUnits(signer, quote.token, amountHuman)).toString(),
  );
  // Authorize the node for 10x the pack cost so a renewal started before the previous lock settles is
  // not rejected. Computed in base units then formatted, to avoid float noise (e.g. 1.1*10 =
  // 11.000000000000002, which parseUnits would reject on a <18-decimal token).
  const ceilingHuman = await unitsToAmount(
    signer,
    quote.token,
    (requiredUnits * 10n).toString(),
  );

  // Lets the lib create/repair the authorization and deposit if it can; the explicit confirm below
  // covers the case where its back-to-back txs are swallowed (nonce collision on a fast chain). Keep
  // its verdict so a failure the manual checks don't catch still surfaces the lib's own message.
  const verify = await escrow.verifyFundsForEscrowPayment(
    quote.token,
    quote.payee,
    amountHuman,
    ceilingHuman,
    minLock,
    "10",
  );
  const availableUnits = async (): Promise<bigint> => {
    const funds = await escrow.getUserFunds(payer, token);
    return BigInt((funds.available ?? funds[0]).toString());
  };

  let available = await availableUnits();
  if (available < requiredUnits) {
    const shortfallUnits = requiredUnits - available;
    const shortfall = await unitsToAmount(
      signer,
      quote.token,
      shortfallUnits.toString(),
    );
    log(`Depositing ${shortfall} into escrow...`);
    const tokenContract = new Contract(
      quote.token,
      ["function approve(address spender, uint256 amount) returns (bool)"],
      signer,
    );
    const approveTx = await tokenContract.approve(
      getAddress(quote.escrowAddress),
      shortfallUnits,
    );
    await approveTx.wait();
    const depositTx = await escrow.deposit(quote.token, shortfall);
    if (depositTx) await depositTx.wait();
    available = await availableUnits();
  }
  if (available < requiredUnits) {
    const detail =
      verify && verify.isValid === false && verify.message ? ` (${verify.message})` : "";
    return {
      ok: false,
      message:
        `Escrow balance for token ${quote.token} is below the pack cost (${amountHuman}) and the ` +
        `deposit did not land${detail}. Deposit manually and retry:\n  npm run cli depositEscrow ${quote.token} ${amountHuman}`,
    };
  }

  let auths = await escrow.getAuthorizations(token, payer, payee);
  if (!auths || auths.length === 0) {
    log("Authorizing the node for escrow payment...");
    const authorizeTx = await escrow.authorize(token, payee, ceilingHuman, minLock, "10");
    if (authorizeTx) await authorizeTx.wait();
    auths = await escrow.getAuthorizations(token, payer, payee);
  }
  if (!auths || auths.length === 0) {
    const detail =
      verify && verify.isValid === false && verify.message ? ` (${verify.message})` : "";
    return {
      ok: false,
      message: `Escrow authorization for the node is missing after authorize${detail}.`,
    };
  }
  return { ok: true };
}
