import fs from "fs";
import {
  ComputeEnvironment,
  ComputeResourceRequest,
  ServiceTemplatePublic,
  TemplateResourceRequirement,
  UserConfigurableEnvVar,
  planGpuLayouts,
  sizeSharedResources,
} from "@oceanprotocol/lib";
import {
  estimateServiceCost,
  resolveServiceResources,
  templateMismatchReason,
} from "./serviceHelpers.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

// ocean.js 10.0.0's ServiceTemplatePublic predates the node's catalogue fields
// (kind/service/outcome/category/includes/unlisted/order) and the `required` hint on
// user variables. The node already returns them, so widen the type locally. Delete
// the extra members here once ocean.js ships them.
export interface TemplateIncludedItem {
  name: string;
  kind: "model" | "workflow" | "customnode" | "other";
  sizeGb?: number;
  repoId?: string;
  url?: string;
}

export type TemplateEnvVar = UserConfigurableEnvVar & { required?: boolean };

export type TemplateInfo = Omit<
  ServiceTemplatePublic,
  "userConfigurableEnvVars"
> & {
  kind?: "service" | "bundle" | "curated";
  service?: string;
  outcome?: string;
  category?: string;
  includes?: TemplateIncludedItem[];
  unlisted?: boolean;
  order?: number;
  userConfigurableEnvVars?: TemplateEnvVar[];
};

type GpuRequirement = Extract<TemplateResourceRequirement, { type: "gpu" }>;

export const TEMPLATE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const DEFAULT_SERVICE_DURATION = 3600; // seconds
// Written by saveTemplate for required variables the user did not supply.
// startService refuses to start while a value still equals it.
export const USER_DATA_PLACEHOLDER = "REPLACE_ME";

// ---------------------------------------------------------------------------
// Listing
// ---------------------------------------------------------------------------

export interface TemplateFilter {
  category?: string;
  kind?: string;
  includeUnlisted?: boolean;
}

// Applies the catalogue filters and the catalogue order: entries with an `order`
// first (lowest first), the rest after them in node order.
export function selectTemplates(
  templates: TemplateInfo[],
  filter: TemplateFilter = {},
): { shown: TemplateInfo[]; hiddenUnlisted: number } {
  const category = filter.category?.toLowerCase();
  const kind = filter.kind?.toLowerCase();
  const matching = (templates ?? []).filter(
    (t) =>
      (!category || (t.category ?? "other") === category) &&
      (!kind || (t.kind ?? "service") === kind),
  );
  const listed = filter.includeUnlisted
    ? matching
    : matching.filter((t) => t.unlisted !== true);
  const shown = listed
    .map((t, index) => ({ t, index }))
    .sort((a, b) => {
      const ao = a.t.order ?? Number.POSITIVE_INFINITY;
      const bo = b.t.order ?? Number.POSITIVE_INFINITY;
      return ao === bo ? a.index - b.index : ao - bo;
    })
    .map((x) => x.t);
  return { shown, hiddenUnlisted: matching.length - listed.length };
}

export function imageRef(t: TemplateInfo): string {
  if (t.tag) return `${t.image}:${t.tag}`;
  if (t.checksum) return `${t.image}@${t.checksum}`;
  if (t.dockerfile) return `${t.image} (built from the template's Dockerfile)`;
  return t.image;
}

export function describeRequirement(r: TemplateResourceRequirement): string {
  if ("id" in r) return `${r.id} ${r.recommended} ${r.unit}`;
  const layouts = r.layouts
    .map((l) =>
      l.gpuCount === 1 ? "1 GPU" : `${l.gpuCount} x ${l.vramPerGpu} GB`,
    )
    .join(" | ");
  return `gpu ${r.recommended} GB VRAM (${layouts})`;
}

export function describeVariable(v: TemplateEnvVar): string {
  const flags = [
    v.required ? "required" : null,
    v.sensitive ? "sensitive" : null,
  ].filter(Boolean);
  return flags.length ? `${v.key} (${flags.join(", ")})` : v.key;
}

