import chalk from "chalk";

/**
 * The single module allowed to write a command's *result* to stdout.
 *
 * Human mode behaves exactly like the old direct `console.*` calls. JSON mode
 * (`--output-format json`) buffers a structured envelope and emits exactly one
 * parseable JSON document on stdout at `end()`; everything else (progress,
 * warnings, third-party noise) is redirected to stderr so stdout stays valid
 * JSON. See the plan `ocean-cli-human-vs-json.plan.md` §4.
 */

export type OutputFormat = "human" | "json";

export type ErrorCode =
  | "INVALID_ARGUMENT" // bad/missing user input, unreadable input file
  | "NOT_FOUND" // DDO, service id, env, job, bucket, template not found
  | "NO_NODE" // no Ocean Node set
  | "NODE_UNREACHABLE" // node health check / request failed at transport level
  | "NODE_ERROR" // node answered with an error or an empty/unexpected result
  | "CHAIN_NOT_CONFIGURED" // no RPC / no contract address for the needed chain
  | "NOT_OWNER" // signer is not the asset owner
  | "INSUFFICIENT_FUNDS" // escrow / token balance too low
  | "TX_FAILED" // on-chain transaction reverted or could not be sent
  | "CONFIRMATION_REQUIRED" // would prompt, but prompting is not possible
  | "CANCELLED" // user answered "no"
  | "IO_ERROR" // local filesystem failure
  | "UNKNOWN";

interface ErrorEnvelope {
  code: ErrorCode;
  message: string;
  details?: unknown;
}

interface State {
  format: OutputFormat;
  command: string;
  data: unknown; // undefined until out.result()
  hasResult: boolean;
  error: ErrorEnvelope | null;
  warnings: string[];
  active: boolean; // between begin() and end()
}

function freshState(): State {
  return {
    format: "human",
    command: "",
    data: undefined,
    hasResult: false,
    error: null,
    warnings: [],
    active: false,
  };
}

let state: State = freshState();

/**
 * The real console.log / console.info, saved when JSON mode rebinds them to
 * stderr (4.2). Set only once (while null) so a second begin() for the first
 * command does not "save" the already-stderr-bound versions.
 */
let savedConsole:
  | { log: typeof console.log; info: typeof console.info }
  | null = null;

/** True when NODE_ENV=test — makes misuse throw instead of warn, so tests catch it. */
function isTest(): boolean {
  return process.env.NODE_ENV === "test";
}

function rebindConsoleToStderr(): void {
  if (savedConsole) return; // already rebound
  savedConsole = { log: console.log, info: console.info };
  const toErr = (...a: unknown[]): void => {
    console.error(...a);
  };
  console.log = toErr as typeof console.log;
  console.info = toErr as typeof console.info;
}

function restoreConsole(): void {
  if (!savedConsole) return;
  console.log = savedConsole.log;
  console.info = savedConsole.info;
  savedConsole = null;
}

/**
 * Scan raw tokens for `--output-format <v>` / `--output-format=<v>` so the
 * pre-parse startup lines (4.4) honour the flag before commander runs. Stops at
 * a bare `--`. Never throws — validating the value is commander's job (4.3).
 */
export function detectOutputFormat(tokens: string[]): OutputFormat {
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === "--") break;
    if (t === "--output-format") {
      const v = tokens[i + 1];
      if (v === "json") return "json";
      if (v === "human") return "human";
      break;
    }
    if (t.startsWith("--output-format=")) {
      const v = t.slice("--output-format=".length);
      if (v === "json") return "json";
      if (v === "human") return "human";
      break;
    }
  }
  return process.env.OCEAN_CLI_OUTPUT_FORMAT === "json" ? "json" : "human";
}

/** True when stdout is a TTY and NO_COLOR is unset; use for util.inspect's color arg. */
export function useColor(): boolean {
  return process.stdout.isTTY === true && !process.env.NO_COLOR;
}

/** Human message for any thrown value, preferring ethers' richer fields. */
export function errMsg(e: unknown): string {
  if (e && typeof e === "object") {
    const anyE = e as {
      shortMessage?: unknown;
      reason?: unknown;
      message?: unknown;
    };
    if (typeof anyE.shortMessage === "string") return anyE.shortMessage;
    if (typeof anyE.reason === "string") return anyE.reason;
    if (typeof anyE.message === "string") return anyE.message;
  }
  return e instanceof Error ? e.message : String(e);
}

/**
 * Recursively convert a value into something JSON.stringify can serialize:
 * bigint -> decimal string, Uint8Array/Buffer -> 0x hex, Error -> {message,code?},
 * Date -> ISO, Map -> object, Set -> array; drop undefined/functions; break
 * cycles with "[Circular]". ethers returns bigint everywhere, which plain
 * JSON.stringify throws on.
 */
