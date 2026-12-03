// src/adminCommands.ts
//
// All Ocean Node admin logic. Each exported command = parse args, validate,
// optionally confirm, ONE ProviderInstance call, print. Nothing here catches a
// node error and swallows it: admin functions throw, and index.ts turns a throw
// into "Program Error: …" + exit 1 (one-shot) or "Command error: …" (REPL).
//
// The CLI never signs, builds nonces, or calls /directCommand itself — the lib
// (ProviderInstance, both HTTP and P2P transports) does all of that. We only
// ever pass the Signer: the node rejects auth tokens for admin commands.
import fs from "fs";
import path from "path";
import crypto from "crypto";
import chalk from "chalk";
import { stdin as input, stdout as output } from "node:process";
import { createInterface } from "readline/promises";
import { Signer, isAddress, ZeroAddress } from "ethers";
import { ProviderInstance, NodeStatus } from "@oceanprotocol/lib";
import { validateNode, nodeChainIds } from "./nodeConnection.js";
import { redactRpcUrl } from "./rpcRegistry.js";
import { out } from "./output.js";
import {
  renderNodeStatus,
  renderNodeConfig,
  renderNodeLog,
} from "./renderers/admin.js";

const STATUS_TIMEOUT_MS = 30_000;

/** Key names whose values are secrets and must never reach stdout (human or JSON). */
const SECRET_KEY_RE = /key|secret|password|token|mnemonic|private|credential/i;

/**
 * Deep copy of a node config with secret-looking values replaced by "<hidden>".
 * Applied to the value returned to the JSON envelope so `getNodeConfig
 * --output-format json` does not leak RPC API keys / DB creds that the human
 * renderer masks. The full config is still available via `--file` (written 0600).
 */
export function maskConfigSecrets(value: unknown): unknown {
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        out[k] = SECRET_KEY_RE.test(k) ? "<hidden>" : walk(val);
      }
      return out;
    }
    // Key-name masking misses credentials embedded in URL *values* (e.g. an RPC URL
    // under a key like `rpc`: `https://user:pass@host` or `.../v3/<apikey>`). Run every
    // string through redactRpcUrl — a no-op for non-URLs and credential-free URLs, it
    // strips userinfo / path / query from any URL that carries a secret.
    if (typeof v === "string") return redactRpcUrl(v);
    return v;
  };
  return walk(value);
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/**
 * Turn a thrown node error (OceanNodeProviderError over HTTP, P2pError over P2P)
 * into a single human line. We never use instanceof — we read `.message` and the
 * numeric `.httpStatus` both error shapes carry.
 */
export function formatNodeError(error: unknown): string {
  const err = error as { message?: string; httpStatus?: unknown };
  let msg = err?.message ?? String(error);

  // P2P errors prefix the node's text; strip it so the message reads the same
  // on both transports.
  const P2P_PREFIX = "P2P command error: ";
  if (msg.startsWith(P2P_PREFIX)) {
    msg = msg.slice(P2P_PREFIX.length);
  }

  // Some node replies are a JSON string of the form {"error":"..."}.
  const trimmed = msg.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed.error === "string") {
        msg = parsed.error;
      }
    } catch {
      // not JSON after all; keep msg as-is
    }
  }

  if (msg.includes("not on the allowed admins list")) {
    return (
      "This wallet is not an admin on the node (not in ALLOWED_ADMINS and not " +
      "on an admin access list)."
    );
  }

  if (typeof err?.httpStatus === "number") {
    return `Node replied ${err.httpStatus}: ${msg}`;
  }
  return msg;
}

/** Wrap every lib call so a node rejection becomes `<what> failed: <reason>`. */
export async function callNode<T>(
  what: string,
  fn: () => Promise<T>,
): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw new Error(`${what} failed: ${formatNodeError(e)}`, { cause: e });
  }
}

/**
 * Fetch the node's public status, or throw. `validateNode` already handles P2P
 * readiness, timeouts, and returns null on failure. For detailed status we still
 * call validateNode first (it guarantees libp2p is ready for a P2P node), then
 * ask for the detailed payload.
 */
