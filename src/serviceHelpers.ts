import util from "util";
import chalk from "chalk";
import { Signer } from "ethers";
import {
  ProviderInstance,
  amountToUnits,
  unitsToAmount,
  getTokenDecimals,
  ComputeEnvironment,
  ComputeResource,
  ComputeResourceRequest,
  ServicePortRequest,
  ServiceJob,
  ServiceReadiness,
  ServiceReadinessState,
  ServiceImagePullProgress,
  ServiceModelDownload,
  ServiceStatusNumber,
  ServiceTemplatePublic,
  TemplateResourceRequirement,
  sizeSharedResources,
  planGpuLayouts,
  grantableAmount,
} from "@oceanprotocol/lib";
import { getConfigFor } from "./rpcRegistry.js";
import { escrowContractFor } from "./escrowHelpers.js";
import { out, errMsg } from "./output.js";

// ---------------------------------------------------------------------------
// 4.1 Status labels
// ---------------------------------------------------------------------------

export const SERVICE_STATUS_LABELS: Record<number, string> = {
  10: "Starting",
  11: "Pulling image",
  12: "Image pull FAILED",
  13: "Building image",
  14: "Image build FAILED",
  15: "Image VULNERABLE",
  20: "Locking escrow",
  30: "Claiming payment",
  40: "Running",
  50: "Stopping",
  70: "Stopped",
  75: "Expired",
  99: "Error",
};

// Statuses that mean the service failed and will never reach Running.
export const TERMINAL_FAILURE_STATUSES = [12, 14, 15, 99];

/**
 * Thrown by pollServiceStatus when the service reaches a terminal FAILED state (as
 * opposed to a timeout). Carries the terminal job so the caller can surface it as a
 * failure with data rather than mistaking it for a benign "didn't start in time" wait.
 */
export class ServicePollFailure extends Error {
  constructor(
    message: string,
    public readonly job: ServiceJob,
  ) {
    super(message);
    this.name = "ServicePollFailure";
  }
}

// Any status the poller should stop on (failure or benign end state).
export function isTerminal(status: number): boolean {
  return (
    TERMINAL_FAILURE_STATUSES.includes(status) || [70, 75].includes(status)
  );
}

export function statusLabel(status: number, statusText?: string): string {
  // Prefer the node-provided statusText; fall back to the local map.
  return statusText || SERVICE_STATUS_LABELS[status] || `status ${status}`;
}

// Colorize a status string: green for Running, red for failures, yellow otherwise.
function colorForStatus(status: number, text: string): string {
  if (status === ServiceStatusNumber.Running) return chalk.green(text);
  if (TERMINAL_FAILURE_STATUSES.includes(status)) return chalk.red(text);
  return chalk.yellow(text);
}

// ---------------------------------------------------------------------------
// 4.1b Service readiness & startup-progress formatters
// ---------------------------------------------------------------------------
//
// Added for ocean.js's service-readiness types (lib >= 10.2.0). A container at
// status Running (40) has only *started*; a model server (vLLM, llama.cpp,
// ComfyUI, ...) may take minutes more before it answers requests. `readiness`
// is the real "can I use this yet?" signal, and `imagePull` / `modelDownload`
// explain why a long warm-up is taking so long. All three fields are optional
// and routinely absent (nodes predating readiness reporting, or services with
// no exposed port to probe), so every formatter is only ever called behind a
// presence guard and never assumes a sub-field is set.
//
// Owner-only probe details (httpStatus, consecutiveFailures, lastError,
// probedUrl, lastCheckedAt) are stripped by the node from SERVICE_LIST
// responses, so they appear via getServiceStatus but not getServices. We never
// branch on which command called us: presence is the signal — we render what
// is there and omit what is not.

