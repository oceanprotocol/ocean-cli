import { expect } from "chai";
import type { ComputeEnvironment } from "@oceanprotocol/lib";
import { renderComputeEnvironments } from "../src/renderers/compute.js";

const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const USDC_ETH = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const OCEAN = "0x967da4048cD07aB37855c090aAF366e4ce1b9F48";

const symbols = new Map<string, string>([
  [USDC_BASE.toLowerCase(), "USDC"],
  [USDC_ETH.toLowerCase(), "USDC"],
  [OCEAN.toLowerCase(), "OCEAN"],
]);

/** A single compute resource. */
function res(
  id: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return { id, total: 1, max: 1, inUse: 0, ...extra };
}

/** Build a minimal env; `fees` is the only part these tests vary. */
function env(
  fees: Record<string, { feeToken: string; prices: { id: string; price: number }[] }[]>,
  resources: Record<string, unknown>[] = [
    res("gpu", { type: "gpu", kind: "discrete", description: "NVIDIA H200" }),
    res("cpu", { type: "cpu", total: 17, max: 17 }),
    res("ram", { type: "ram", total: 1575, max: 1575 }),
    res("disk", { type: "disk", total: 1995, max: 1995 }),
  ],
): ComputeEnvironment {
  return {
    id: "0xenv",
    consumerAddress: "0x701f40E00679130F209814F5Ed328a54dc2EF92c",
    platform: { os: "linux", architecture: "x86_64" },
    resources,
    fees,
  } as unknown as ComputeEnvironment;
}

/** The price cell of a given resource row, trimmed. */
function priceCell(output: string, resourceLabel: string): string {
  const line = output
    .split("\n")
    .find((l) => l.trimStart().startsWith(resourceLabel));
  if (!line) throw new Error(`row not found for "${resourceLabel}":\n${output}`);
  // columns are separated by 3+ spaces; price is the last column
  const cols = line.trim().split(/\s{3,}/);
  return cols[cols.length - 1];
}

describe("renderComputeEnvironments — resource amounts", () => {
  it("prints ram/disk as raw unit counts, never byte-humanized", () => {
    const out = renderComputeEnvironments(
      [env({ "8453": [{ feeToken: USDC_BASE, prices: [{ id: "ram", price: 0.0001 }] }] })],
      "node",
      symbols,
    );
    // ram/disk amounts appear raw in the total/max/in-use columns, never as
    // byte-humanized values.
    expect(out).to.not.match(/KiB|MiB|GiB|TiB/);
    expect(out).to.match(/ram\s+1575\s+1575\s+0/);
    expect(out).to.match(/disk\s+1995\s+1995\s+0/);
  });
});

describe("renderComputeEnvironments — pricing", () => {
  it("single chain, single token: plain 'SYM price'", () => {
    const out = renderComputeEnvironments(
      [env({ "8453": [{ feeToken: USDC_BASE, prices: [{ id: "gpu", price: 0.036 }] }] })],
      "node",
      symbols,
    );
    expect(priceCell(out, "gpu")).to.equal("USDC 0.036");
    expect(out).to.contain("Prices quoted on chain(s) 8453");
  });

  it("single chain, two tokens: joined with ' · ', no chain suffix", () => {
    const out = renderComputeEnvironments(
      [
        env({
          "8453": [
            { feeToken: USDC_BASE, prices: [{ id: "gpu", price: 0.036 }] },
            { feeToken: OCEAN, prices: [{ id: "gpu", price: 0.05 }] },
          ],
        }),
      ],
      "node",
      symbols,
    );
    expect(priceCell(out, "gpu")).to.equal("USDC 0.036 · OCEAN 0.05");
    expect(out).to.not.contain("@"); // no chain qualifier for single-chain envs
  });

  it("multiple chains: qualifies each token with '@chainId' and keeps both", () => {
    const out = renderComputeEnvironments(
      [
        env({
          "8453": [{ feeToken: USDC_BASE, prices: [{ id: "gpu", price: 0.036 }] }],
          "1": [{ feeToken: USDC_ETH, prices: [{ id: "gpu", price: 0.036 }] }],
        }),
      ],
      "node",
      symbols,
    );
    const cell = priceCell(out, "gpu");
    expect(cell).to.contain("USDC@8453 0.036");
    expect(cell).to.contain("USDC@1 0.036");
    // chain-qualified, so the two identical-priced entries are NOT collapsed
    expect(cell.split("·").length).to.equal(2);
  });

  it("collapses exact duplicate token+price within one chain's fee array", () => {
    const out = renderComputeEnvironments(
      [
        env({
          "8453": [
            { feeToken: USDC_BASE, prices: [{ id: "gpu", price: 0.036 }] },
            { feeToken: USDC_BASE, prices: [{ id: "gpu", price: 0.036 }] },
          ],
        }),
      ],
      "node",
      symbols,
    );
    expect(priceCell(out, "gpu")).to.equal("USDC 0.036");
  });
});