export async function getStatusOrThrow(
  nodeUrl: string,
  detailed = false,
): Promise<NodeStatus> {
  if (!detailed) {
    const s = await validateNode(nodeUrl);
    if (!s) throw new Error(`Could not get status of ${nodeUrl}`);
    return s;
  }

  // Detailed: ensure the node is reachable / libp2p is warm, then request the
  // detailed status (getNodeStatus(uri, signal, detailed=true) in lib v11 —
  // the old standalone getNodeDetailedStatus was folded into getNodeStatus).
  const warm = await validateNode(nodeUrl);
  if (!warm) throw new Error(`Could not get status of ${nodeUrl}`);
  try {
    const s = await ProviderInstance.getNodeStatus(
      nodeUrl,
      AbortSignal.timeout(STATUS_TIMEOUT_MS),
      true,
    );
    if (s) return s;
  } catch (e) {
    // Surface why the detailed fetch failed instead of a bare "Could not get
    // status" (the real cause would otherwise only live in `cause`).
    throw new Error(
      `Could not get status of ${nodeUrl}: ${formatNodeError(e)}`,
      { cause: e },
    );
  }
  throw new Error(`Could not get status of ${nodeUrl}`);
}

/**
 * Does the node publish any admin access list the caller could be a member of?
 *
 * The node reports `allowedAdmins.accessLists` as a **per-chain map**
 * `{ [chainId]: contractAddress[] }` (ocean.js >= 11.0.0-next.4; next.3 mistyped
 * it as a flat `string[]`). A wallet can be an admin via a list on ANY chain, so
 * a non-empty list under any chain means the node *might* authorize it. We also
 * accept a bare array defensively, so an older node's flat form still counts.
 */
export function hasAdminAccessList(accessLists: unknown): boolean {
  if (!accessLists || typeof accessLists !== "object") return false;
  if (Array.isArray(accessLists)) return accessLists.length > 0; // legacy flat form
  return Object.values(accessLists as Record<string, unknown>).some(
    (v) => Array.isArray(v) && v.length > 0,
  );
}

/**
 * Where an address stands against the node's published admin set.
 *  - "direct": in allowedAdmins.addresses
 *  - "maybe":  not listed, but the node has an admin access list (membership is
 *              on-chain; only the node can tell for sure)
 *  - "no":     neither
 */
export function adminStanding(
  status: NodeStatus,
  address: string,
): "direct" | "maybe" | "no" {
  const addresses = status.allowedAdmins?.addresses ?? [];
  const target = address.toLowerCase();
  if (addresses.some((a) => a?.toLowerCase() === target)) return "direct";

  if (hasAdminAccessList(status.allowedAdmins?.accessLists)) return "maybe";

  return "no";
}

/**
 * Pre-flight admin check from the node's public status before any signed admin
 * call. Returns the status so callers can reuse it (chain validation, node
 * address). A "no" is a hard, client-side stop; a "maybe" is a heads-up — the
 * node makes the final on-chain decision.
 */
export async function assertLikelyAdmin(
  nodeUrl: string,
  signer: Signer,
): Promise<NodeStatus> {
  const status = await getStatusOrThrow(nodeUrl);
  const address = await signer.getAddress();
  const standing = adminStanding(status, address);

  if (standing === "no") {
    const addresses = status.allowedAdmins?.addresses ?? [];
    throw new Error(
      `${address} is not an admin on this node. Allowed admins: ${
        addresses.join(", ") || "none configured"
      }`,
    );
  }
  if (standing === "maybe") {
    out.info(
      chalk.yellow(
        "Not in ALLOWED_ADMINS; the node will check its admin access lists.",
      ),
    );
  }
  return status;
}