// Node-supplied free-text (engine, lastError, modelId, ...) is rendered to the
// user's terminal. Strip C0/C1 control characters — including ESC — so a
// hostile or buggy node cannot inject ANSI escapes (cursor moves, screen
// clears, color) or break the single-line layout, and cap the length so a huge
// lastError cannot flood the screen. The TS types say these fields are strings,
// but they come off the node API and are not runtime-enforced, so a malformed or
// hostile node can send a non-string (object/array/number). Coerce first so a bad
// value degrades to text instead of throwing `s.replace is not a function` and
// crashing the polling loop. Pure; safe on any value.
export function cleanNodeText(s: unknown, maxLen = 200): string {
  const str = typeof s === "string" ? s : String(s ?? "");
  // eslint-disable-next-line no-control-regex
  const stripped = str.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim();
  return stripped.length > maxLen ? `${stripped.slice(0, maxLen - 1)}…` : stripped;
}

// Human-readable byte size. Returns "n/a" for a missing/negative value so the
// progress formatters degrade gracefully on a partial object.
export function formatBytes(n?: number): string {
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return "n/a";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let value = n;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i++;
  }
  const str =
    i === 0 ? String(Math.round(value)) : value.toFixed(1).replace(/\.0$/, "");
  return `${str}${units[i]}`;
}

// Colorize a readiness state: ready=green, waiting=yellow, failing=red,
// unknown=dim. Mirrors colorForStatus.
export function colorForReadiness(
  state: ServiceReadinessState,
  text: string,
): string {
  switch (state) {
    case "ready":
      return chalk.green(text);
    case "waiting":
      return chalk.yellow(text);
    case "failing":
      return chalk.red(text);
    default:
      return chalk.dim(text); // 'unknown'
  }
}

// One-line readiness summary, e.g. "ready (vllm)" or
// "failing (vllm) — HTTP 503, 3 consecutive failures". Owner-only diagnostics
// are appended only when present AND the workload is not already ready (a 200
// httpStatus on a ready probe is just noise). `engine` is a free-form string in
// the lib type, so it is echoed verbatim.
export function summarizeReadiness(r: ServiceReadiness): string {
  const engine = r.engine ? ` (${cleanNodeText(r.engine, 40)})` : "";
  // `state` is a TS union but not enforced at runtime, so sanitize the displayed
  // text like any other node string. The color switch still receives the raw
  // enum (a spoofed value falls through to dim), and isServiceReady compares the
  // raw structured value — so sanitizing the label never affects control flow.
  const head = `${colorForReadiness(r.state, cleanNodeText(r.state, 40))}${engine}`;
  if (r.state === "ready") return head;

  const details: string[] = [];
  if (typeof r.httpStatus === "number") details.push(`HTTP ${r.httpStatus}`);
  if (typeof r.consecutiveFailures === "number" && r.consecutiveFailures > 0) {
    details.push(
      `${r.consecutiveFailures} consecutive failure${
        r.consecutiveFailures === 1 ? "" : "s"
      }`,
    );
  }
  if (r.lastError) details.push(`last error: ${cleanNodeText(r.lastError)}`);
  return details.length ? `${head} — ${details.join(", ")}` : head;
}

// Readiness predicate for a --wait-ready poll: the container is Running AND the
// workload reports it answers requests. Exported (and reused by startService)
// so the production condition is the one under test, not a copy.
export function isServiceReady(job: ServiceJob): boolean {
  return (
    job.status === ServiceStatusNumber.Running &&
    job.readiness?.state === "ready"
  );
}

// One-line image-pull summary, e.g. "extracting 820MB/1.2GB (68%)  layers 4/6".
export function summarizeImagePull(p: ServiceImagePullProgress): string {
  const bytes = `${formatBytes(p.downloadedBytes)}/${formatBytes(p.totalBytes)}`;
  const pct =
    typeof p.percent === "number" ? ` (${Math.round(p.percent)}%)` : "";
  const layers =
    typeof p.layersDone === "number" && typeof p.layersTotal === "number"
      ? `  layers ${p.layersDone}/${p.layersTotal}`
      : "";
  // `phase` is a TS union but not enforced at runtime — it is node-controlled
  // free text, so sanitize it like any other node string.
  return `${cleanNodeText(p.phase, 40)} ${bytes}${pct}${layers}`;
}

