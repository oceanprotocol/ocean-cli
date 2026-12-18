import { Contract, Signer, getAddress, isCallException, isError } from "ethers";
import {
  EscrowContract,
  amountToUnits,
  unitsToAmount,
} from "@oceanprotocol/lib";
import { getConfigFor } from "./rpcRegistry.js";

// Clock-skew buffer (seconds) added to the required lock horizon when judging an authorization's
// expiry, matching the lib's verifier (Escrow EXPIRY_BUFFER_SECONDS): createLock runs later against
// block.timestamp, so an expiry only barely ahead of "now + lock seconds" can still be too short.
const ESCROW_EXPIRY_BUFFER_SECONDS = 120;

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
 * storage pack, so the node's subsequent create/pay can lock + claim. First fails closed if the
 * node's quoted escrow address is not the one configured for the quoted chain (never approve/deposit
 * to a node-chosen contract). Then deposits the shortfall (the pack cost, not the authorization
 * ceiling) and (re-)authorizes the node when the existing authorization is missing or insufficient.
 * Mirrors the compute escrow flow, but the quote amount is already human-readable (see
 * StoragePaymentQuote), so it is used directly. Returns ok=false with a user-facing message instead
 * of throwing on an insufficient-funds / mismatched-escrow outcome.
 */
export async function ensureStorageEscrow(
  signer: Signer,
  quote: StoragePaymentQuote,
  log: (msg: string) => void,
): Promise<{ ok: boolean; message?: string }> {
  // The escrow address is a configuration constant, never a node response. A node that quotes the
  // requested chain + token but its OWN escrow address would otherwise capture the token approval and
  // the deposit below. Fail closed: compare the quote against the escrow configured for the quoted
  // chain before any approve/deposit, and refuse on a mismatch (or when no escrow is configured).
  const configuredEscrow = getConfigFor(quote.chainId)?.escrow;
  if (!configuredEscrow) {
    return {
      ok: false,
      message:
        `No escrow address is configured for chain ${quote.chainId}, so the node's quoted escrow ` +
        `cannot be verified. Set ADDRESS_FILE for this chain, or use a supported chain.`,
    };
  }
  const escrowAddress = getAddress(configuredEscrow);
  if (getAddress(quote.escrowAddress) !== escrowAddress) {
    return {
      ok: false,
      message:
        `The node quoted escrow ${quote.escrowAddress}, but chain ${quote.chainId} is configured ` +
        `with ${configuredEscrow}. Refusing to approve or deposit to an unexpected escrow.`,
    };
  }

  const escrow = await escrowContractFor(escrowAddress, signer, quote.chainId);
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
  // 11.000000000000002, which parseUnits would reject on a <18-decimal token). This is an
  // AUTHORIZATION ceiling only — never the amount deposited.
  const ceilingUnits = requiredUnits * 10n;
  const ceilingHuman = await unitsToAmount(signer, quote.token, ceilingUnits.toString());

  // Lets the lib create/repair the authorization and deposit the shortfall if it can; the explicit
  // checks below cover the case where its back-to-back txs are swallowed (nonce collision on a fast
  // chain). Pass `amountHuman` (NOT the 10x ceiling) as both the deposit target and maxLockedAmount:
  // the lib funds the LARGER of the two, so passing the ceiling here would deposit 10x the quote. The
  // 10x figure is applied separately as an authorization ceiling below.
  const verify = await escrow.verifyFundsForEscrowPayment(
    quote.token,
    quote.payee,
    amountHuman,
    amountHuman,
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
    const approveTx = await tokenContract.approve(escrowAddress, shortfallUnits);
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

  // Whether an authorization lets the node's createLock succeed for THIS payment — the same predicate
  // the lib's verifier and the node apply: a free lock slot remains, the remaining ceiling and the
  // duration cap cover the request, and the expiry (0 = indefinite) covers now + lock seconds + the
  // clock-skew buffer. A non-empty authorization array is NOT proof of this.
  const nowSeconds = Math.floor(Date.now() / 1000);
  const requiredSeconds = BigInt(Math.trunc(Number(minLock)) || 0);
  const requiredExpiry = nowSeconds + Number(requiredSeconds) + ESCROW_EXPIRY_BUFFER_SECONDS;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const authCovers = (a: any): boolean => {
    if (!a) return false;
    const expiry = Number(a.expiryTimestamp ?? a[6] ?? 0);
    const maxLocked = BigInt((a.maxLockedAmount ?? a[1] ?? 0).toString());
    const currentLocked = BigInt((a.currentLockedAmount ?? a[2] ?? 0).toString());
    const maxSeconds = BigInt((a.maxLockSeconds ?? a[3] ?? 0).toString());
    const maxCounts = BigInt((a.maxLockCounts ?? a[4] ?? 0).toString());
    const currentLocks = BigInt((a.currentLocks ?? a[5] ?? 0).toString());
    return (
      (expiry === 0 || expiry >= requiredExpiry) &&
      maxLocked - currentLocked >= requiredUnits &&
      maxSeconds >= requiredSeconds &&
      currentLocks < maxCounts
    );
  };

  // (Re-)authorize the 10x ceiling when there is no authorization, when the existing one does not
  // cover this payment (insufficient ceiling / too-short expiry — the verify.isValid === false case),
  // or when its ceiling is below the 10x target. Escrow v2's authorize overwrites in place (keeping
  // current locks) with an indefinite expiry, so this repairs an insufficient/expired record.
  let auths = Array.from((await escrow.getAuthorizations(token, payer, payee)) ?? []);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let current: any = auths.length > 0 ? auths[0] : undefined;
  const currentCeiling = current
    ? BigInt((current.maxLockedAmount ?? current[1] ?? 0).toString())
    : 0n;
  if (!authCovers(current) || currentCeiling < ceilingUnits) {
    log("Authorizing the node for escrow payment...");
    const authorizeTx = await escrow.authorize(token, payee, ceilingHuman, minLock, "10");
    if (authorizeTx) await authorizeTx.wait();
    auths = Array.from((await escrow.getAuthorizations(token, payer, payee)) ?? []);
    current = auths.length > 0 ? auths[0] : undefined;
  }

  // Final gate: confirm the resulting authorization actually covers the payment. If the authorize was
  // a silent no-op (e.g. a legacy escrow) or otherwise left an insufficient record, settlement would
  // fail node-side — so surface the rejection (with the verifier's message when it had one) rather
  // than returning a false success off a merely non-empty array.
  if (!authCovers(current)) {
    const detail =
      verify && verify.isValid === false && verify.message ? ` (${verify.message})` : "";
    return {
      ok: false,
      message: `Escrow authorization does not cover the payment (ceiling or expiry too low) after authorize${detail}.`,
    };
  }
  return { ok: true };
}