/** Throw unless the node serves `chainId` (a node-side parameter, never the CLI's default chain). */
export function requireNodeChain(status: NodeStatus, chainId: number): void {
  const ids = nodeChainIds(status);
  if (!ids.includes(String(chainId))) {
    throw new Error(
      `Chain ${chainId} is not served by this node. Node chains: ${ids.join(
        ", ",
      )}`,
    );
  }
}

/**
 * Parse a non-negative integer from a string or number. Rejects `true` (a bare
 * Commander option with no value), non-integers and negatives. Zero is only
 * allowed when `allowZero` is set.
 */
export function parsePositiveInt(
  value: unknown,
  label: string,
  allowZero = false,
): number {
  const noun = allowZero ? "non-negative integer" : "positive integer";
  const bad = () => {
    throw new Error(`${label} must be a ${noun}, got "${value}"`);
  };
  // A plain run of digits only. This rejects bare options (true), empty / null /
  // undefined, and the surprising coercions Number() would otherwise accept:
  // "0x10", "1e3", "1.5", and whitespace.
  if (typeof value === "number") {
    if (!Number.isInteger(value) || value < 0) bad();
  } else if (typeof value === "string") {
    if (!/^\d+$/.test(value)) bad();
  } else {
    bad();
  }
  const n = Number(value);
  // Guard against silently losing precision for huge inputs (e.g. a chainId
  // above 2^53); the node could never match such a value anyway.
  if (!Number.isSafeInteger(n)) bad();
  if (n === 0 && !allowZero) bad();
  return n;
}

/** Parse an on/off-ish string into a real boolean. */
export function parseOnOff(value: unknown): boolean {
  const v = String(value).trim().toLowerCase();
  if (["on", "true", "1", "enable", "enabled"].includes(v)) return true;
  if (["off", "false", "0", "disable", "disabled"].includes(v)) return false;
  throw new Error('Expected "on" or "off"');
}

/**
 * Print the warning lines, then confirm. `--accept true` skips the prompt; with
 * no TTY and no --accept it is a hard error (never silently proceed). Modelled on
 * Commands.confirmServicePayment.
 */
export async function confirmOrAbort(
  lines: string[],
  question: string,
  accept?: string | boolean,
): Promise<boolean> {
  for (const line of lines) out.info(chalk.yellow(line));

  if (accept === true || accept === "true") {
    out.info(chalk.cyan("Auto-confirm enabled with --accept."));
    return true;
  }

  // JSON mode cannot prompt: require --accept and fail with a machine-readable code.
  if (out.isJson()) {
    out.fail(
      "CONFIRMATION_REQUIRED",
      'Pass "--accept true" to run this command with --output-format json.',
      { preview: lines },
    );
    return false;
  }

  if (!process.stdin.isTTY) {
    throw new Error(
      'Cannot prompt for confirmation (non-TTY). Use "--accept true" to skip.',
    );
  }

  const rl = createInterface({ input, output });
  try {
    const answer = (await rl.question(`${question} (y/n): `))
      .trim()
      .toLowerCase();
    if (answer === "y" || answer === "yes") return true;
    out.fail("CANCELLED", "Canceled.");
    return false;
  } finally {
    rl.close();
  }
}

// ---------------------------------------------------------------------------
// Commands (one exported function each). All take (nodeUrl, signer, opts) and
// return the data they printed, so a later JSON output mode is a thin wrapper.
// ---------------------------------------------------------------------------

export interface DownloadLogsOpts {
  output?: string;
  last?: string;
  from?: string;
  to?: string;
  maxLogs?: string;
  module?: string;
  level?: string;
  page?: string;
  all?: boolean;
}