// One-line model-download summary, e.g.
// "TheBloke/... 3.1GB/7.0GB (44%)  files 2/5 (1 in flight)". `modelId` is
// owner-only (stripped from SERVICE_LIST), so it is shown when present.
export function summarizeModelDownload(m: ServiceModelDownload): string {
  const id = m.modelId ? `${cleanNodeText(m.modelId, 80)} ` : "";
  const total =
    typeof m.totalBytes === "number" ? `/${formatBytes(m.totalBytes)}` : "";
  const pct =
    typeof m.percent === "number" ? ` (${Math.round(m.percent)}%)` : "";
  const filesTotal =
    typeof m.filesTotal === "number" ? `/${m.filesTotal}` : "";
  const inFlight =
    typeof m.filesInFlight === "number" && m.filesInFlight > 0
      ? ` (${m.filesInFlight} in flight)`
      : "";
  // filesComplete is typed `number` but comes from the node; coerce so a
  // non-number value cannot inject arbitrary text into the line.
  const complete = typeof m.filesComplete === "number" ? m.filesComplete : 0;
  return `${id}${formatBytes(
    m.downloadedBytes,
  )}${total}${pct}  files ${complete}${filesTotal}${inFlight}`;
}

// ---------------------------------------------------------------------------
// 4.2 Environment <-> template resource matching
// (delegates to ocean.js's unit-aware ServiceResources helpers)
// ---------------------------------------------------------------------------
//
// ocean.js v10 replaced ServiceTemplatePublic.requiredResources with
// `recommendedResources`, and turned TemplateResourceRequirement into a
// discriminated union: cpu/ram/disk members carry `id` + `recommended` (cpu in
// `cores`, ram/disk in `GB`), while the GPU member carries `type: 'gpu'` +
// `layouts` and no `id`. Because ram/disk are now declared in GB while a
// compute environment reports those resources in bytes, matching must be
// unit-aware — so we lean on the library's `sizeSharedResources` /
// `planGpuLayouts` instead of comparing raw numbers.

// Narrows a requirement to its shared (cpu/ram/disk) member — the GPU member is
// the only one without an `id`.
type SharedRequirement = Extract<TemplateResourceRequirement, { id: string }>;
type GpuRequirement = Extract<TemplateResourceRequirement, { type: "gpu" }>;

function isSharedRequirement(
  req: TemplateResourceRequirement,
): req is SharedRequirement {
  return "id" in req;
}

// Whole units of a single shared requirement a new booking could still get.
// Only meaningful for cpu (cores) — ram/disk use byte-vs-GB sizing handled by
// the library — so this stays a best-effort display helper.
export function availableFor(
  env: ComputeEnvironment,
  req: TemplateResourceRequirement,
): number {
  const resources: ComputeResource[] = env.resources ?? [];
  if (isSharedRequirement(req)) {
    const r = resources.find((x) => x.id === req.id);
    return r ? grantableAmount(r) : 0;
  }
  return resources
    .filter((x) => x.type === "gpu")
    .reduce((sum, x) => sum + grantableAmount(x), 0);
}

// Human-readable reason a template does not fit an env (or null when it fits).
export function templateMismatchReason(
  env: ComputeEnvironment,
  template?: ServiceTemplatePublic,
): string | null {
  if (!template) return null;
  const reqs = template.recommendedResources ?? [];
  const resources = env.resources ?? [];

  // Shared cpu/ram/disk: unit-aware sizing (GB -> bytes) from the library.
  const shared = reqs.filter(isSharedRequirement);
  if (shared.length && sizeSharedResources(resources, shared) === null) {
    // cpu is the only id we can compare in like units for a precise message.
    const cpu = shared.find((r) => r.id === "cpu");
    if (cpu && availableFor(env, cpu) < cpu.recommended) {
      return `cpu: recommended ${cpu.recommended} ${cpu.unit}, available ${availableFor(
        env,
        cpu,
      )}`;
    }
    return "insufficient cpu/ram/disk for the template's recommended resources";
  }

  // GPU: layout planning from the library.
  const gpu = reqs.find((r): r is GpuRequirement => !isSharedRequirement(r));
  if (gpu) {
    const gpuResources = resources.filter((r) => r.type === "gpu");
    if (planGpuLayouts({ gpuResources, requirement: gpu }).length === 0) {
      return `gpu: no layout on this environment satisfies the template's recommended ${gpu.recommended} ${gpu.unit} per GPU`;
    }
  }
  return null;
}