// First line of a description, cut to `max` characters.
export function shortText(text: string | undefined, max = 110): string {
  const first = (text ?? "").split("\n")[0].trim();
  return first.length > max ? `${first.slice(0, max - 1)}…` : first;
}

// Compact block for the list view. Line 0 is the title (the caller may style it).
export function templateSummaryLines(
  t: TemplateInfo,
  compatibleEnvIds: string[],
): string[] {
  const tags = [t.kind ?? "service", t.category, t.unlisted ? "unlisted" : null]
    .filter(Boolean)
    .join(" · ");
  const lines = [`${t.id}${t.name ? ` — ${t.name}` : ""}   [${tags}]`];
  const blurb = shortText(t.outcome || t.description);
  if (blurb) lines.push(`  ${blurb}`);
  lines.push(
    `  image: ${imageRef(t)}   ports: ${(t.exposedPorts ?? []).join(", ") || "none"}`,
  );
  if (t.recommendedResources?.length) {
    lines.push(
      `  recommended: ${t.recommendedResources.map(describeRequirement).join(", ")}`,
    );
  }
  if (t.userConfigurableEnvVars?.length) {
    lines.push(
      `  variables: ${t.userConfigurableEnvVars.map(describeVariable).join(", ")}`,
    );
  }
  lines.push(
    compatibleEnvIds.length
      ? `  compatible environments: ${compatibleEnvIds.join(", ")}`
      : "  compatible environments: none (insufficient free resources or services disabled)",
  );
  return lines;
}

// Full block for getServiceTemplate. `full` prints the whole command / Dockerfile.
export function templateDetailLines(
  t: TemplateInfo,
  envReasons: { envId: string; reason: string | null }[],
  full = false,
): string[] {
  const lines = [`${t.id}${t.name ? ` — ${t.name}` : ""}`];
  lines.push(
    `  kind: ${t.kind ?? "service"}${t.service ? ` (variant of ${t.service})` : ""}` +
      `   category: ${t.category ?? "n/a"}${t.unlisted ? "   unlisted" : ""}`,
  );
  if (t.outcome) lines.push(`  outcome: ${t.outcome}`);
  if (t.description) {
    lines.push("  description:");
    for (const l of t.description.split("\n")) lines.push(`    ${l}`);
  }
  lines.push(`  image: ${imageRef(t)}`);
  lines.push(`  ports: ${(t.exposedPorts ?? []).join(", ") || "none"}`);
  if (t.entrypoint?.length)
    lines.push(`  entrypoint: ${JSON.stringify(t.entrypoint)}`);
  if (t.command?.length) {
    const text = JSON.stringify(t.command);
    lines.push(
      full || text.length <= 200
        ? `  command: ${text}`
        : `  command: ${text.slice(0, 200)}… (${text.length} characters, --full prints all)`,
    );
  }
  if (t.dockerfile) {
    if (full) {
      lines.push("  dockerfile:");
      for (const l of t.dockerfile.split("\n")) lines.push(`    ${l}`);
    } else {
      lines.push(
        `  dockerfile: inline, ${t.dockerfile.split("\n").length} lines (--full prints it)`,
      );
    }
    const extra = Object.keys(t.additionalDockerFiles ?? {});
    if (extra.length) lines.push(`  build files: ${extra.join(", ")}`);
  }
  if (t.includes?.length) {
    const totalGb = t.includes.reduce((sum, i) => sum + (i.sizeGb ?? 0), 0);
    lines.push(
      `  includes${totalGb > 0 ? ` (${Math.round(totalGb * 10) / 10} GB to download)` : ""}:`,
    );
    for (const i of t.includes) {
      lines.push(
        `    - [${i.kind}] ${i.name}${i.sizeGb ? ` (${i.sizeGb} GB)` : ""}`,
      );
    }
  }
  if (t.recommendedResources?.length) {
    lines.push("  recommended resources:");
    for (const r of t.recommendedResources) {
      lines.push(
        `    - ${describeRequirement(r)}${"type" in r && r.gpuCountEnv ? `   GPU count variable: ${r.gpuCountEnv}` : ""}`,
      );
    }
  }
  if (t.userConfigurableEnvVars?.length) {
    lines.push("  variables you can set (--set KEY=VALUE):");
    for (const v of t.userConfigurableEnvVars) {
      lines.push(
        `    - ${describeVariable(v)}${v.validation ? `   must match ${v.validation}` : ""}`,
      );
    }
  }
  if (t.envVarKeys?.length) {
    lines.push(
      `  operator-set variables (keys only): ${t.envVarKeys.join(", ")}`,
    );
  }
  if (t.workflows?.length) {
    lines.push("  workflows:");
    for (const w of t.workflows) {
      lines.push(
        `    - ${w.id} — ${w.name}${w.description ? `: ${shortText(w.description, 90)}` : ""}`,
      );
    }
  }
  lines.push("  environments:");
  if (!envReasons.length) lines.push("    (the node reports no environments)");
  for (const e of envReasons) {
    lines.push(`    - ${e.envId}: ${e.reason === null ? "fits" : e.reason}`);
  }
  return lines;
}

