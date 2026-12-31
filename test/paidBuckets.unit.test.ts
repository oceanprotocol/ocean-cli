import { expect } from "chai";
import { ConfigHelper, ProviderInstance } from "@oceanprotocol/lib";
import { Commands } from "../src/commands.js";
import { ensureStorageEscrow } from "../src/escrowHelpers.js";
import { clearConfigCache } from "../src/rpcRegistry.js";
import { out } from "../src/output.js";

// Offline unit tests for the paid persistent-storage bucket commands: request wiring, input
// validation, the fail-closed escrow gate, the pendingRecovery contract, and the human-amount
// pass-through. The lib (ProviderInstance) and the on-chain escrow step are stubbed, so nothing here
// needs a node or a chain. Follows the ProviderInstance-stubbing pattern of adminCommands.unit.test.ts.

const NODE = "http://127.0.0.1:8001";
const TOKEN = "0x0000000000000000000000000000000000000001";
const OTHER_TOKEN = "0x0000000000000000000000000000000000000002";
const WRITE_ADDR = "0x3333333333333333333333333333333333333333";

// A signer that never touches a chain: only provider.getNetwork is read (for the default chain id).
const fakeSigner = {
  getAddress: async () => "0x1111111111111111111111111111111111111111",
  provider: { getNetwork: async () => ({ chainId: 8996n }) },
} as any;

function makeQuote(over: Record<string, any> = {}) {
  return {
    packId: "medium",
    sizeGB: 10,
    durationDays: 30,
    chainId: 8996,
    token: TOKEN,
    escrowAddress: "0x4444444444444444444444444444444444444444",
    payee: "0x5555555555555555555555555555555555555555",
    cost: 9,
    amount: "9",
    minLockSeconds: 360,
    ...over,
  };
}

const LIB_PATCHED = [
  "initializePersistentStoragePayment",
  "createPersistentStorageBucket",
  "payPersistentStorageBucket",
  "listPersistentStoragePacks",
] as const;