export function envSatisfiesTemplate(
  env: ComputeEnvironment,
  template?: ServiceTemplatePublic,
): boolean {
  return templateMismatchReason(env, template) === null;
}

export function findServiceEnvironments(
  envs: ComputeEnvironment[],
  template?: ServiceTemplatePublic,
): ComputeEnvironment[] {
  return (envs ?? []).filter(
    (e) => e.features?.services !== false && envSatisfiesTemplate(e, template),
  );
}

// ---------------------------------------------------------------------------
// 4.3 Default resources from a template
// ---------------------------------------------------------------------------

export function resolveServiceResources(
  template: ServiceTemplatePublic | undefined,
  env: ComputeEnvironment,
): ComputeResourceRequest[] {
  // Unit-aware sizing of the template's recommended cpu/ram/disk against the
  // environment (converts the template's GB figures to the bytes the node
  // expects, and drops zero amounts). GPU layout selection, when needed, is
  // left to an explicit --resources selection.
  const sizing = sizeSharedResources(
    env.resources ?? [],
    template?.recommendedResources,
  );
  if (sizing && sizing.requests.length) {
    return sizing.requests;
  }
  // Fallback: a minimal cpu + ram request.
  return (env.resources ?? [])
    .filter((r) => r.id === "cpu" || r.id === "ram")
    .map((r) => ({ id: r.id, amount: 1 }));
}

// ---------------------------------------------------------------------------
// 4.4 Cost estimation (same formula the node uses)
// ---------------------------------------------------------------------------

// Returns the estimated cost in HUMAN token amount, or null when the env has no
// fee schedule for (chainId, token) — the caller must abort in that case.
export function estimateServiceCost(
  env: ComputeEnvironment,
  chainId: number,
  token: string,
  resources: { id: string; amount: number }[],
  durationSeconds: number,
): number | null {
  const schedules = env.fees?.[String(chainId)];
  const schedule = schedules?.find(
    (f) => f.feeToken.toLowerCase() === token.toLowerCase(),
  );
  if (!schedule) return null;
  const priceFor = (id: string) =>
    Number(schedule.prices?.find((p) => p.id === id)?.price ?? 0);
  const minutes = Math.ceil(durationSeconds / 60);
  return resources.reduce(
    (sum, r) => sum + priceFor(r.id) * r.amount * minutes,
    0,
  );
}

// ---------------------------------------------------------------------------
// 4.5 userData parsing + validation
// ---------------------------------------------------------------------------

// inlineJson wins over filePath. Returns undefined when neither is given.
// `template` (optional) is used only to validate/warn about keys.
export function parseUserData(
  inlineJson?: string,
  parsedFromFile?: Record<string, unknown>,
  template?: ServiceTemplatePublic,
): Record<string, unknown> | undefined {
  let data: Record<string, unknown> | undefined;
  if (typeof inlineJson === "string" && inlineJson.trim().length > 0) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(inlineJson);
    } catch {
      throw new Error("--user-data must be a valid JSON object");
    }
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      throw new Error(
        "--user-data must be a JSON object (not an array or primitive)",
      );
    }
    data = parsed as Record<string, unknown>;
  } else if (parsedFromFile) {
    if (
      typeof parsedFromFile !== "object" ||
      parsedFromFile === null ||
      Array.isArray(parsedFromFile)
    ) {
      throw new Error("--user-data-file must contain a JSON object");
    }
    data = parsedFromFile;
  }

  if (!data) return undefined;

  if (template) {
    const configurable = template.userConfigurableEnvVars ?? [];
    const byKey = new Map(configurable.map((v) => [v.key, v]));
    for (const key of Object.keys(data)) {
      const spec = byKey.get(key);
      if (!spec) {
        // Warn (don't fail) about keys the template does not advertise.
        out.warn(
          `Warning: userData key "${key}" is not listed in the template's userConfigurableEnvVars.`,
        );
        continue;
      }
      if (spec.validation) {
        let re: RegExp | undefined;
        try {
          re = new RegExp(spec.validation);
        } catch {
          re = undefined;
        }
        // Only validate string values; never print the value itself.
        const val = data[key];
        if (re && typeof val === "string" && !re.test(val)) {
          throw new Error(
            `userData value for "${key}" does not match the template's validation pattern`,
          );
        }
      }
    }
  }

  return data;
}