// ---------------------------------------------------------------------------
// Variables (userData)
// ---------------------------------------------------------------------------

// Parses repeated `--set KEY=VALUE` entries. Never echoes an entry: a value typed
// without its key may be a secret.
export function parseSetPairs(pairs: string[] = []): Record<string, string> {
  const out: Record<string, string> = {};
  pairs.forEach((pair, i) => {
    const eq = pair.indexOf("=");
    const key = eq > 0 ? pair.slice(0, eq).trim() : "";
    if (!key) {
      throw new Error(
        `--set entry #${i + 1} is not in KEY=VALUE form (for example --set HF_TOKEN=hf_xxx).`,
      );
    }
    out[key] = pair.slice(eq + 1);
  });
  return out;
}

// Parses a JSON object given on the command line. `label` names the option in errors.
export function parseJsonObjectArg(
  label: string,
  text: string,
): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${label} must be a valid JSON object.`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(
      `${label} must be a JSON object (not an array or primitive).`,
    );
  }
  return parsed as Record<string, unknown>;
}

export function readJsonObjectFile(
  label: string,
  filePath: string,
): Record<string, unknown> {
  let text: string;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch {
    throw new Error(`${label}: cannot read file ${filePath}`);
  }
  return parseJsonObjectArg(`${label} (${filePath})`, text);
}

// Later layers win, key by key. Undefined layers are skipped.
export function mergeUserData(
  ...layers: (Record<string, unknown> | undefined)[]
): Record<string, unknown> {
  return Object.assign({}, ...layers.filter(Boolean));
}

export function missingRequiredEnvVars(
  t: TemplateInfo,
  userData: Record<string, unknown>,
): string[] {
  return (t.userConfigurableEnvVars ?? [])
    .filter((v) => v.required === true)
    .filter((v) => {
      // An inherited property (e.g. a variable literally named "constructor") is not a
      // user-supplied value, so treat it as missing.
      if (!Object.prototype.hasOwnProperty.call(userData, v.key)) return true;
      const value = userData[v.key];
      return value === undefined || value === null || value === "";
    })
    .map((v) => v.key);
}

// The keys whose value still equals the saveTemplate placeholder. startService refuses to
// start while any remain. Pure so it is unit-testable without a node.
export function findUnfilledPlaceholders(
  userData: Record<string, unknown> | undefined,
): string[] {
  return Object.entries(userData ?? {})
    .filter(([, v]) => v === USER_DATA_PLACEHOLDER)
    .map(([k]) => k);
}

// Throws when a supplied string value fails the template's regex. The value is never printed.
export function validateUserData(
  t: TemplateInfo,
  userData: Record<string, unknown>,
): void {
  for (const v of t.userConfigurableEnvVars ?? []) {
    const value = userData[v.key];
    if (!v.validation || typeof value !== "string") continue;
    if (value === USER_DATA_PLACEHOLDER) continue;
    let re: RegExp;
    try {
      re = new RegExp(v.validation);
    } catch {
      continue; // an invalid pattern is the template author's mistake, not the user's
    }
    if (!re.test(value)) {
      throw new Error(
        `The value for "${v.key}" does not match the template's pattern ${v.validation}`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Resources, payment and environment selection