export async function downloadNodeLogs(
  nodeUrl: string,
  signer: Signer,
  opts: DownloadLogsOpts,
) {
  const {
    output: outDir,
    last,
    from,
    to,
    maxLogs,
    module,
    level,
    page,
    all,
  } = opts;

  if (!outDir) throw new Error("An output directory is required.");

  if (last && (from || to)) {
    throw new Error("Use either --last or --from/--to, not both");
  }
  if ((from && !to) || (!from && to)) {
    throw new Error("Both --from and --to are required for a time range");
  }
  if (all && page) {
    throw new Error("Use either --all or --page");
  }

  let fromStr: string;
  let toStr: string;
  if (last) {
    const hours = parsePositiveInt(last, "--last");
    const now = Date.now();
    fromStr = String(now - hours * 60 * 60 * 1000);
    toStr = String(now);
  } else if (from && to) {
    const fromMs = parsePositiveInt(from, "--from", true);
    const toMs = parsePositiveInt(to, "--to", true);
    if (!(fromMs < toMs)) {
      throw new Error("--from must be earlier than --to");
    }
    fromStr = String(fromMs);
    toStr = String(toMs);
  } else {
    // default: the last hour (unchanged historical default)
    const now = Date.now();
    fromStr = String(now - 60 * 60 * 1000);
    toStr = String(now);
  }

  const max = maxLogs
    ? Math.min(parsePositiveInt(maxLogs, "--maxLogs"), 1000)
    : 100;

  await assertLikelyAdmin(nodeUrl, signer);

  let logs: unknown;
  if (all) {
    const collected: unknown[] = [];
    const MAX_PAGES = 100;
    let hitCap = false;
    let p = 1;
    for (; p <= MAX_PAGES; p++) {
      const batch = await callNode("downloadNodeLogs", () =>
        ProviderInstance.downloadNodeLogs(
          nodeUrl,
          signer,
          fromStr,
          toStr,
          max,
          module,
          level,
          p,
        ),
      );
      if (!Array.isArray(batch)) {
        throw new Error(
          "Unexpected reply from node: " + JSON.stringify(batch).slice(0, 200),
        );
      }
      collected.push(...batch);
      if (batch.length < max) break;
      if (p === MAX_PAGES) hitCap = true;
    }
    if (hitCap) {
      out.info(
        chalk.yellow(
          `Stopped after ${MAX_PAGES} pages; there may be more logs.`,
        ),
      );
    }
    logs = collected;
  } else {
    logs = await callNode("downloadNodeLogs", () =>
      ProviderInstance.downloadNodeLogs(
        nodeUrl,
        signer,
        fromStr,
        toStr,
        max,
        module,
        level,
        page ? parsePositiveInt(page, "--page") : undefined,
      ),
    );
  }

  if (!Array.isArray(logs)) {
    throw new Error(
      "Unexpected reply from node: " + JSON.stringify(logs).slice(0, 200),
    );
  }

  // Create the directory only now that we have logs to write — a bad --last /
  // --from / --to above should not leave an empty directory behind.
  fs.mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, "logs.json");
  fs.writeFileSync(file, JSON.stringify(logs, null, 2));
  out.info(chalk.green(`${logs.length} log entries saved to ${file}`));

  if (!all && logs.length === max) {
    out.info(
      chalk.yellow(
        `Result hit the --maxLogs limit (${max}); there may be more. Use --page or --all.`,
      ),
    );
  }
  return logs;
}

export async function getNodeLog(
  nodeUrl: string,
  signer: Signer,
  opts: { id?: string },
) {
  const { id } = opts;
  if (!id) throw new Error("A log id is required.");
  await assertLikelyAdmin(nodeUrl, signer);
  const log = await callNode("getNodeLog", () =>
    ProviderInstance.getNodeLog(nodeUrl, signer, id),
  );
  if (!out.isJson()) out.info(renderNodeLog(log));
  return log;
}

export async function getNodeStatus(
  nodeUrl: string,
  signer: Signer,
  opts: { detailed?: boolean },
) {
  const detailed = !!opts.detailed;
  const status = await getStatusOrThrow(nodeUrl, detailed);
  const address = await signer.getAddress();
  const standing = adminStanding(status, address);

  // Render only for humans: in JSON mode the data is returned and emitted by the
  // action's out.result, so evaluating the renderer here would be wasted work (and
  // a field-shape surprise must never fail a JSON command).
  if (!out.isJson())
    out.info(renderNodeStatus(status, { detailed, address, standing }));
  return status;
}