// Safe echo of userData: keys only, never values (may contain secrets).
export function describeUserDataKeys(
  data?: Record<string, unknown>,
): string | undefined {
  if (!data) return undefined;
  const keys = Object.keys(data);
  if (keys.length === 0) return undefined;
  return keys.join(", ");
}

// ---------------------------------------------------------------------------
// 4.6 Escrow: quote the payer's share, then fund it
// ---------------------------------------------------------------------------
//
// Two steps so the caller can ask for confirmation in between: the quote is read-only,
// and nothing is deposited or authorized until the user has seen what they pay.

// Read-only. Returns the payer's own share of the cost (human units): the full cost, or
// less when subsidy providers pre-fund part of the lock (zero when fully sponsored).
// Prints the error and returns null when it cannot be worked out.
/**
 * A JS number as a plain decimal string with at most `decimals` fraction digits — what
 * `amountToUnits` accepts. `String(n)` does not qualify: a float cost such as 0.1 + 0.2
 * prints 17 fraction digits (more than a 6-decimal token allows) and a tiny one prints in
 * exponent form, and both make the conversion throw. Rounds to nearest. Pure.
 */
export function toTokenPrecision(amount: number, decimals: number): string {
  if (!Number.isFinite(amount) || amount < 0) {
    throw new Error(`Invalid cost amount: ${amount}`);
  }
  return amount.toFixed(Math.min(Math.max(Math.trunc(decimals), 0), 100));
}

export async function quoteServicePayerShare(
  signer: Signer,
  token: string,
  costHuman: number, // from estimateServiceCost
  // Given the lock amount (base units), returns how much of it subsidy providers would
  // pre-fund at lock time. Omitted = nothing is pre-funded, the payer funds it all.
  quotePrefunded?: (lockUnits: bigint) => Promise<bigint>,
): Promise<string | null> {
  try {
    const decimals = await getTokenDecimals(signer, token);
    const lockUnits = BigInt(
      (
        await amountToUnits(
          signer,
          token,
          toTokenPrecision(costHuman, Number(decimals)),
          decimals,
        )
      ).toString(),
    );
    let prefundedUnits = quotePrefunded ? await quotePrefunded(lockUnits) : 0n;
    if (prefundedUnits > lockUnits) prefundedUnits = lockUnits;
    return await unitsToAmount(
      signer,
      token,
      (lockUnits - prefundedUnits).toString(),
      decimals,
    );
  } catch (error) {
    out.fail(
      "NODE_ERROR",
      `Error estimating the escrow amount: ${errMsg(error)}`,
      error,
    );
    return null;
  }
}

// Sends transactions: deposits whatever part of the payer's share is missing from
// escrow and creates or repairs the node's authorization. Call it only after the user
// confirmed. Prints actionable errors and returns false when escrow is not ready.
export async function fundServiceEscrow(
  signer: Signer,
  chainId: number,
  token: string,
  payee: string, // env.consumerAddress
  payerShareHuman: string, // from quoteServicePayerShare
  durationSeconds: number,
): Promise<boolean> {
  try {
    const config = getConfigFor(chainId);
    if (!config?.escrow) {
      out.fail(
        "CHAIN_NOT_CONFIGURED",
        `Escrow contract address not found for chain ${chainId}. Set ADDRESS_FILE to a deployment for this chain, or use a supported chain.`,
      );
      return false;
    }
    // Version-matched ABI, so the funds check can read a legacy escrow's authorizations.
    const escrow = await escrowContractFor(config.escrow, signer, chainId);
    const minLockSeconds = durationSeconds + 3600; // node getMinLockTime margin

    // Both amounts are HUMAN units (the lib compares them directly). Called even for a
    // payer share of 0: it deposits nothing then, but still creates or repairs the
    // authorization the node needs to create the lock.
    const validation = await escrow.verifyFundsForEscrowPayment(
      token,
      payee,
      payerShareHuman,
      payerShareHuman,
      String(minLockSeconds),
      "10",
    );

    if (validation.isValid === false) {
      out.fail(
        "INSUFFICIENT_FUNDS",
        `Escrow check failed: ${validation.message}`,
        {
          deposit: `npm run cli depositEscrow ${token} <amount>`,
          authorize: `npm run cli authorizeEscrow ${token} ${payee} <maxLockedAmount> <maxLockSeconds> <maxLockCounts>`,
          minLockSeconds,
        },
      );
      // Actionable next steps (stderr in JSON mode, stdout in human mode).
      out.info(
        chalk.yellow(
          `  → deposit funds:  npm run cli depositEscrow ${token} <amount>\n` +
            `  → authorize node: npm run cli authorizeEscrow ${token} ${payee} <maxLockedAmount> <maxLockSeconds> <maxLockCounts>\n` +
            `    (maxLockSeconds must be at least ${minLockSeconds} = duration + 3600)`,
        ),
      );
      return false;
    }
    return true;
  } catch (error) {
    out.fail(
      "TX_FAILED",
      `Error verifying escrow funds: ${errMsg(error)}`,
      error,
    );
    return false;
  }
}