// ---------------------------------------------------------------------------

export function gpuRequirementOf(t: TemplateInfo): GpuRequirement | undefined {
  return (t.recommendedResources ?? []).find(
    (r): r is GpuRequirement => "type" in r && r.type === "gpu",
  );
}

export function tokensFor(env: ComputeEnvironment, chainId: number): string[] {
  return (env.fees?.[String(chainId)] ?? []).map((f) => f.feeToken);
}

// Price per unit per minute by resource id, or null when the env has no schedule.
export function feeMapFor(
  env: ComputeEnvironment,
  chainId: number,
  token: string,
): Record<string, number> | null {
  const schedule = (env.fees?.[String(chainId)] ?? []).find(
    (f) => f.feeToken.toLowerCase() === token.toLowerCase(),
  );
  if (!schedule) return null;
  const out: Record<string, number> = {};
  for (const p of schedule.prices ?? []) out[p.id] = Number(p.price);
  return out;
}

export function defaultServiceDuration(env: ComputeEnvironment): number {
  const min = env.minServiceDuration ?? 0;
  const max = env.maxServiceDuration ?? Number.POSITIVE_INFINITY;
  return Math.min(Math.max(DEFAULT_SERVICE_DURATION, min), max);
}

// The GPU width the user forces through the template's gpuCountEnv variable, if any.
export function forcedGpuCountFrom(
  t: TemplateInfo,
  userData: Record<string, unknown>,
): number | undefined {
  const key = gpuRequirementOf(t)?.gpuCountEnv;
  if (!key) return undefined;
  const raw = userData[key];
  if (raw === undefined || raw === null || raw === "") return undefined;
  // Only a number or numeric string is a GPU count. Reject booleans/arrays/objects before
  // Number() silently coerces them (Number(true) === 1, Number([2]) === 2).
  if (typeof raw !== "number" && typeof raw !== "string") {
    throw new Error(
      `"${key}" sets the GPU count and must be a whole number >= 1.`,
    );
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(
      `"${key}" sets the GPU count and must be a whole number >= 1.`,
    );
  }
  return n;
}

// Whether the consumer may use an environment. The node enforces `env.access` at
// SERVICE_START: open when both lists are empty, else the address must be in `addresses`
// or hold a token of one of the access-list contracts.
export type EnvAccess = "allowed" | "denied" | "unknown";

export interface EnvAccessNeeds {
  open: boolean; // no restriction configured
  addressListed: boolean; // consumer is in env.access.addresses
  lists: { chainId: number; address: string }[]; // contracts to check on-chain
}

// Pure part of the access check. `accessLists` is `[{ "<chainId>": ["0x...", ...] }, ...]`.
export function envAccessNeeds(
  env: ComputeEnvironment,
  consumerAddress: string,
): EnvAccessNeeds {
  const addresses = (env.access?.addresses ?? []).map((a) =>
    String(a).toLowerCase(),
  );
  const lists: { chainId: number; address: string }[] = [];
  const raw: unknown = env.access?.accessLists;
  for (const entry of Array.isArray(raw) ? raw : []) {
    if (!entry || typeof entry !== "object") continue;
    for (const [chain, contracts] of Object.entries(entry)) {
      for (const address of Array.isArray(contracts) ? contracts : []) {
        if (typeof address === "string") {
          lists.push({ chainId: Number(chain), address });
        }
      }
    }
  }
  return {
    open: addresses.length === 0 && lists.length === 0,
    addressListed: addresses.includes(consumerAddress.toLowerCase()),
    lists,
  };
}