describe("paid persistent-storage buckets (unit)", () => {
  const libOriginals: Record<string, any> = {};
  let outOriginals: Record<string, any>;
  let fails: Array<{ code: string; message: string }>;
  let results: Array<{ data: any; rendered?: string }>;
  // Last selection/quote seen by the stubs, for argument assertions.
  let initCalls: Array<{ selection: any; bucketId?: string }>;
  let createCalls: any[];
  let payCalls: Array<{ bucketId: string; selection: any }>;
  let listArgs: Array<number | undefined>;
  let escrowCalls: Array<{ quote: any }>;

  before(() => {
    for (const n of LIB_PATCHED) libOriginals[n] = (ProviderInstance as any)[n];
  });

  beforeEach(() => {
    process.env.NODE_URL = NODE;
    fails = [];
    results = [];
    initCalls = [];
    createCalls = [];
    payCalls = [];
    listArgs = [];
    escrowCalls = [];

    (ProviderInstance as any).initializePersistentStoragePayment = async (
      _url: string,
      _signer: any,
      selection: any,
      bucketId?: string,
    ) => {
      initCalls.push({ selection, bucketId });
      return makeQuote();
    };
    (ProviderInstance as any).createPersistentStorageBucket = async (
      _url: string,
      _signer: any,
      payload: any,
    ) => {
      createCalls.push(payload);
      return { bucketId: "bucket-1", ...payload };
    };
    (ProviderInstance as any).payPersistentStorageBucket = async (
      _url: string,
      _signer: any,
      bucketId: string,
      selection: any,
    ) => {
      payCalls.push({ bucketId, selection });
      return { bucketId };
    };
    (ProviderInstance as any).listPersistentStoragePacks = async (
      _url: string,
      chainId?: number,
    ) => {
      listArgs.push(chainId);
      return { packs: [] };
    };

    outOriginals = { fail: out.fail, result: out.result, info: out.info, warn: out.warn };
    out.fail = ((code: string, message: string) => {
      fails.push({ code, message });
    }) as any;
    out.result = ((data: any, render?: (d: any) => string) => {
      results.push({ data, rendered: render ? render(data) : undefined });
    }) as any;
    out.info = (() => {}) as any;
    out.warn = (() => {}) as any;
  });

  afterEach(() => {
    for (const n of LIB_PATCHED) (ProviderInstance as any)[n] = libOriginals[n];
    out.fail = outOriginals.fail;
    out.result = outOriginals.result;
    out.info = outOriginals.info;
    out.warn = outOriginals.warn;
    delete process.env.NODE_URL;
  });

  // Build a Commands with the escrow step injected (defaults to success; capture the quote it sees).
  function makeCommands(escrow: { ok: boolean; message?: string } = { ok: true }): Commands {
    // Inject a minimal config so the constructor skips ConfigHelper (no bundled 8996 config offline).
    const c = new Commands(fakeSigner, "8996", {} as any);
    // signerFor() resolves the payment-chain signer through the RPC registry, which is
    // empty offline (no RPC env / isolated config) and would throw "No RPC configured for
    // chain 8996". The paid path only forwards this signer to the injected escrow stub, so
    // return the fake signer and keep the test chain-free (mirrors the ensureEscrow stub).
    (c as any).signerFor = async () => fakeSigner;
    (c as any).ensureEscrow = async (_signer: any, quote: any) => {
      escrowCalls.push({ quote });
      return escrow;
    };
    return c;
  }

  // --- free mode (unchanged) ---

  it("createBucket free mode: no pack fields, no quote, no escrow", async () => {
    const c = makeCommands();
    await c.createBucket([null as any, undefined as any]);
    expect(initCalls).to.have.length(0);
    expect(escrowCalls).to.have.length(0);
    expect(createCalls).to.have.length(1);
    expect(createCalls[0]).to.deep.equal({ accessLists: [], writeAccessLists: [] });
    expect(fails).to.have.length(0);
  });

  // --- input validation (fails before any quote/escrow/node call) ---

  it("createBucket rejects --token without --packId", async () => {
    const c = makeCommands();
    await c.createBucket([null as any, undefined as any], { token: TOKEN });
    expect(fails[0]?.code).to.equal("INVALID_ARGUMENT");
    expect(initCalls).to.have.length(0);
    expect(createCalls).to.have.length(0);
  });

  it("createBucket rejects an invalid --chainId", async () => {
    const c = makeCommands();
    await c.createBucket([null as any, undefined as any], {
      token: TOKEN,
      packId: "medium",
      chainId: "1.5",
    });
    expect(fails[0]?.code).to.equal("INVALID_ARGUMENT");
    expect(initCalls).to.have.length(0);
  });

  it("createBucket rejects an invalid --write address", async () => {
    const c = makeCommands();
    await c.createBucket([null as any, undefined as any], { write: "0xnope" });
    expect(fails[0]?.code).to.equal("INVALID_ARGUMENT");
    expect(createCalls).to.have.length(0);
  });

  // --- paid create happy path + unit pass-through ---

  it("createBucket paid: quotes, confirms (--accept), funds, then creates with the pack fields", async () => {
    const c = makeCommands({ ok: true });
    await c.createBucket([null as any, undefined as any], {
      token: TOKEN,
      packId: "medium",
      chainId: "8996",
      accept: true,
    });
    expect(fails, JSON.stringify(fails)).to.have.length(0);
    expect(initCalls).to.have.length(1);
    expect(escrowCalls).to.have.length(1);
    // The HUMAN amount reaches the escrow step verbatim — no wei conversion at the command layer.
    expect(escrowCalls[0].quote.amount).to.equal("9");
    expect(createCalls).to.have.length(1);
    expect(createCalls[0].chainId).to.equal(8996);
    expect(createCalls[0].feeToken).to.equal(TOKEN);
    expect(createCalls[0].packId).to.equal("medium");
    // A paid create always carries an idempotency key (generated when not supplied) so it is retry-safe.
    expect(createCalls[0].idempotencyKey).to.match(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
  });

  it("createBucket paid: forwards a supplied --idempotency-key verbatim", async () => {
    const c = makeCommands({ ok: true });
    const key = "b1f1c0de-0000-4000-8000-000000000000";
    await c.createBucket([null as any, undefined as any], {
      token: TOKEN,
      packId: "medium",
      chainId: "8996",
      accept: true,
      idempotencyKey: key,
    });
    expect(fails, JSON.stringify(fails)).to.have.length(0);
    expect(createCalls[0].idempotencyKey).to.equal(key);
  });

  it("createBucket rejects an invalid --idempotency-key before charging", async () => {
    const c = makeCommands({ ok: true });
    await c.createBucket([null as any, undefined as any], {
      token: TOKEN,
      packId: "medium",
      chainId: "8996",
      accept: true,
      idempotencyKey: "not-a-uuid",
    });
    expect(fails[0]?.code).to.equal("INVALID_ARGUMENT");
    expect(escrowCalls).to.have.length(0);
    expect(createCalls).to.have.length(0);
  });

  it("createBucket free mode does NOT attach an idempotency key", async () => {
    const c = makeCommands();
    await c.createBucket([null as any, undefined as any]);
    expect(createCalls[0].idempotencyKey).to.equal(undefined);
  });

  // --- fail-closed ---

  it("createBucket does NOT create when escrow setup fails", async () => {
    const c = makeCommands({ ok: false, message: "deposit did not land" });
    await c.createBucket([null as any, undefined as any], {
      token: TOKEN,
      packId: "medium",
      accept: true,
    });
    expect(createCalls).to.have.length(0);
    expect(fails[0]?.code).to.equal("INSUFFICIENT_FUNDS");
  });

  it("payBucket does NOT pay when escrow setup fails", async () => {
    const c = makeCommands({ ok: false, message: "no auth" });
    await c.payBucket([null as any, "bucket-1", "8996", TOKEN, "medium"], { accept: true });
    expect(payCalls).to.have.length(0);
    expect(fails[0]?.code).to.equal("INSUFFICIENT_FUNDS");
  });

  // --- free packs (price 0): no escrow step ---

  it("createBucket free pack (price 0): creates with NO escrow step", async () => {
    (ProviderInstance as any).initializePersistentStoragePayment = async (
      _url: string,
      _signer: any,
      selection: any,
      bucketId?: string,
    ) => {
      initCalls.push({ selection, bucketId });
      return makeQuote({ cost: 0, amount: "0", packId: "free" });
    };
    const c = makeCommands({ ok: true });
    await c.createBucket([null as any, undefined as any], {
      token: TOKEN,
      packId: "free",
      chainId: "8996",
      accept: true,
    });
    expect(fails, JSON.stringify(fails)).to.have.length(0);
    expect(initCalls).to.have.length(1);
    expect(escrowCalls).to.have.length(0); // a free pack moves no funds
    expect(createCalls).to.have.length(1);
    expect(createCalls[0].packId).to.equal("free");
  });

  it("payBucket free pack (price 0): pays with NO escrow step", async () => {
    (ProviderInstance as any).initializePersistentStoragePayment = async (
      _url: string,
      _signer: any,
      selection: any,
      bucketId?: string,
    ) => {
      initCalls.push({ selection, bucketId });
      return makeQuote({ cost: 0, amount: "0", packId: "free" });
    };
    const c = makeCommands({ ok: true });
    await c.payBucket([null as any, "bucket-1", "8996", TOKEN, "free"], { accept: true });
    expect(fails, JSON.stringify(fails)).to.have.length(0);
    expect(escrowCalls).to.have.length(0);
    expect(payCalls).to.have.length(1);
  });

  // --- access-gated packs: advisory preflight must never block ---

  it("createBucket access-gated pack: advisory preflight does NOT block the create", async () => {
    (ProviderInstance as any).listPersistentStoragePacks = async (
      _url: string,
      chainId?: number,
    ) => {
      listArgs.push(chainId);
      return {
        packs: [
          {
            id: "medium",
            chainId: 8996,
            feeToken: TOKEN,
            sizeGB: 10,
            durationDays: 30,
            price: 9,
            accessList: [{ "8996": ["0x6666666666666666666666666666666666666666"] }],
          },
        ],
      };
    };
    const c = makeCommands({ ok: true });
    await c.createBucket([null as any, undefined as any], {
      token: TOKEN,
      packId: "medium",
      chainId: "8996",
      accept: true,
    });
    // Membership can't be confirmed offline, but the preflight is advisory: the flow still proceeds
    // (the node is authoritative and would 403 a real non-member).
    expect(createCalls).to.have.length(1);
    expect(fails).to.have.length(0);
  });

  // --- confirmation boundary ---

  it("createBucket refuses to pay without confirmation in non-TTY/JSON (no --accept)", async () => {
    const c = makeCommands({ ok: true });
    await c.createBucket([null as any, undefined as any], {
      token: TOKEN,
      packId: "medium",
    });
    // No --accept + non-TTY test runner => confirmation refused, nothing funded or created.
    expect(fails[0]?.code).to.equal("CONFIRMATION_REQUIRED");
    expect(escrowCalls).to.have.length(0);
    expect(createCalls).to.have.length(0);
  });

  // --- quote validation (node returned a different token than requested) ---

  it("createBucket aborts when the node quotes a different token", async () => {
    (ProviderInstance as any).initializePersistentStoragePayment = async () =>
      makeQuote({ token: OTHER_TOKEN });
    const c = makeCommands({ ok: true });
    await c.createBucket([null as any, undefined as any], {
      token: TOKEN,
      packId: "medium",
      accept: true,
    });
    expect(fails[0]?.code).to.equal("NODE_ERROR");
    expect(escrowCalls).to.have.length(0);
    expect(createCalls).to.have.length(0);
  });

  // --- pendingRecovery contract ---

  it("createBucket surfaces pendingRecovery with a valid payBucket recovery command, no throw", async () => {
    (ProviderInstance as any).createPersistentStorageBucket = async (
      _u: string,
      _s: any,
      payload: any,
    ) => ({ bucketId: "bucket-9", pendingRecovery: true, ...payload });
    const c = makeCommands({ ok: true });
    await c.createBucket([null as any, undefined as any], {
      token: TOKEN,
      packId: "medium",
      chainId: "8996",
      accept: true,
    });
    expect(fails).to.have.length(0);
    expect(results).to.have.length(1);
    const rendered = results[0].rendered ?? "";
    expect(rendered).to.match(/Do NOT re-create/);
    // The hint must be the real flag-based command, not positional args.
    expect(rendered).to.contain("payBucket bucket-9 -c 8996 -t " + TOKEN + " -p medium");
    expect(rendered).to.not.contain("Bucket created.");
  });

  // --- payBucket ---

  it("payBucket renews: passes bucketId to the quote and pays with the selection", async () => {
    const c = makeCommands({ ok: true });
    await c.payBucket([null as any, "bucket-1", "8996", TOKEN, "large"], { accept: true });
    expect(fails, JSON.stringify(fails)).to.have.length(0);
    expect(initCalls[0].bucketId).to.equal("bucket-1");
    expect(payCalls).to.have.length(1);
    expect(payCalls[0].bucketId).to.equal("bucket-1");
    expect(payCalls[0].selection.packId).to.equal("large");
  });

  it("payBucket rejects missing args and a 0/empty chainId", async () => {
    let c = makeCommands();
    await c.payBucket([null as any, "", "8996", TOKEN, "p"], { accept: true });
    expect(fails[0]?.code).to.equal("INVALID_ARGUMENT");

    fails = [];
    c = makeCommands();
    await c.payBucket([null as any, "bucket-1", "", TOKEN, "p"], { accept: true });
    expect(fails[0]?.code).to.equal("INVALID_ARGUMENT"); // chainId "" must be rejected, not treated as 0
    expect(initCalls).to.have.length(0);
  });

  // --- listPacks ---

  it("listPacks passes a valid chainId and rejects a bad one", async () => {
    let c = makeCommands();
    await c.listPacks([null as any, "137"]);
    expect(listArgs).to.deep.equal([137]);

    listArgs = [];
    fails = [];
    c = makeCommands();
    await c.listPacks([null as any, "abc"]);
    expect(fails[0]?.code).to.equal("INVALID_ARGUMENT");
    expect(listArgs).to.have.length(0);

    listArgs = [];
    c = makeCommands();
    await c.listPacks([null as any, undefined as any]);
    expect(listArgs).to.deep.equal([undefined]);
  });

  // --- parseCsvAddresses (private; exercised via `as any`) ---

  it("parseCsvAddresses validates entries", () => {
    const c = makeCommands();
    const parse = (v?: string) => (c as any).parseCsvAddresses(v);
    expect(parse(undefined)).to.equal(undefined);
    expect(parse("  , ,")).to.equal(undefined);
    expect(parse(`${WRITE_ADDR}, ${WRITE_ADDR}`)).to.deep.equal([WRITE_ADDR, WRITE_ADDR]);
    // A bad entry fails closed (returns null, out.fail recorded).
    expect(parse("not-an-address")).to.equal(null);
    expect(fails[0]?.code).to.equal("INVALID_ARGUMENT");
  });
});

// The escrow address is a configuration constant, never a node response. These exercise the REAL
// ensureStorageEscrow (not the injected stub used above): a node that quotes the requested chain +
// token but its own escrow address must be rejected BEFORE any token approval/deposit. The guard
// returns before the signer or any contract is touched, so a signer that throws on first use proves
// no approval path was reached.
describe("ensureStorageEscrow escrow-address guard (unit)", () => {
  const CONFIGURED = "0x1000000000000000000000000000000000000001";
  const ATTACKER = "0x2000000000000000000000000000000000000002";
  const ESC_TOKEN = "0x3000000000000000000000000000000000000003";
  const ESC_PAYEE = "0x4000000000000000000000000000000000000004";
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let origGetConfig: any;

  // Force getConfigFor(chainId) to a controlled config, so the guard has a known configured escrow to
  // compare against without needing ADDRESS_FILE or a bundled chain. getConfigFor memoizes, so clear
  // its cache around the stub.
  function stubConfig(escrow: string | undefined) {
    origGetConfig = ConfigHelper.prototype.getConfig;
    ConfigHelper.prototype.getConfig = function () {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return (escrow ? { escrow } : {}) as any;
    };
    clearConfigCache();
  }

  afterEach(() => {
    if (origGetConfig) ConfigHelper.prototype.getConfig = origGetConfig;
    origGetConfig = undefined;
    clearConfigCache();
  });

  // A signer whose use (getAddress is the first signer touch, and it happens only AFTER the escrow
  // contract is built — past the point the guard must stop) flips a flag and throws.
  function trippingSigner(used: { value: boolean }) {
    return {
      getAddress: async () => {
        used.value = true;
        throw new Error("signer used — guard did not stop before the approval path");
      },
      provider: { getNetwork: async () => ({ chainId: 8996n }) },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any;
  }

  it("rejects a quote whose escrow differs from the configured escrow — no approval", async () => {
    stubConfig(CONFIGURED);
    const used = { value: false };
    const res = await ensureStorageEscrow(
      trippingSigner(used),
      {
        escrowAddress: ATTACKER,
        token: ESC_TOKEN,
        payee: ESC_PAYEE,
        amount: "9",
        chainId: 8996,
        minLockSeconds: 360,
      },
      () => {},
    );
    expect(res.ok).to.equal(false);
    expect(res.message).to.match(/Refusing to approve or deposit/i);
    expect(used.value, "no signer/approval path should run on a mismatch").to.equal(false);
  });

  it("rejects when no escrow is configured for the chain — no approval", async () => {
    stubConfig(undefined);
    const used = { value: false };
    const res = await ensureStorageEscrow(
      trippingSigner(used),
      {
        escrowAddress: ATTACKER,
        token: ESC_TOKEN,
        payee: ESC_PAYEE,
        amount: "9",
        chainId: 8996,
        minLockSeconds: 360,
      },
      () => {},
    );
    expect(res.ok).to.equal(false);
    expect(res.message).to.match(/No escrow address is configured/i);
    expect(used.value).to.equal(false);
  });
});
