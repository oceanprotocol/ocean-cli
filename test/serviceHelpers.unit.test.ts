import { expect } from "chai";
import {
  ProviderInstance,
  ServiceJob,
  ServiceStatusNumber,
} from "@oceanprotocol/lib";
import { Signer } from "ethers";
import {
  cleanNodeText,
  formatBytes,
  colorForReadiness,
  summarizeReadiness,
  summarizeImagePull,
  summarizeModelDownload,
  isServiceReady,
  printServiceJob,
  pollServiceStatus,
} from "../src/serviceHelpers.js";

// These helpers are pure (format/summary/predicate) or exercised with a stubbed
// ProviderInstance, so this whole file runs with no Ocean stack / network.

// Strip ANSI color codes so assertions are robust whether or not chalk emits
// color in the test environment.
// eslint-disable-next-line no-control-regex
const STRIP_ANSI = /\u001b\[[0-9;]*m/g;
function plain(s: string): string {
  return s.replace(STRIP_ANSI, "");
}

// Capture everything the `out` logger writes during fn() (sync or async). In
// human mode out.info -> console.log and out.warn -> console.error, so patch
// both to see progress lines AND warnings.
async function captureLog(fn: () => void | Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  const sink = (...args: unknown[]) => {
    lines.push(args.map((a) => String(a)).join(" "));
  };
  console.log = sink as typeof console.log;
  console.error = sink as typeof console.error;
  try {
    await fn();
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
  return lines;
}

// printServiceJob emits the whole job as a single console.log of newline-joined
// text (renderServiceJob builds a lines[] array), so flatten to individual
// lines — robust whether the renderer logs once or line-by-line.
async function captureLines(fn: () => void | Promise<void>): Promise<string[]> {
  return (await captureLog(fn)).join("\n").split("\n").map(plain);
}

const baseJob: ServiceJob = {
  serviceId: "svc-1",
  clusterHash: "hash",
  environment: "env-1",
  owner: "0xOwner",
  image: "repo/img",
  containerImage: "repo/img",
  containerId: "cid-1",
  networkId: "net",
  status: ServiceStatusNumber.Running,
  statusText: "Running",
  dateCreated: "2026-11-30T00:00:00.000Z",
  expiresAt: 0,
  duration: 3600,
  exposedPorts: [],
  endpoints: [],
  resources: [],
  payment: {} as ServiceJob["payment"],
};

describe("serviceHelpers — readiness & progress formatters", () => {
  describe("cleanNodeText", () => {
    it("strips ESC and C0/C1 control characters from node strings", () => {
      const out = cleanNodeText("a\u001b[31mb\r\nc\u0007d");
      expect(out).to.not.include("\u001b");
      expect(out).to.not.include("\r");
      expect(out).to.not.include("\u0007");
    });
    it("truncates over-long strings with an ellipsis", () => {
      const out = cleanNodeText("x".repeat(500), 200);
      expect(out.length).to.equal(200);
      expect(out.endsWith("…")).to.equal(true);
    });
    it("passes short clean text through unchanged", () => {
      expect(cleanNodeText("vllm")).to.equal("vllm");
    });
  });

  describe("formatBytes", () => {
    it("formats across units and rounds sensibly", () => {
      expect(formatBytes(0)).to.equal("0B");
      expect(formatBytes(512)).to.equal("512B");
      expect(formatBytes(1023)).to.equal("1023B");
      expect(formatBytes(1024)).to.equal("1KB");
      expect(formatBytes(1536)).to.equal("1.5KB");
      expect(formatBytes(1.2 * 1024 ** 3)).to.equal("1.2GB");
      expect(formatBytes(1024 ** 5)).to.equal("1PB");
    });
    it("clamps above PB rather than inventing a unit", () => {
      expect(formatBytes(5 * 1024 ** 6)).to.equal("5120PB");
    });
    it("returns n/a for missing/invalid values", () => {
      expect(formatBytes(undefined)).to.equal("n/a");
      expect(formatBytes(-1)).to.equal("n/a");
      expect(formatBytes(NaN)).to.equal("n/a");
    });
  });

  describe("colorForReadiness", () => {
    it("preserves the text content for every state", () => {
      for (const state of [
        "ready",
        "waiting",
        "failing",
        "unknown",
      ] as const) {
        expect(plain(colorForReadiness(state, state))).to.equal(state);
      }
    });
  });

  describe("summarizeReadiness", () => {
    it("ready: shows state + engine, no diagnostics", () => {
      const out = plain(summarizeReadiness({ state: "ready", engine: "vllm" }));
      expect(out).to.equal("ready (vllm)");
    });
    it("ready: suppresses owner diagnostics even when present", () => {
      const out = plain(
        summarizeReadiness({
          state: "ready",
          engine: "vllm",
          httpStatus: 200,
          consecutiveFailures: 0,
        }),
      );
      expect(out).to.equal("ready (vllm)");
    });
    it("failing: appends owner-only diagnostics when present", () => {
      const out = plain(
        summarizeReadiness({
          state: "failing",
          engine: "vllm",
          httpStatus: 503,
          consecutiveFailures: 3,
          lastError: "connection refused",
        }),
      );
      expect(out).to.equal(
        "failing (vllm) — HTTP 503, 3 consecutive failures, last error: connection refused",
      );
    });
    it("failing: bare head when no diagnostics are supplied (stripped list)", () => {
      const out = plain(summarizeReadiness({ state: "failing", engine: "x" }));
      expect(out).to.equal("failing (x)");
    });
    it("unknown state with no engine renders just the state", () => {
      const out = plain(summarizeReadiness({ state: "unknown", engine: "" }));
      expect(out).to.equal("unknown");
    });
    it("singular failure wording", () => {
      const out = plain(
        summarizeReadiness({
          state: "failing",
          engine: "x",
          consecutiveFailures: 1,
        }),
      );
      expect(out).to.equal("failing (x) — 1 consecutive failure");
    });
    it("sanitizes a hostile lastError (no escape sequences reach the terminal)", () => {
      const out = summarizeReadiness({
        state: "failing",
        engine: "vl\u001b[31mlm",
        lastError: "boom\r\u001b[2K  readiness: fake ready",
      });
      expect(out).to.not.include("\u001b");
      expect(out).to.not.include("\r");
    });
  });

  describe("summarizeImagePull", () => {
    it("renders phase, bytes, percent and layers", () => {
      const out = summarizeImagePull({
        phase: "extracting",
        downloadedBytes: 820 * 1024 ** 2,
        totalBytes: 1.2 * 1024 ** 3,
        percent: 68,
        layersTotal: 6,
        layersDone: 4,
        updatedAt: 0,
      });
      expect(out).to.equal("extracting 820MB/1.2GB (68%)  layers 4/6");
    });
    it("degrades gracefully on a sparse object (missing layers/percent/bytes)", () => {
      const out = summarizeImagePull({
        phase: "downloading",
        downloadedBytes: 0,
        // totalBytes/percent/layers omitted at runtime
      } as unknown as Parameters<typeof summarizeImagePull>[0]);
      expect(out).to.equal("downloading 0B/n/a");
    });
    it("sanitizes a hostile phase string", () => {
      const out = summarizeImagePull({
        phase: "down\u001b[31mloading" as never,
        downloadedBytes: 0,
        totalBytes: 0,
        percent: 0,
        layersTotal: 0,
        layersDone: 0,
        updatedAt: 0,
      });
      expect(out).to.not.include("\u001b");
    });
  });

  describe("summarizeModelDownload", () => {
    it("renders modelId, bytes, percent and file counts with in-flight", () => {
      const out = summarizeModelDownload({
        modelId: "TheBloke/x",
        downloadedBytes: 3.1 * 1024 ** 3,
        totalBytes: 7.0 * 1024 ** 3,
        percent: 44,
        filesComplete: 2,
        filesInFlight: 1,
        filesTotal: 5,
        updatedAt: 0,
      });
      expect(out).to.equal("TheBloke/x 3.1GB/7GB (44%)  files 2/5 (1 in flight)");
    });
    it("omits modelId (stripped on getServices) and optional totals", () => {
      const out = summarizeModelDownload({
        downloadedBytes: 1024 ** 2,
        filesComplete: 1,
        filesInFlight: 0,
        updatedAt: 0,
      });
      expect(out).to.equal("1MB  files 1");
    });
    it("coerces a non-number filesComplete rather than injecting text", () => {
      const out = summarizeModelDownload({
        downloadedBytes: 0,
        filesComplete: "99] fake" as unknown as number,
        filesInFlight: 0,
        updatedAt: 0,
      });
      expect(out).to.equal("0B  files 0");
    });
  });

  describe("isServiceReady", () => {
    it("true only for Running + readiness 'ready'", () => {
      expect(
        isServiceReady({
          ...baseJob,
          status: ServiceStatusNumber.Running,
          readiness: { state: "ready", engine: "vllm" },
        }),
      ).to.equal(true);
    });
    it("false when Running but readiness is absent / not ready", () => {
      expect(
        isServiceReady({ ...baseJob, status: ServiceStatusNumber.Running }),
      ).to.equal(false);
      for (const state of ["waiting", "failing", "unknown"] as const) {
        expect(
          isServiceReady({
            ...baseJob,
            status: ServiceStatusNumber.Running,
            readiness: { state, engine: "x" },
          }),
        ).to.equal(false);
      }
    });
    it("false when readiness is 'ready' but status is not Running", () => {
      expect(
        isServiceReady({
          ...baseJob,
          status: 10 as ServiceStatusNumber, // Starting
          readiness: { state: "ready", engine: "vllm" },
        }),
      ).to.equal(false);
    });
  });
});

describe("serviceHelpers — printServiceJob", () => {
  it("omits readiness/progress lines when the fields are absent", async () => {
    const lines = await captureLines(() => printServiceJob(baseJob));
    expect(lines.some((l) => l.includes("readiness:"))).to.equal(false);
    expect(lines.some((l) => l.includes("image pull:"))).to.equal(false);
    expect(lines.some((l) => l.includes("model:"))).to.equal(false);
  });

  it("prints each field, in order, between endpoints and payment", async () => {
    const job: ServiceJob = {
      ...baseJob,
      readiness: { state: "ready", engine: "vllm" },
      imagePull: {
        phase: "complete",
        downloadedBytes: 1024 ** 3,
        totalBytes: 1024 ** 3,
        percent: 100,
        layersTotal: 2,
        layersDone: 2,
        updatedAt: 0,
      },
      modelDownload: {
        downloadedBytes: 1024 ** 3,
        filesComplete: 1,
        filesInFlight: 0,
        updatedAt: 0,
      },
    };
    const lines = await captureLines(() => printServiceJob(job));
    const idx = (needle: string) =>
      lines.findIndex((l) => l.includes(needle));
    expect(idx("readiness: ready (vllm)")).to.be.greaterThan(-1);
    expect(idx("image pull: complete")).to.be.greaterThan(-1);
    expect(idx("model: ")).to.be.greaterThan(-1);
    // endpoints < readiness < image pull < model < payment
    expect(idx("endpoints")).to.be.lessThan(idx("readiness:"));
    expect(idx("readiness:")).to.be.lessThan(idx("image pull:"));
    expect(idx("image pull:")).to.be.lessThan(idx("model:"));
    expect(idx("model:")).to.be.lessThan(idx("payment:"));
  });

  it("renders a readiness-only object without printing the other lines", async () => {
    const job: ServiceJob = {
      ...baseJob,
      readiness: { state: "waiting", engine: "comfyui" },
    };
    const lines = await captureLines(() => printServiceJob(job));
    expect(
      lines.some((l) => l.includes("readiness: waiting (comfyui)")),
    ).to.equal(true);
    expect(lines.some((l) => l.includes("image pull:"))).to.equal(false);
    expect(lines.some((l) => l.includes("model:"))).to.equal(false);
  });
});

describe("serviceHelpers — pollServiceStatus", () => {
  const key = "getServiceStatus";
  let restore: (() => void) | undefined;

  // Stub ProviderInstance.getServiceStatus with a scripted sequence; the last
  // entry repeats. `delayMs` lets a call consume real time so a tiny timeoutMs
  // trips deterministically on the first iteration (before the 5s poll sleep).
  function stubStatus(sequence: ServiceJob[][], delayMs = 0) {
    let i = 0;
    const proto = ProviderInstance as unknown as Record<string, unknown>;
    const had = Object.prototype.hasOwnProperty.call(proto, key);
    const prev = proto[key];
    proto[key] = async () => {
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      return sequence[Math.min(i++, sequence.length - 1)];
    };
    restore = () => {
      if (had) proto[key] = prev;
      else delete proto[key];
    };
  }

  afterEach(() => {
    if (restore) restore();
    restore = undefined;
  });

  it("waits past Running until ready, logging progress and deduping", async () => {
    const tick1: ServiceJob = {
      ...baseJob,
      status: ServiceStatusNumber.Running,
      readiness: { state: "waiting", engine: "vllm" },
      imagePull: {
        phase: "extracting",
        downloadedBytes: 1024 ** 2,
        totalBytes: 2 * 1024 ** 2,
        percent: 50,
        layersTotal: 2,
        layersDone: 1,
        updatedAt: 0,
      },
    };
    // Second tick: readiness flips to ready (changes → logs + satisfies
    // predicate); identical imagePull line must NOT be re-logged.
    const tick2: ServiceJob = {
      ...tick1,
      readiness: { state: "ready", engine: "vllm" },
    };

    let result!: ServiceJob;
    const lines = (
      await captureLog(async () => {
        stubStatus([[tick1], [tick2]]);
        result = await pollServiceStatus(
          "http://node",
          {} as unknown as Signer,
          "svc-1",
          ServiceStatusNumber.Running,
          60_000,
          undefined,
          isServiceReady, // the real production predicate, not a copy
        );
      })
    ).map(plain);

    expect(result.readiness?.state).to.equal("ready");
    expect(lines.filter((l) => l.includes("readiness: waiting")).length).to.equal(1);
    expect(lines.filter((l) => l.includes("readiness: ready")).length).to.equal(1);
    // imagePull line is identical across both ticks → logged exactly once.
    expect(lines.filter((l) => l.includes("image pull: extracting")).length).to.equal(1);
  }).timeout(15_000);

  it("default predicate returns as soon as status reaches target", async () => {
    const running: ServiceJob = {
      ...baseJob,
      status: ServiceStatusNumber.Running,
      readiness: { state: "waiting", engine: "vllm" },
    };
    stubStatus([[running]]);
    const result = await pollServiceStatus(
      "http://node",
      {} as unknown as Signer,
      "svc-1",
      ServiceStatusNumber.Running,
      60_000,
    );
    expect(result.status).to.equal(ServiceStatusNumber.Running);
    expect(result.readiness?.state).to.equal("waiting");
  }).timeout(15_000);

  it("times out with a readiness-aware message, not 'reach Running'", async () => {
    const running: ServiceJob = {
      ...baseJob,
      status: ServiceStatusNumber.Running,
      readiness: { state: "waiting", engine: "vllm" },
    };
    stubStatus([[running]], 5); // consume 5ms so timeoutMs=1 trips first iteration
    let err: Error | undefined;
    const lines = (
      await captureLog(async () => {
        try {
          await pollServiceStatus(
            "http://node",
            {} as unknown as Signer,
            "svc-1",
            ServiceStatusNumber.Running,
            1, // 1ms timeout
            undefined,
            isServiceReady,
          );
        } catch (e) {
          err = e as Error;
        }
      })
    ).map(plain);
    expect(err?.message).to.include("readiness");
    expect(err?.message).to.include("last readiness: waiting");
    expect(lines.join("\n")).to.not.include("image pull");
  }).timeout(15_000);

  it("warns once when a node reports no readiness under --wait-ready", async () => {
    const running: ServiceJob = {
      ...baseJob,
      status: ServiceStatusNumber.Running,
      // no readiness field at all (old node / no port to probe)
    };
    const lines = (
      await captureLog(async () => {
        stubStatus([[running]], 5);
        try {
          await pollServiceStatus(
            "http://node",
            {} as unknown as Signer,
            "svc-1",
            ServiceStatusNumber.Running,
            1,
            undefined,
            isServiceReady,
          );
        } catch {
          /* timeout expected */
        }
      })
    ).map(plain);
    expect(
      lines.some((l) => l.includes("reports no readiness")),
    ).to.equal(true);
  }).timeout(15_000);
});