export async function setMaintenance(
  nodeUrl: string,
  signer: Signer,
  opts: { state?: string },
) {
  const enabled = parseOnOff(opts.state);
  await assertLikelyAdmin(nodeUrl, signer);
  const { maintenance } = await callNode("setMaintenance", () =>
    ProviderInstance.setMaintenance(nodeUrl, signer, enabled),
  );
  out.info(
    `Maintenance mode is now ${maintenance ? "ENABLED" : "disabled"}.`,
  );
  if (maintenance) {
    out.info(
      'New compute/service requests are rejected; running jobs continue. Run "getNodeStatus --detailed" to see when the node is drained.',
    );
    out.info(
      "Note: a MAINTENANCE_MODE env var on the node overrides this at its next boot.",
    );
  }
  return { maintenance };
}

export async function getNodeConfig(
  nodeUrl: string,
  signer: Signer,
  opts: { file?: string },
) {
  await assertLikelyAdmin(nodeUrl, signer);
  const config = await callNode("getNodeConfig", () =>
    ProviderInstance.getNodeConfig(nodeUrl, signer),
  );
  const pretty = JSON.stringify(config, null, 2);
  const masked = maskConfigSecrets(config);
  if (opts.file) {
    // The node masks its privateKey, but the rest of the config may hold other
    // secrets (RPC API keys, DB/typesense credentials). `mode` on writeFileSync
    // only applies when the file is *created*, so writing over an existing
    // world-readable destination would leak them. Write to a private temp file
    // in the same directory and atomically rename it into place, so the secrets
    // are never readable by other users and a partial write never clobbers the
    // destination. The temp name is randomized and created exclusively (wx +
    // O_EXCL) so we can neither follow a pre-planted symlink nor overwrite an
    // attacker-staged file; cleanup only removes a temp WE created.
    const dir = path.dirname(opts.file);
    const tmp = path.join(
      dir,
      `.${path.basename(opts.file)}.${process.pid}.${crypto
        .randomBytes(6)
        .toString("hex")}.tmp`,
    );
    let created = false;
    try {
      // wx: O_CREAT | O_EXCL — fails if the path already exists (incl. a symlink),
      // and the mode is applied on this fresh creation.
      fs.writeFileSync(tmp, pretty, { mode: 0o600, flag: "wx" });
      created = true;
      fs.renameSync(tmp, opts.file);
    } catch (e) {
      if (created) {
        try {
          fs.unlinkSync(tmp);
        } catch {
          /* best-effort cleanup of the temp we created */
        }
      }
      throw e;
    }
    out.info(chalk.green(`Config saved to ${opts.file}`));
  } else {
    // Human and JSON share one masking policy: render from the masked config so a
    // credential the renderer's own regex would miss (e.g. "credential", or a secret
    // embedded in an RPC URL value) is hidden in both paths. Full config via --file.
    if (!out.isJson()) out.info(renderNodeConfig(masked));
  }
  return masked;
}