// ---------------------------------------------------------------------------
// 4.7 Status polling
// ---------------------------------------------------------------------------

export async function pollServiceStatus(
  nodeUrl: string,
  signer: Signer,
  serviceId: string,
  target: ServiceStatusNumber,
  timeoutMs = 600_000,
  notContainerId?: string,
  // Optional readiness-aware stop condition. Defaults to "status reached
  // target" so existing callers are unchanged; startService passes a predicate
  // that also requires readiness 'ready' when --wait-ready is set.
  waitUntil?: (job: ServiceJob) => boolean,
): Promise<ServiceJob> {
  const started = Date.now();
  let lastStatus: number | undefined;
  let lastReadinessLine: string | undefined;
  let lastReadinessState: ServiceReadinessState | undefined;
  let lastImagePull: string | undefined;
  let lastModelDownload: string | undefined;
  let reachedTarget = false;
  let warnedNoReadiness = false;
  const reached = waitUntil ?? ((j: ServiceJob) => j.status === target);

  // eslint-disable-next-line no-constant-condition
  while (true) {
    let jobs: ServiceJob[] = [];
    try {
      jobs = await ProviderInstance.getServiceStatus(
        nodeUrl,
        signer,
        serviceId,
      );
    } catch (error) {
      // Transient errors while polling should not abort the whole wait.
      out.warn(
        `  (temporary error fetching status: ${
          (error as Error)?.message ?? error
        })`,
      );
    }

    // When replacing a container (restart passes the outgoing containerId as
    // notContainerId), ignore that container entirely — for BOTH the success check AND the
    // terminal-failure check — so its lingering terminal state doesn't fail the new run.
    // While only the outgoing container is present, `job` is undefined and we keep polling.
    const jobsForService = (jobs ?? []).filter(
      (j) => j.serviceId === serviceId,
    );
    const job = notContainerId
      ? jobsForService.find((j) => j.containerId !== notContainerId)
      : jobsForService[0];
    if (job) {
      if (job.status !== lastStatus) {
        lastStatus = job.status;
        out.info(
          `  Status: ${colorForStatus(
            job.status,
            statusLabel(job.status, job.statusText),
          )} (${job.status})`,
        );
      }

      // Readiness transitions and image-pull / model-download progress are
      // logged on change so a long warm-up shows *why* it is slow. Dedupe by
      // the rendered line (not just the state) so a changing lastError /
      // httpStatus while still 'failing' re-logs, but an identical many-layer
      // pull tick does not spam.
      if (job.readiness) {
        lastReadinessState = job.readiness.state;
        const line = summarizeReadiness(job.readiness);
        if (line !== lastReadinessLine) {
          lastReadinessLine = line;
          out.info(`  readiness: ${line}`);
        }
      }
      if (job.imagePull) {
        const line = summarizeImagePull(job.imagePull);
        if (line !== lastImagePull) {
          lastImagePull = line;
          out.info(`  image pull: ${line}`);
        }
      }
      if (job.modelDownload) {
        const line = summarizeModelDownload(job.modelDownload);
        if (line !== lastModelDownload) {
          lastModelDownload = line;
          out.info(`  model: ${line}`);
        }
      }

      // --wait-ready against a node that does not report readiness can only
      // ever time out (the predicate is never satisfied). Warn once so the user
      // is not left watching silent output for the full timeout.
      if (
        waitUntil &&
        job.status === target &&
        !job.readiness &&
        !warnedNoReadiness
      ) {
        warnedNoReadiness = true;
        out.warn(
          "  (this node reports no readiness for the service; --wait-ready can only time out — consider dropping it)",
        );
      }

      // `job` is already the non-outgoing container (selected above), so the
      // predicate alone decides success — no extra container check needed.
      if (job.status === target) reachedTarget = true;
      if (reached(job)) {
        return job;
      }

      if (TERMINAL_FAILURE_STATUSES.includes(job.status)) {
        // Tag the error so the caller can tell a genuine terminal failure apart from a
        // mere timeout: the service reaching a Failed state is NOT a soft "didn't start
        // in time" case and must surface as a failure (with the terminal job), not ok:true.
        const err = new ServicePollFailure(
          `Service ${serviceId} failed: ${statusLabel(
            job.status,
            job.statusText,
          )} (${job.status})`,
          job,
        );
        throw err;
      }
    }

    if (Date.now() - started > timeoutMs) {
      // With a readiness predicate, "reach Running" is misleading when the
      // container *did* reach Running but never became ready — say which.
      const secs = Math.round(timeoutMs / 1000);
      const base = `Timed out after ${secs}s waiting for service ${serviceId} to reach ${statusLabel(
        target,
      )}`;
      throw new Error(
        waitUntil
          ? reachedTarget
            ? `${base} and report readiness 'ready' (last readiness: ${
                lastReadinessState ? cleanNodeText(lastReadinessState, 40) : "not reported"
              })`
            : `${base} (never reached ${statusLabel(target)})`
          : base,
      );
    }

    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
}

// ---------------------------------------------------------------------------
// 4.8 Job pretty-printer
// ---------------------------------------------------------------------------

// Safe ISO expiry rendering: never throws on undefined/zero/invalid values.
export function formatExpiry(ms?: number): string {
  return typeof ms === "number" && ms > 0 ? new Date(ms).toISOString() : "n/a";
}

function relativeTime(ms: number): string {
  const diff = ms - Date.now();
  const abs = Math.abs(diff);
  const mins = Math.round(abs / 60000);
  if (mins < 60) return diff >= 0 ? `in ${mins}m` : `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  const rem = mins % 60;
  const label = `${hours}h${rem ? ` ${rem}m` : ""}`;
  return diff >= 0 ? `in ${label}` : `${label} ago`;
}

/**
 * Best-effort client-side pre-flight of pinned host ports against an env's
 * Service-on-Demand discovery, run BEFORE any escrow deposit so an obviously
 * doomed pin (out of range / already taken / too many ports) fails fast instead
 * of costing gas + an escrow deposit and only then getting a 400 from the node's
 * start handler. Returns a list of human-readable problems (empty = looks OK).
 *
 * The node's start-handler reservation stays authoritative and charge-safe; this
 * only catches the common mistakes the discovery snapshot can already see.
 * `usedHostPorts` is a snapshot, so an "already in use" verdict can race, but
 * erring toward not spending beats silently funding a request that will 400.
 * When the env advertises no `serviceOnDemand` (older node), returns [] — there
 * is nothing to check against and the node remains the authority.
 */
export function preflightServicePorts(
  ports: ServicePortRequest[] | undefined,
  serviceOnDemand:
    | {
        hostPortRange?: [number, number];
        usedHostPorts?: number[];
        maxPortsPerService?: number;
      }
    | undefined,
): string[] {
  if (!ports?.length || !serviceOnDemand) return [];
  const problems: string[] = [];
  const [start, end] = serviceOnDemand.hostPortRange ?? [];
  const hasRange = typeof start === "number" && typeof end === "number";
  const used = new Set(serviceOnDemand.usedHostPorts ?? []);
  const max = serviceOnDemand.maxPortsPerService;

  if (typeof max === "number" && ports.length > max) {
    problems.push(
      `declares ${ports.length} port(s) but this environment allows at most ${max} per service`,
    );
  }
  for (const p of ports) {
    if (p.hostPort === undefined) continue; // auto-allocated: node picks a free one
    if (hasRange && (p.hostPort < start! || p.hostPort > end!)) {
      problems.push(
        `host port ${p.hostPort} is outside this environment's range ${start}-${end}`,
      );
    } else if (used.has(p.hostPort)) {
      problems.push(
        `host port ${p.hostPort} is already in use on this environment`,
      );
    }
  }
  return problems;
}

