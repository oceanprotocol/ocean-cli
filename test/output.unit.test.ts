import { expect } from "chai";
import {
  out,
  toJson,
  detectOutputFormat,
  outputFormatConflict,
  errMsg,
} from "../src/output.js";

/** Capture stdout writes produced while `fn` runs. */
async function captureStdout(fn: () => void | Promise<void>): Promise<string> {
  const orig = process.stdout.write.bind(process.stdout);
  let buf = "";
  (process.stdout as unknown as { write: (s: string) => boolean }).write = (
    s: string,
  ) => {
    buf += s;
    return true;
  };
  try {
    await fn();
  } finally {
    process.stdout.write = orig;
  }
  return buf;
}

// Keep the module-level `out` singleton from leaking state across tests.
afterEach(() => {
  try {
    out.end();
  } catch {
    /* ignore */
  }
});

describe("output.toJson", () => {
  it("serializes bigint to a decimal string", () => {
    expect(toJson({ a: 10n })).to.deep.equal({ a: "10" });
  });
  it("serializes Uint8Array to 0x hex", () => {
    expect(toJson(new Uint8Array([1, 255]))).to.equal("0x01ff");
  });
  it("serializes Error to { message, code? }", () => {
    const e = new Error("boom") as Error & { code?: string };
    e.code = "X";
    expect(toJson(e)).to.deep.equal({ message: "boom", code: "X" });
  });
  it("drops nested undefined and functions", () => {
    expect(toJson({ a: 1, b: undefined, c: () => 1 })).to.deep.equal({ a: 1 });
  });
  it("breaks cycles with [Circular]", () => {
    const o: Record<string, unknown> = { a: 1 };
    o.self = o;
    expect(toJson(o)).to.deep.equal({ a: 1, self: "[Circular]" });
  });
  it("serializes a shared (non-cyclic) reference each time, not [Circular]", () => {
    const shared = { x: 1 };
    expect(toJson({ a: shared, b: shared })).to.deep.equal({
      a: { x: 1 },
      b: { x: 1 },
    });
    expect(toJson([shared, shared])).to.deep.equal([{ x: 1 }, { x: 1 }]);
  });
  it("serializes Buffer to 0x hex", () => {
    expect(toJson(Buffer.from([0, 16]))).to.equal("0x0010");
  });
  it("converts Date/Map/Set", () => {
    const d = new Date("2026-01-02T03:04:05.000Z");
    expect(toJson(d)).to.equal("2026-01-02T03:04:05.000Z");
    expect(toJson(new Map([["k", 1]]))).to.deep.equal({ k: 1 });
    expect(toJson(new Set([1, 2]))).to.deep.equal([1, 2]);
  });
});

describe("output.detectOutputFormat", () => {
  // Save/restore the real env so a runner that sets OCEAN_CLI_OUTPUT_FORMAT is not
  // permanently cleared by these tests (which would leak into later suites).
  let prevFormat: string | undefined;
  beforeEach(() => {
    prevFormat = process.env.OCEAN_CLI_OUTPUT_FORMAT;
  });
  afterEach(() => {
    if (prevFormat === undefined) delete process.env.OCEAN_CLI_OUTPUT_FORMAT;
    else process.env.OCEAN_CLI_OUTPUT_FORMAT = prevFormat;
  });
  const clearEnv = (): void => {
    delete process.env.OCEAN_CLI_OUTPUT_FORMAT;
  };
  it("--output-format json", () => {
    clearEnv();
    expect(detectOutputFormat(["getNode", "--output-format", "json"])).to.equal(
      "json",
    );
  });
  it("--output-format=json", () => {
    clearEnv();
    expect(detectOutputFormat(["getNode", "--output-format=json"])).to.equal(
      "json",
    );
  });
  it("absent -> human", () => {
    clearEnv();
    expect(detectOutputFormat(["getNode"])).to.equal("human");
  });
  it("value human -> human", () => {
    clearEnv();
    expect(detectOutputFormat(["--output-format", "human"])).to.equal("human");
  });
  it("stops scanning at a bare --", () => {
    clearEnv();
    expect(
      detectOutputFormat(["x", "--", "--output-format", "json"]),
    ).to.equal("human");
  });
  it("env var default", () => {
    process.env.OCEAN_CLI_OUTPUT_FORMAT = "json";
    expect(detectOutputFormat(["getNode"])).to.equal("json");
    clearEnv();
  });
  it("flag wins over env", () => {
    process.env.OCEAN_CLI_OUTPUT_FORMAT = "json";
    expect(
      detectOutputFormat(["getNode", "--output-format", "human"]),
    ).to.equal("human");
    clearEnv();
  });
  it("last --output-format wins (matches commander's last-value semantics)", () => {
    clearEnv();
    expect(
      detectOutputFormat([
        "x",
        "--output-format",
        "json",
        "--output-format",
        "human",
      ]),
    ).to.equal("human");
    expect(
      detectOutputFormat(["x", "--output-format=human", "--output-format=json"]),
    ).to.equal("json");
  });
});