export function toJson(value: unknown): unknown {
  const seen = new WeakSet<object>();
  const walk = (v: unknown): unknown => {
    if (v === null) return null;
    const t = typeof v;
    if (t === "bigint") return (v as bigint).toString(10);
    if (t === "undefined" || t === "function" || t === "symbol") return undefined;
    if (t === "number" || t === "boolean" || t === "string") return v;
    if (v instanceof Date) return v.toISOString();
    if (v instanceof Uint8Array) {
      let hex = "0x";
      for (const b of v) hex += b.toString(16).padStart(2, "0");
      return hex;
    }
    if (v instanceof Error) {
      const out: Record<string, unknown> = { message: v.message };
      const code = (v as unknown as { code?: unknown }).code;
      if (code !== undefined) out.code = code;
      return out;
    }
    // `seen` tracks ANCESTORS only (added on entry, removed on exit), so a shared
    // but non-cyclic reference (a DAG, e.g. a fee token object reused across envs)
    // is serialized each time rather than wrongly collapsed to "[Circular]".
    if (v instanceof Map) {
      if (seen.has(v)) return "[Circular]";
      seen.add(v);
      const obj: Record<string, unknown> = {};
      for (const [k, val] of v) obj[String(k)] = walk(val);
      seen.delete(v);
      return obj;
    }
    if (v instanceof Set) {
      if (seen.has(v)) return "[Circular]";
      seen.add(v);
      const arr = Array.from(v, (x) => walk(x));
      seen.delete(v);
      return arr;
    }
    if (Array.isArray(v)) {
      if (seen.has(v)) return "[Circular]";
      seen.add(v);
      const arr = v.map((x) => walk(x));
      seen.delete(v);
      return arr;
    }
    if (t === "object") {
      if (seen.has(v as object)) return "[Circular]";
      seen.add(v as object);
      const obj: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        const w = walk(val);
        if (w !== undefined) obj[k] = w;
      }
      seen.delete(v as object);
      return obj;
    }
    return undefined;
  };
  return walk(value);
}

function buildEnvelope(): Record<string, unknown> {
  const env: Record<string, unknown> = {
    ok: state.error === null,
    command: state.command,
  };
  if (state.error) {
    env.error = {
      code: state.error.code,
      message: state.error.message,
      ...(state.error.details !== undefined
        ? { details: toJson(state.error.details) }
        : {}),
    };
    // Partial data (e.g. a batch that failed mid-way) is kept if result() ran.
    if (state.hasResult) env.data = toJson(state.data) ?? null;
  } else if (state.hasResult) {
    env.data = toJson(state.data) ?? null;
  } else {
    env.data = null;
    state.warnings.push("command has no structured output yet");
  }
  env.warnings = state.warnings;
  return env;
}

export const out = {
  /**
   * Start a command's output scope. Idempotent: called twice for the first
   * command (pre-parse 4.4 + preAction 4.3). The second call only updates
   * format/command and keeps accumulated warnings; it must not re-save console.
   */
  begin(format: OutputFormat, command: string): void {
    if (state.active) {
      state.format = format;
      state.command = command;
      if (format === "json") rebindConsoleToStderr();
      else restoreConsole(); // switching an active scope back to human un-rebinds
      return;
    }
    state = freshState();
    state.format = format;
    state.command = command;
    state.active = true;
    if (format === "json") rebindConsoleToStderr();
  },

  setCommand(name: string): void {
    state.command = name;
  },

  format(): OutputFormat {
    return state.format;
  },

  isJson(): boolean {
    return state.format === "json";
  },

  /** Progress / informational output. stdout in human mode, stderr in JSON mode. */
  info(...args: unknown[]): void {
    if (state.format === "json") {
      console.error(...args);
    } else {
      console.log(...args);
    }
  },

  /** A non-fatal warning. stderr in human mode; collected (and echoed) in JSON mode. */
  warn(message: string): void {
    if (state.format === "json") {
      state.warnings.push(message);
    }
    console.error(chalk.yellow(message));
  },

  /** Raw text (no newline). stdout in human mode, stderr in JSON mode. */
  raw(text: string): void {
    if (state.format === "json") {
      process.stderr.write(text);
    } else {
      process.stdout.write(text);
    }
  },

  /**
   * Record the command's structured result. In human mode, if a renderer is
   * given its output is printed now; with no renderer nothing is printed (prose
   * commands already printed their lines via info()). In JSON mode nothing is
   * printed until end().
   */
  result<T>(data: T, render?: (data: T) => string): void {
    if (state.hasResult) {
      const msg = "out.result called more than once";
      if (isTest()) throw new Error(msg);
      state.warnings.push(msg);
    }
    state.data = data;
    state.hasResult = true;
    if (state.format !== "json" && render) {
      console.log(render(data));
    }
  },

  /**
   * Record a failure. In human mode prints the red message (and, under DEBUG, an
   * Error's stack). The first fail is stored; later fails are appended to
   * warnings (keeps a batch command's first error authoritative).
   */
  fail(code: ErrorCode, message: string, details?: unknown): void {
    if (state.format !== "json") {
      console.error(chalk.red(message));
      if (process.env.DEBUG && details instanceof Error && details.stack) {
        console.error(details.stack);
      }
    }
    if (state.error === null) {
      state.error = { code, message, details };
    } else {
      state.warnings.push(`${code}: ${message}`);
    }
  },

  /** True once a fail was recorded. */
  failed(): boolean {
    return state.error !== null;
  },

  /**
   * Flush the scope. In JSON mode writes the one-line envelope to stdout.
   * Restores console, resets state, returns true when no fail was recorded.
   * Safe to call twice.
   */
  end(): boolean {
    if (!state.active) {
      return state?.error == null;
    }
    const ok = state.error === null;
    // Restore the console and reset the scope even if serializing/writing the envelope
    // throws — otherwise the failed scope stays active and the next begin() would treat a
    // new command as part of it (retaining its result/error).
    try {
      if (state.format === "json") {
        process.stdout.write(JSON.stringify(buildEnvelope()) + "\n");
      }
    } finally {
      restoreConsole();
      state = freshState();
    }
    return ok;
  },
};