export async function setNodeConfig(
  nodeUrl: string,
  signer: Signer,
  opts: {
    file?: string;
    set?: string[];
    allowKeys?: string | boolean;
    accept?: string | boolean;
  },
) {
  const { file, set, allowKeys, accept } = opts;

  // Keys that would pollute the prototype chain if assigned — never copied.
  const BLOCKED_KEYS = new Set(["__proto__", "constructor", "prototype"]);

  // 1. Build the patch (copy own keys explicitly so a "__proto__" key in the
  //    file cannot reach Object.prototype via assignment).
  const patch: Record<string, any> = Object.create(null);
  if (file) {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Config file must contain a JSON object");
    }
    for (const [k, v] of Object.entries(parsed)) {
      if (BLOCKED_KEYS.has(k)) continue;
      patch[k] = v;
    }
  }
  if (Array.isArray(set)) {
    for (const entry of set) {
      const eq = entry.indexOf("=");
      if (eq < 0) {
        throw new Error(`--set entry must be key=value, got "${entry}"`);
      }
      const key = entry.slice(0, eq);
      if (BLOCKED_KEYS.has(key)) {
        throw new Error(`--set key "${key}" is not allowed`);
      }
      const raw = entry.slice(eq + 1);
      let value: any;
      try {
        value = JSON.parse(raw);
      } catch {
        value = raw;
      }
      patch[key] = value;
    }
  }
  if (!file && !(Array.isArray(set) && set.length > 0)) {
    throw new Error("Provide a config file or at least one --set key=value");
  }

  // 2. The node's own masked fields must never be echoed back.
  if ("over" in patch) {
    delete patch.over;
    out.info(
      chalk.yellow(
        'Ignoring "over" (a getNodeConfig artifact, not a config key).',
      ),
    );
  }
  if ("keys" in patch) {
    const allow = allowKeys === true || allowKeys === "true";
    if (!allow) {
      delete patch.keys;
      out.info(
        chalk.yellow(
          'Ignoring "keys" (a config saved by getNodeConfig contains a masked private key). Pass --allowKeys true to send it.',
        ),
      );
    } else if (
      patch.keys &&
      typeof patch.keys === "object" &&
      typeof patch.keys.privateKey === "string" &&
      patch.keys.privateKey.includes("HIDDEN")
    ) {
      throw new Error(
        "keys.privateKey is the masked placeholder; refusing to overwrite the node's key with it",
      );
    }
  }

  // 3. Nothing left to send.
  if (Object.keys(patch).length === 0) {
    throw new Error("Nothing to update");
  }

  // 4. Admin check + current config for the replace preview.
  await assertLikelyAdmin(nodeUrl, signer);
  const current = await callNode("getNodeConfig", () =>
    ProviderInstance.getNodeConfig(nodeUrl, signer),
  );

  // 5. Confirm (the node shallow-merges top-level keys: each listed key is replaced whole).
  // A config patch can carry secrets under many keys — the node's private key
  // (`keys`), RPC URLs with embedded credentials (`supportedNetworks`), and DB /
  // Typesense passwords among others — and this preview is printed even with
  // --accept and even if the user then declines. There is no reliable allowlist
  // of "safe" keys, so we never print values: the preview lists only the NAMES of
  // the keys being replaced (whether each is added or overwritten), which is the
  // load-bearing fact the user is confirming (the node replaces each key whole).
  const lines = [
    "The node shallow-merges top-level keys. Each key below is REPLACED as a whole",
    "(values hidden — a config patch may contain private keys, RPC credentials, etc.):",
  ];
  for (const key of Object.keys(patch)) {
    const action =
      current && typeof current === "object" && key in current
        ? "overwrite"
        : "add";
    lines.push(`  ${key} (${action})`);
  }
  if (!(await confirmOrAbort(lines, `Push this config to ${nodeUrl}?`, accept)))
    return;

  // 6. Push.
  const merged = await callNode("setNodeConfig", () =>
    ProviderInstance.setNodeConfig(nodeUrl, signer, patch),
  );
  out.info(chalk.green("Config updated and reloaded."));
  out.info(`Keys sent: ${Object.keys(patch).join(", ")}`);
  // The node may echo merged config back; mask it (same policy as getNodeConfig) so a
  // credential in the reply can't reach JSON stdout. No-op for a plain ack.
  return maskConfigSecrets(merged);
}