export type ResourcePlan =
  | {
      ok: true;
      resources: ComputeResourceRequest[];
      gpuCount: number | null;
      shortfalls: { id: string; recommended: number; allocated: number }[];
    }
  | { ok: false; reason: string };

// cpu/ram/disk from the template's recommendation (unit-aware, via ocean.js) plus the
// cheapest GPU layout that fits. `fees` only orders GPU candidates by price.
export function planTemplateResources(
  t: TemplateInfo,
  env: ComputeEnvironment,
  fees: Record<string, number> = {},
  forcedGpuCount?: number,
): ResourcePlan {
  const envResources = env.resources ?? [];
  const sizing = sizeSharedResources(envResources, t.recommendedResources);
  if (sizing === null) {
    return {
      ok: false,
      reason:
        templateMismatchReason(env, t) ??
        "insufficient cpu/ram/disk for the template's recommended resources",
    };
  }
  const candidates = planGpuLayouts({
    gpuResources: envResources.filter((r) => r.type === "gpu"),
    requirement: gpuRequirementOf(t),
    fees,
    forcedGpuCount,
  });
  if (candidates.length === 0) {
    return {
      ok: false,
      reason:
        forcedGpuCount !== undefined
          ? `gpu: no free GPU layout with exactly ${forcedGpuCount} GPU(s) fits the template`
          : "gpu: no free GPU layout on this environment fits the template",
    };
  }
  const best = candidates[0];
  // A template without cpu/ram/disk recommendations still needs a minimal request.
  const shared = sizing.requests.length
    ? sizing.requests
    : resolveServiceResources(undefined, env);
  return {
    ok: true,
    resources: [...shared, ...best.gpuRequests],
    gpuCount: best.layout ? best.layout.gpuCount : null,
    shortfalls: sizing.shortfalls,
  };
}

export interface TemplateStartInput {
  templateId: string;
  templates: TemplateInfo[];
  envs: ComputeEnvironment[];
  chainId: number; // payment/escrow chain
  envId?: string; // explicit environment; omitted = pick automatically
  // When true, envId came from the ambient setNodeEnv default, not an explicit --env. A default
  // that is missing or unusable on this node falls back to automatic selection (D5) instead of
  // failing, since the user did not ask for that specific environment.
  envIsDefault?: boolean;
  paymentToken?: string;
  duration?: number; // seconds
  resources?: ComputeResourceRequest[]; // explicit; omitted = plan from the template
  userData?: Record<string, unknown>;
  // Access verdict per environment id (see envAccessNeeds). A missing id counts as "allowed".
  envAccess?: Record<string, EnvAccess>;
  // saveTemplate: do not fail on missing required variables, report them instead.
  allowMissingRequired?: boolean;
}

export interface ResolvedTemplateStart {
  template: TemplateInfo;
  env: ComputeEnvironment;
  chainId: number;
  paymentToken: string;
  duration: number;
  resources: ComputeResourceRequest[];
  userData: Record<string, unknown>;
  gpuCount: number | null;
  cost: number; // estimated, human token units
  missingRequired: string[];
  notes: string[];
}

type EnvEvaluation =
  | {
      ok: true;
      env: ComputeEnvironment;
      paymentToken: string;
      duration: number;
      resources: ComputeResourceRequest[];
      gpuCount: number | null;
      shortfalls: { id: string; recommended: number; allocated: number }[];
      cost: number;
      access: EnvAccess;
    }
  | { ok: false; env: ComputeEnvironment; reason: string };