describe("output.outputFormatConflict", () => {
  it("flags different repeated values as a conflict", () => {
    expect(
      outputFormatConflict([
        "x",
        "--output-format",
        "human",
        "--output-format",
        "json",
      ]),
    ).to.equal(true);
    expect(
      outputFormatConflict(["x", "--output-format=json", "--output-format=human"]),
    ).to.equal(true);
  });
  it("does not flag a single value or repeated SAME value", () => {
    expect(outputFormatConflict(["x", "--output-format", "json"])).to.equal(
      false,
    );
    expect(
      outputFormatConflict([
        "x",
        "--output-format",
        "json",
        "--output-format",
        "json",
      ]),
    ).to.equal(false);
    expect(outputFormatConflict(["x"])).to.equal(false);
  });
  it("ignores occurrences after a bare --", () => {
    expect(
      outputFormatConflict([
        "x",
        "--output-format",
        "json",
        "--",
        "--output-format",
        "human",
      ]),
    ).to.equal(false);
  });
});

describe("output.out envelope (json)", () => {
  it("success envelope carries data", async () => {
    const line = await captureStdout(() => {
      out.begin("json", "getThing");
      out.result({ id: 1, big: 5n });
      out.end();
    });
    const env = JSON.parse(line);
    expect(env).to.deep.equal({
      ok: true,
      command: "getThing",
      data: { id: 1, big: "5" },
      warnings: [],
    });
  });

  it("failure envelope is ok:false with error code", async () => {
    const line = await captureStdout(() => {
      out.begin("json", "doThing");
      out.fail("NOT_FOUND", "nope");
      out.end();
    });
    const env = JSON.parse(line);
    expect(env.ok).to.equal(false);
    expect(env.command).to.equal("doThing");
    expect(env.error).to.deep.equal({ code: "NOT_FOUND", message: "nope" });
  });

  it("no result -> data:null + warning", async () => {
    const line = await captureStdout(() => {
      out.begin("json", "bare");
      out.end();
    });
    const env = JSON.parse(line);
    expect(env.data).to.equal(null);
    expect(env.warnings).to.include("command has no structured output yet");
  });

  it("failure after result keeps partial data", async () => {
    const line = await captureStdout(() => {
      out.begin("json", "batch");
      out.result([1]);
      out.fail("TX_FAILED", "half");
      out.end();
    });
    const env = JSON.parse(line);
    expect(env.ok).to.equal(false);
    expect(env.data).to.deep.equal([1]);
  });
});

describe("output.out behaviour", () => {
  it("end() restores console.log (and console.info)", async () => {
    const originalLog = console.log;
    const originalInfo = console.info;
    await captureStdout(() => {
      out.begin("json", "x");
      expect(console.log).to.not.equal(originalLog);
      expect(console.info).to.not.equal(originalInfo);
      out.end();
    });
    expect(console.log).to.equal(originalLog);
    expect(console.info).to.equal(originalInfo);
  });

  it("result() twice throws when NODE_ENV=test", () => {
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = "test";
    try {
      out.begin("human", "x");
      out.result(1);
      expect(() => out.result(2)).to.throw(/more than once/);
      out.end();
    } finally {
      // Restore exactly: assigning an undefined `prev` would create the string "undefined".
      if (prev === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prev;
    }
  });

  it("human mode: info goes to stdout, result renderer prints", async () => {
    const buf = await captureStdout(() => {
      out.begin("human", "x");
      out.result({ n: 1 }, (d) => `rendered ${d.n}`);
      out.end();
    });
    expect(buf).to.contain("rendered 1");
  });
});

describe("output.errMsg", () => {
  it("prefers ethers shortMessage/reason", () => {
    expect(errMsg({ shortMessage: "short", message: "long" })).to.equal("short");
    expect(errMsg({ reason: "why", message: "long" })).to.equal("why");
    expect(errMsg(new Error("plain"))).to.equal("plain");
    expect(errMsg("str")).to.equal("str");
  });
});