export async function stopNode(
  nodeUrl: string,
  signer: Signer,
  opts: { accept?: string | boolean },
) {
  await assertLikelyAdmin(nodeUrl, signer);
  const ok = await confirmOrAbort(
    [
      `This stops the node process at ${nodeUrl}.`,
      "It only comes back if a supervisor (docker restart policy, systemd) restarts it.",
    ],
    "Stop the node?",
    opts.accept,
  );
  if (!ok) return;

  try {
    await ProviderInstance.stopNode(nodeUrl, signer);
    out.info(
      chalk.green(
        "Node acknowledged the stop request; it exits in about 2 seconds.",
      ),
    );
  } catch (e) {
    const reason = formatNodeError(e);
    const hasHttpStatus =
      typeof (e as { httpStatus?: unknown })?.httpStatus === "number";
    // A transport error with no httpStatus after the stop was sent usually means
    // the node already went down (common over P2P). But an admin rejection must
    // NOT be masked as success — rethrow it.
    if (hasHttpStatus || reason.includes("not an admin")) {
      throw new Error(`stopNode failed: ${reason}`, { cause: e });
    }
    out.info(
      chalk.yellow(
        `No clean reply (${reason}). Over P2P this usually means the node already stopped; check with getNodeStatus.`,
      ),
    );
  }
}

export async function adminStopJob(
  nodeUrl: string,
  signer: Signer,
  opts: { job?: string; accept?: string | boolean },
) {
  const { job, accept } = opts;
  if (!job || !job.includes("-")) {
    throw new Error(
      'jobId must be "<clusterHash>-<jobId>", as printed by startCompute',
    );
  }
  await assertLikelyAdmin(nodeUrl, signer);
  const ok = await confirmOrAbort(
    [`This stops compute job ${job} regardless of who owns it.`],
    "Stop the job?",
    accept,
  );
  if (!ok) return;

  const reply = await callNode("adminStopJob", () =>
    ProviderInstance.adminStopJob(nodeUrl, signer, job),
  );
  out.info(chalk.green("Job stop requested."));
  return reply;
}

export async function reindexTx(
  nodeUrl: string,
  signer: Signer,
  opts: { chainId?: string; tx?: string },
) {
  const { chainId, tx } = opts;
  if (!chainId) throw new Error("A chainId is required.");
  if (!tx) throw new Error("A transaction hash is required.");
  const id = parsePositiveInt(chainId, "chainId");
  if (!/^0x[A-Fa-f0-9]{64}$/.test(tx)) {
    throw new Error("Invalid transaction hash");
  }
  const status = await assertLikelyAdmin(nodeUrl, signer);
  requireNodeChain(status, id);
  const res = await callNode("reindexTx", () =>
    ProviderInstance.reindexTx(nodeUrl, signer, id, tx),
  );
  out.info(
    chalk.green(`Reindex queued: job ${res.jobId} (${res.status})`),
  );
  return res;
}

export async function reindexChain(
  nodeUrl: string,
  signer: Signer,
  opts: { chainId?: string; block?: string; accept?: string | boolean },
) {
  const { chainId, block, accept } = opts;
  if (!chainId) throw new Error("A chainId is required.");
  const id = parsePositiveInt(chainId, "chainId");
  // Only an OMITTED block (undefined) means "reset from the deployment block" — the
  // documented default. An explicitly-supplied empty/invalid block must be rejected, not
  // silently treated as a full reset. parsePositiveInt("") throws; "0" stays valid.
  const blockNum =
    block === undefined ? undefined : parsePositiveInt(block, "block", true);

  const status = await assertLikelyAdmin(nodeUrl, signer);
  requireNodeChain(status, id);

  const ok = await confirmOrAbort(
    [
      `This resets the indexer for chain ${id} and reindexes from ${
        blockNum ?? "the deployment block"
      }.`,
      "Assets on that chain may be unavailable until it catches up.",
    ],
    `Reindex chain ${id}?`,
    accept,
  );
  if (!ok) return;

  const res = await callNode("reindexChain", () =>
    ProviderInstance.reindexChain(nodeUrl, signer, id, blockNum),
  );
  out.info(
    chalk.green(`Reindex queued: job ${res.jobId} (${res.status})`),
  );
  return res;
}