function evaluateEnv(
  input: TemplateStartInput,
  template: TemplateInfo,
  env: ComputeEnvironment,
  forcedGpuCount?: number,
): EnvEvaluation {
  const fail = (reason: string): EnvEvaluation => ({ ok: false, env, reason });
  if (env.features?.services === false) return fail("services are disabled");
  const access = input.envAccess?.[env.id] ?? "allowed";
  if (access === "denied") {
    return fail("your address is not on this environment's access list");
  }

  const tokens = tokensFor(env, input.chainId);
  if (!tokens.length) return fail(`no pricing on chain ${input.chainId}`);
  let paymentToken = input.paymentToken;
  if (paymentToken) {
    const wanted = paymentToken.toLowerCase();
    // The node compares the token with ===, so keep the environment's own spelling.
    const accepted = tokens.find((t) => t.toLowerCase() === wanted);
    if (!accepted) {
      return fail(
        `does not accept token ${paymentToken} on chain ${input.chainId} (accepts: ${tokens.join(", ")})`,
      );
    }
    paymentToken = accepted;
  } else if (tokens.length === 1) {
    paymentToken = tokens[0];
  } else {
    return fail(
      `accepts several payment tokens on chain ${input.chainId} (${tokens.join(", ")}); choose one with --token`,
    );
  }

  const duration = input.duration ?? defaultServiceDuration(env);
  if (
    env.minServiceDuration !== undefined &&
    duration < env.minServiceDuration
  ) {
    return fail(
      `duration ${duration}s is below the environment minimum of ${env.minServiceDuration}s`,
    );
  }
  if (
    env.maxServiceDuration !== undefined &&
    duration > env.maxServiceDuration
  ) {
    return fail(
      `duration ${duration}s is above the environment maximum of ${env.maxServiceDuration}s`,
    );
  }

  let resources: ComputeResourceRequest[];
  let gpuCount: number | null = null;
  let shortfalls: { id: string; recommended: number; allocated: number }[] = [];
  if (input.resources) {
    resources = input.resources;
    // An explicit resource request and the template's GPU-count variable can disagree. Catch it
    // here rather than booking one GPU width while telling the container another.
    const gpuCountEnv = gpuRequirementOf(template)?.gpuCountEnv;
    if (gpuCountEnv && forcedGpuCount !== undefined) {
      const gpuIds = new Set(
        (env.resources ?? []).filter((r) => r.type === "gpu").map((r) => r.id),
      );
      const requestedGpu = input.resources
        .filter((r) => gpuIds.has(r.id))
        .reduce((sum, r) => sum + r.amount, 0);
      if (requestedGpu !== forcedGpuCount) {
        return fail(
          `explicit --resources book ${requestedGpu} GPU(s) but ${gpuCountEnv} is set to ${forcedGpuCount}; make them match or drop one`,
        );
      }
    }
  } else {
    const plan = planTemplateResources(
      template,
      env,
      feeMapFor(env, input.chainId, paymentToken) ?? {},
      forcedGpuCount,
    );
    if (plan.ok === false) return fail(plan.reason);
    resources = plan.resources;
    gpuCount = plan.gpuCount;
    shortfalls = plan.shortfalls;
  }

  const cost = estimateServiceCost(
    env,
    input.chainId,
    paymentToken,
    resources,
    duration,
  );
  if (cost === null) return fail(`no pricing on chain ${input.chainId}`);
  return {
    ok: true,
    env,
    paymentToken,
    duration,
    resources,
    gpuCount,
    shortfalls,
    cost,
    access,
  };
}