/**
 * Human renderer for a ServiceJob — returns the block as a string so the same job
 * can be printed (human mode) or carried by the JSON envelope via `out.result`. The
 * node's ServiceJob has no `userData` field (it never echoes back the plaintext the
 * caller sent), so the whole object is safe to emit in JSON mode.
 */
export function renderServiceJob(
  job: ServiceJob,
  opts?: { verbose?: boolean },
): string {
  const lines: string[] = [];
  const header = colorForStatus(
    job.status,
    statusLabel(job.status, job.statusText),
  );
  lines.push(`\nService ${chalk.bold(job.serviceId)}   [${header}]`);
  lines.push(`  environment: ${job.environment}    owner: ${job.owner}`);

  const imageSpec = job.tag
    ? `${job.image}:${job.tag}`
    : job.checksum
      ? `${job.image}@${job.checksum}`
      : job.image;
  lines.push(`  image: ${imageSpec}`);

  const expires =
    typeof job.expiresAt === "number" && job.expiresAt > 0
      ? `${formatExpiry(job.expiresAt)}  (${relativeTime(job.expiresAt)})`
      : "n/a";
  lines.push(`  created: ${job.dateCreated}   expires: ${expires}`);

  if (job.endpoints?.length) {
    lines.push("  endpoints:");
    for (const ep of job.endpoints) {
      const hostPart = ep.hostPort ? ` → host port ${ep.hostPort}` : "";
      lines.push(
        `    → ${chalk.green(ep.url)}   (container port ${ep.containerPort}${hostPart})`,
      );
    }
  } else {
    lines.push("  endpoints: (not yet assigned — poll getServiceStatus)");
  }

  // Pinned host ports the node reserved, keyed by containerPort-as-string
  // (auto-allocated ports are absent). Lets the user confirm a pin took effect.
  if (
    job.requestedHostPorts &&
    Object.keys(job.requestedHostPorts).length > 0
  ) {
    lines.push(
      `  requested host ports: ${JSON.stringify(job.requestedHostPorts)}`,
    );
  }

  // Readiness + startup progress (all optional; absent on nodes predating
  // readiness reporting, or services with no port to probe). Readiness is the
  // field users care about most — Running (40) only means the container
  // started, not that the workload answers requests.
  if (job.readiness) {
    lines.push(`  readiness: ${summarizeReadiness(job.readiness)}`);
  }
  if (job.imagePull) {
    lines.push(`  image pull: ${summarizeImagePull(job.imagePull)}`);
  }
  if (job.modelDownload) {
    lines.push(`  model: ${summarizeModelDownload(job.modelDownload)}`);
  }

  const p = job.payment ?? {};
  const paymentBits = [
    p.cost !== undefined ? `cost ${p.cost}` : null,
    p.token ? `token ${p.token}` : null,
    p.lockTx ? `lockTx ${p.lockTx}` : null,
    p.claimTx ? `claimTx ${p.claimTx}` : null,
  ].filter(Boolean);
  const extendCount = job.extendPayments?.length ?? 0;
  lines.push(
    `  payment: ${paymentBits.join(" ") || "n/a"}${
      extendCount ? `   extends: ${extendCount}` : ""
    }`,
  );

  if (opts?.verbose) {
    lines.push(util.inspect(job, false, null, true));
  }
  return lines.join("\n");
}

export function printServiceJob(
  job: ServiceJob,
  opts?: { verbose?: boolean },
): void {
  console.log(renderServiceJob(job, opts));
}