export async function indexer(
  nodeUrl: string,
  signer: Signer,
  opts: { action?: string; chainId?: string; accept?: string | boolean },
) {
  const { action, chainId, accept } = opts;
  const act = String(action).trim().toLowerCase();
  if (act !== "start" && act !== "stop") {
    throw new Error('Action must be "start" or "stop"');
  }
  // Only an omitted chainId means "all chains". Any explicitly-supplied value
  // (including an empty string) is validated, so a bad value is rejected rather
  // than silently widening the scope to every chain.
  const id =
    chainId === undefined ? undefined : parsePositiveInt(chainId, "chainId");

  const status = await assertLikelyAdmin(nodeUrl, signer);
  if (id !== undefined) requireNodeChain(status, id);

  if (act === "stop") {
    const ok = await confirmOrAbort(
      [
        `This stops indexing for ${
          id !== undefined ? "chain " + id : "ALL chains"
        } on the node.`,
      ],
      "Stop indexing?",
      accept,
    );
    if (!ok) return;
  }

  await callNode("handleIndexingThread", () =>
    ProviderInstance.handleIndexingThread(
      nodeUrl,
      signer,
      act === "start" ? "START_THREAD" : "STOP_THREAD",
      id,
    ),
  );
  out.info(
    chalk.green(
      `Indexer ${act} requested for ${
        id !== undefined ? "chain " + id : "all chains"
      }.`,
    ),
  );
}

export async function collectFees(
  nodeUrl: string,
  signer: Signer,
  opts: {
    chainId?: string;
    token?: string;
    to?: string;
    amount?: string;
    accept?: string | boolean;
  },
) {
  const { chainId, token, to, amount, accept } = opts;
  if (!chainId) throw new Error("A chainId is required.");
  if (!token) throw new Error("A token address is required.");
  if (!to) throw new Error("A destination address is required.");
  const id = parsePositiveInt(chainId, "chainId");
  if (!isAddress(token)) throw new Error("Invalid token address");
  if (!isAddress(to)) throw new Error("Invalid destination address");

  if (amount !== undefined && !/^\d+(\.\d+)?$/.test(amount)) {
    throw new Error("Invalid amount");
  }
  // Reject an explicit zero amount. A 0-value transfer is never useful, and some
  // downstream layers treat tokenAmount:"0" as "amount omitted" — which would sweep the
  // ENTIRE balance instead. To sweep intentionally, omit --amount (that path is previewed
  // as "ENTIRE BALANCE" and confirmed separately).
  if (amount !== undefined && Number(amount) === 0) {
    throw new Error(
      "Amount is zero. Specify a positive amount, or omit --amount entirely to sweep the whole balance (which is confirmed separately).",
    );
  }

  const status = await assertLikelyAdmin(nodeUrl, signer);
  requireNodeChain(status, id);

  const isNative = token.toLowerCase() === ZeroAddress.toLowerCase();
  const lines = [
    `Transfer from the node wallet ${status.address}`,
    `  chain:       ${id}`,
    `  token:       ${token}${isNative ? " (native token)" : ""}`,
    `  destination: ${to}`,
    `  amount:      ${
      amount !== undefined ? amount : "ENTIRE BALANCE (no amount given)"
    }`,
  ];
  if (amount === undefined) {
    lines.push(
      chalk.red(
        "No amount was given: the node will send its WHOLE balance of this token.",
      ),
    );
  }
  if (to.toLowerCase() === ZeroAddress.toLowerCase()) {
    lines.push(
      chalk.red(
        "Destination is the zero address: these funds will be BURNED, not recoverable.",
      ),
    );
  }
  if (!(await confirmOrAbort(lines, "Send the transaction?", accept))) return;

  // Build params so tokenAmount is ABSENT (not "" / 0) when no amount was given.
  const params: {
    chainId: number;
    tokenAddress: string;
    destinationAddress: string;
    tokenAmount?: string;
  } = {
    chainId: id,
    tokenAddress: token,
    destinationAddress: to,
  };
  if (amount !== undefined) params.tokenAmount = amount;

  const res = await callNode("collectFees", () =>
    ProviderInstance.collectFees(nodeUrl, signer, params),
  );
  out.info(chalk.green(`Fees collected. Transaction: ${res.tx}`));
  return res;
}