// Pure: turns "template id + whatever the user gave" into a complete start request.
// Throws a plain Error with an actionable message when something cannot be resolved.
export function resolveTemplateStart(
  input: TemplateStartInput,
): ResolvedTemplateStart {
  const template = input.templates.find((t) => t.id === input.templateId);
  if (!template) {
    const ids = input.templates.map((t) => t.id).join(", ") || "none";
    throw new Error(
      `Template "${input.templateId}" not found on the node. Available templates: ${ids}.`,
    );
  }

  const userData = { ...(input.userData ?? {}) };
  const forcedGpuCount = forcedGpuCountFrom(template, userData);
  const notes: string[] = [];

  // Automatic selection: the cheapest environment this wallet may use (verified before
  // unknown), ties by id. Throws when nothing fits. Pushes the "cheapest of N" note.
  const autoSelect = (): Extract<EnvEvaluation, { ok: true }> => {
    const results = input.envs.map((env) =>
      evaluateEnv(input, template, env, forcedGpuCount),
    );
    const usable = results
      .filter((r): r is Extract<EnvEvaluation, { ok: true }> => r.ok)
      // Environments whose access could be verified come first, then the cheapest.
      .sort(
        (a, b) =>
          Number(a.access === "unknown") - Number(b.access === "unknown") ||
          a.cost - b.cost ||
          a.env.id.localeCompare(b.env.id),
      );
    if (!usable.length) {
      const reasons = results.length
        ? results
            .map((r) => `  - ${r.env.id}: ${r.ok === false ? r.reason : ""}`)
            .join("\n")
        : "  (the node reports no compute environments)";
      throw new Error(
        `No compute environment on this node can run template "${template.id}" on chain ${input.chainId}:\n${reasons}`,
      );
    }
    if (usable.length > 1) {
      notes.push(
        `Picked the cheapest of ${usable.length} compatible environments. Others: ${usable
          .slice(1)
          .map((r) => r.env.id)
          .join(", ")} (choose one with --env).`,
      );
    }
    return usable[0];
  };

  let chosen: Extract<EnvEvaluation, { ok: true }>;
  if (input.envId) {
    const env = input.envs.find((e) => e.id === input.envId);
    let result: EnvEvaluation | undefined;
    let failure: string | null = null;
    if (!env) {
      failure = `No compute environment matches id: ${input.envId}`;
    } else {
      result = evaluateEnv(input, template, env, forcedGpuCount);
      if (result.ok === false) {
        failure = `Environment ${env.id} cannot run template "${template.id}": ${result.reason}`;
      }
    }
    if (failure !== null) {
      // A remembered (setNodeEnv) env that no longer fits must not break a command the user
      // ran with no --env: fall back to automatic selection (D5). An explicit --env still fails.
      if (input.envIsDefault) {
        notes.push(
          `The remembered environment "${input.envId}" can't be used, choosing automatically instead (${failure}).`,
        );
        chosen = autoSelect();
      } else {
        throw new Error(failure);
      }
    } else {
      chosen = result as Extract<EnvEvaluation, { ok: true }>;
    }
  } else {
    chosen = autoSelect();
  }

  if (chosen.access === "unknown") {
    notes.push(
      `Could not verify your access to ${chosen.env.id}: its access list could not be read (no RPC configured for its chain, or the read failed). If you are not allowed, the node rejects the start — depending on the node this can happen after the escrow deposit and authorization for this service have already been submitted, so confirming may move funds into escrow (reclaimable with withdrawFromEscrow) even though the service never starts.`,
    );
  }

  // Keep the runtime GPU width equal to the booked GPU count.
  const gpuCountEnv = gpuRequirementOf(template)?.gpuCountEnv;
  if (gpuCountEnv && chosen.gpuCount !== null && forcedGpuCount === undefined) {
    userData[gpuCountEnv] = String(chosen.gpuCount);
    notes.push(
      `Set ${gpuCountEnv}=${chosen.gpuCount} to match the booked GPU count.`,
    );
  }
  for (const s of chosen.shortfalls) {
    notes.push(
      `${s.id}: the environment can give ${s.allocated}, below the recommended ${s.recommended}.`,
    );
  }

  validateUserData(template, userData);
  const missingRequired = missingRequiredEnvVars(template, userData);
  if (missingRequired.length && !input.allowMissingRequired) {
    throw new Error(
      `Template "${template.id}" requires: ${missingRequired.join(", ")}. ` +
        `Pass each with --set KEY=VALUE (repeatable), or all with --user-data '{"KEY":"value"}'.`,
    );
  }

  return {
    template,
    env: chosen.env,
    chainId: input.chainId,
    paymentToken: chosen.paymentToken,
    duration: chosen.duration,
    resources: chosen.resources,
    userData,
    gpuCount: chosen.gpuCount,
    cost: chosen.cost,
    missingRequired,
    notes,
  };
}

