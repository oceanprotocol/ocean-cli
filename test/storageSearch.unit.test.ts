import { expect } from "chai";
import {
  parseStorageSearchOptions,
  storageSearchOutcome,
} from "../src/helpers.js";
import { printStorageProviders } from "../src/commands.js";

// Offline unit tests for the pure pieces of `searchStorageProviders`: flag validation, the
// result-reporting decision (notably turning a swallowed DHT timeout into a failure), and the
// human renderer. No node, chain, or P2P network — mirrors the sibling compute search, whose
// pure helpers are likewise the only unit-tested part.

const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";

describe("parseStorageSearchOptions (unit)", () => {
  it("accepts a bare paid search (size only)", () => {
    expect(parseStorageSearchOptions({ size: "20" })).to.deep.equal({
      sizeGB: 20,
      free: false,
    });
  });

  it("accepts a paid search with a chain+token filter", () => {
    expect(
      parseStorageSearchOptions({ size: 8, chain: "8453", token: USDC }),
    ).to.deep.equal({ sizeGB: 8, free: false, chainId: 8453, token: USDC });
  });

  it("accepts a free search and drops any payment filter rule", () => {
    expect(parseStorageSearchOptions({ size: "5", free: true })).to.deep.equal({
      sizeGB: 5,
      free: true,
    });
  });

  it("rejects --chain/--token together with --free", () => {
    expect(() =>
      parseStorageSearchOptions({ size: "5", free: true, chain: "8453", token: USDC }),
    ).to.throw(/only to a paid search/);
    expect(() =>
      parseStorageSearchOptions({ size: "5", free: true, chain: "8453" }),
    ).to.throw(/only to a paid search/);
  });

  it("rejects a non-positive-integer / hex / exponent / empty size", () => {
    for (const size of ["0", "-3", "2.5", "abc", "", "0x10", "1e1", " "]) {
      expect(() => parseStorageSearchOptions({ size }), `size=${size}`).to.throw(
        /--size/,
      );
    }
  });

  it("rejects a size that loses precision or overflows Number()", () => {
    // 9007199254740993 rounds to …92, and 309 nines becomes Infinity — both would reach the
    // lookup as a different size, so they must be rejected, not silently coerced.
    for (const size of ["9007199254740993", "9".repeat(309)]) {
      expect(() => parseStorageSearchOptions({ size }), `size=${size}`).to.throw(
        /--size/,
      );
    }
  });

  it("rejects a half-specified payment filter (paid search)", () => {
    expect(() => parseStorageSearchOptions({ size: "5", chain: "1" })).to.throw(
      /given together/,
    );
    expect(() => parseStorageSearchOptions({ size: "5", token: USDC })).to.throw(
      /given together/,
    );
  });

  it("rejects a non-positive / non-integer chain id", () => {
    for (const chain of ["0", "-1", "1.5", "abc", "", "9007199254740993"]) {
      // chain "" with a token is treated as "no chain" + token => the together-rule fires first;
      // the others reach the chain-id check. "9007199254740993" rounds in Number(), so the
      // safe-integer guard rejects it rather than letting a wrong chain id through.
      expect(
        () => parseStorageSearchOptions({ size: "5", chain, token: USDC }),
        `chain=${chain}`,
      ).to.throw();
    }
  });

  it("rejects a malformed token address", () => {
    expect(() =>
      parseStorageSearchOptions({ size: "5", chain: "8453", token: "0xnothex" }),
    ).to.throw(/--token/);
  });
});

describe("storageSearchOutcome (unit)", () => {
  const base = (over: any = {}) => ({
    providers: [],
    providerIds: [],
    ...over,
  });
  const params = { sizeGB: 20, free: false };

  it("turns a timed-out (empty + partial) search into a NODE_UNREACHABLE failure", () => {
    const outcome = storageSearchOutcome(
      base({ partial: true, error: "aborted" }) as any,
      params,
      1000,
    );
    expect(outcome.status).to.equal("fail");
    if (outcome.status === "fail") {
      expect(outcome.code).to.equal("NODE_UNREACHABLE");
      expect(outcome.message).to.match(/incomplete|timed|SEARCH_TIMEOUT_MS/);
    }
  });

  it("a partial search that still found providers is only a warning", () => {
    const outcome = storageSearchOutcome(
      base({
        providers: [{ node: { nodeId: "x" }, paid: true, packs: [{}] }],
        providerIds: ["x"],
        partial: true,
      }) as any,
      params,
      1000,
    );
    expect(outcome.status).to.equal("ok");
    if (outcome.status === "ok") expect(outcome.warn).to.match(/incomplete/);
  });

  it("a clean empty result explains announced-but-unconfirmed vs nothing-announced", () => {
    const announced = storageSearchOutcome(
      base({ providerIds: ["a", "b"] }) as any,
      params,
      1000,
    );
    expect(announced.status).to.equal("ok");
    if (announced.status === "ok")
      expect(announced.emptyMessage).to.match(/did not back it/);

    const none = storageSearchOutcome(base() as any, params, 1000);
    expect(none.status).to.equal("ok");
    if (none.status === "ok")
      expect(none.emptyMessage).to.match(/No node announced/);
  });

  it("a non-empty clean result is ok with no warning", () => {
    const outcome = storageSearchOutcome(
      base({
        providers: [{ node: { nodeId: "x" }, paid: true, packs: [{}] }],
        providerIds: ["x"],
      }) as any,
      params,
      1000,
    );
    expect(outcome).to.deep.equal({ status: "ok", warn: undefined });
  });
});

describe("printStorageProviders (unit)", () => {
  let lines: string[];
  let origLog: typeof console.log;
  beforeEach(() => {
    lines = [];
    origLog = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.join(" "));
    };
  });
  afterEach(() => {
    console.log = origLog;
  });

  it("lists packs for a paid match and tags an access-list-gated pack", () => {
    printStorageProviders(
      [
        {
          node: { nodeId: "nodeA" },
          paid: true,
          packs: [
            {
              id: "20gb",
              sizeGB: 20,
              durationDays: 30,
              price: 5,
              chainId: 8453,
              feeToken: USDC,
            },
            {
              id: "gated",
              sizeGB: 20,
              durationDays: 30,
              price: 0,
              chainId: 8453,
              feeToken: USDC,
              accessList: ["0xlist"],
            },
          ],
        },
      ] as any,
      { sizeGB: 20, free: false },
    );
    const text = lines.join("\n");
    expect(text).to.contain("nodeA");
    expect(text).to.contain("pack");
    expect(text).to.contain("20gb");
    expect(text).to.contain("[access-list gated]");
  });

  it("shows the free size cap or 'unlimited' for a free-mode match", () => {
    printStorageProviders(
      [{ node: { nodeId: "freeCap" }, paid: false, packs: [], freeSizeGB: 50 }] as any,
      { sizeGB: 20, free: true },
    );
    printStorageProviders(
      [{ node: { nodeId: "freeUnl" }, paid: false, packs: [] }] as any,
      { sizeGB: 20, free: true },
    );
    const text = lines.join("\n");
    expect(text).to.contain("50 GB per bucket");
    expect(text).to.contain("unlimited");
  });
});