// Human-readable plan. Variable KEYS only, never values.
export function templatePlanLines(r: ResolvedTemplateStart): string[] {
  const keys = Object.keys(r.userData);
  return [
    `Template:     ${r.template.id}${r.template.name ? ` — ${r.template.name}` : ""}`,
    `Image:        ${imageRef(r.template)}`,
    `Environment:  ${r.env.id}`,
    `Payment:      chain ${r.chainId}, token ${r.paymentToken}`,
    `Duration:     ${r.duration}s`,
    `Resources:    ${r.resources.map((x) => `${x.id}=${x.amount}`).join(", ") || "none"}`,
    `Variables:    ${keys.length ? keys.join(", ") : "none"}`,
    `Estimated cost: ${r.cost} (token units)`,
    ...r.notes.map((n) => `Note: ${n}`),
  ];
}

// Structured, secret-safe counterpart of templatePlanLines for the JSON envelope.
// Mirrors the human plan but exposes user variables as KEYS ONLY — never their
// values, which may be secrets. `out.result` emits this object verbatim, so it is
// the one place the mask must hold for startTemplate / saveTemplate.
export interface TemplatePlanData {
  templateId: string;
  templateName?: string;
  image: string;
  environment: string;
  chainId: number;
  paymentToken: string;
  duration: number;
  resources: ComputeResourceRequest[];
  // Keys of the resolved userData only. Values are deliberately omitted.
  variableKeys: string[];
  estimatedCost: number;
  missingRequired: string[];
  notes: string[];
}

export function templatePlanData(r: ResolvedTemplateStart): TemplatePlanData {
  return {
    templateId: r.template.id,
    templateName: r.template.name,
    image: imageRef(r.template),
    environment: r.env.id,
    chainId: r.chainId,
    paymentToken: r.paymentToken,
    duration: r.duration,
    resources: r.resources,
    variableKeys: Object.keys(r.userData),
    estimatedCost: r.cost,
    missingRequired: r.missingRequired,
    notes: r.notes,
  };
}

// ---------------------------------------------------------------------------
// saveTemplate: a `startService --from-json` file
// ---------------------------------------------------------------------------

export interface BuildServiceSpecOptions {
  // true: write `"template": "<id>"` and let startService resolve it at start time.
  // false: copy image/ports/command so the file works without the template.
  reference?: boolean;
  outputBucketId?: string;
  // Path written under "dockerfile" (relative to the JSON file) when the template builds
  // from an inline Dockerfile. Required in that case.
  dockerfileRelPath?: string;
}

export function buildServiceSpec(
  r: ResolvedTemplateStart,
  o: BuildServiceSpecOptions = {},
): { spec: Record<string, unknown>; dockerfileContent?: string } {
  const t = r.template;
  const spec: Record<string, unknown> = {
    env: r.env.id,
    duration: r.duration,
    paymentToken: r.paymentToken,
    chainId: r.chainId,
  };
  let dockerfileContent: string | undefined;

  if (o.reference) {
    spec.template = t.id;
  } else {
    spec.image = t.image;
    if (t.tag) {
      spec.tag = t.tag;
    } else if (t.checksum) {
      spec.checksum = t.checksum;
    } else if (t.dockerfile) {
      if (!o.dockerfileRelPath) {
        throw new Error(
          "buildServiceSpec: dockerfileRelPath is required for a Dockerfile template",
        );
      }
      spec.dockerfile = o.dockerfileRelPath;
      dockerfileContent = t.dockerfile;
      if (t.additionalDockerFiles) {
        spec.additionalDockerFiles = t.additionalDockerFiles;
      }
    }
    if (t.exposedPorts?.length) spec.ports = t.exposedPorts;
    if (t.command?.length) spec.cmd = t.command;
    if (t.entrypoint?.length) spec.entrypoint = t.entrypoint;
  }

  spec.resources = r.resources;
  const userData: Record<string, unknown> = { ...r.userData };
  for (const key of r.missingRequired) userData[key] = USER_DATA_PLACEHOLDER;
  if (Object.keys(userData).length) spec.userData = userData;
  if (o.outputBucketId) spec.outputBucketId = o.outputBucketId;
  return { spec, dockerfileContent };
}
