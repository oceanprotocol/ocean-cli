import fs from "fs";
import os from "os";
import path from "path";
import { ethers } from "ethers";
import {
  ServicePortRequest,
  BucketMount,
  BucketMountMode,
} from "@oceanprotocol/lib";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface SpecError {
  path: string;
  message: string;
}

export interface ResourceRequest {
  id: string;
  amount: number;
}

export type ComputeInputEntry = string | Record<string, unknown>;

/** Owner-supplied service labels: a flat bag of scalars (node rule, 1 KB cap). */
export type ServiceMetadata = Record<string, string | number | boolean>;

/** Validated startCompute / startFreeCompute file. */
export interface ComputeSpec {
  datasets: ComputeInputEntry[];
  algorithm: ComputeInputEntry;
  env?: string;
  maxJobDuration?: number; // always set for a paid spec
  paymentToken?: string; // always set for a paid spec
  resources?: ResourceRequest[]; // always set for a paid spec
  chainId?: number;
  output?: Record<string, unknown>;
  serviceIds?: (string | null)[];
  algoServiceId?: string;
  /** Tri-state: undefined = node defaults, [] = none, list = checksummed addresses. */
  subsidyProviders?: string[];
  /** User-mounted persistent-storage buckets (ocean-node #1679). */
  buckets?: BucketMount[];
  accept?: boolean;
}

/** Validated startService file. Paths are already absolute. */
export interface ServiceSpec {
  env: string;
  duration: number;
  paymentToken: string;
  template?: string;
  image?: string;
  tag?: string;
  checksum?: string;
  dockerfile?: string;
  additionalDockerFiles?: string | Record<string, string>;
  cmd?: string[];
  entrypoint?: string[];
  ports?: ServicePortRequest[];
  resources?: ResourceRequest[];
  userData?: Record<string, unknown>;
  userDataFile?: string;
  metadata?: ServiceMetadata;
  chainId?: number;
  subsidyProviders?: string[];
  outputBucketId?: string;
  /** User-mounted persistent-storage buckets (ocean-node #1679). */
  buckets?: BucketMount[];
  accept?: boolean;
  wait?: boolean;
  waitReady?: boolean;
  timeout?: number;
}

/** The string values the startCompute / startFreeCompute actions work with. */
export interface ComputeFileInputs {
  dsDids: string;
  aDid: string;
  envId?: string;
  jobDuration?: string;
  token?: string;
  res?: string;
  outputLocation?: string;
  svcIds: string;
  algoSvcId: string;
  chainId?: number;
  subsidyProviders?: string[];
  buckets?: BucketMount[];
  accept?: boolean;
}

/** Same field names as the opts object of Commands.startService, plus chainId. */
export interface ServiceFileInputs {
  envId: string;
  duration: number;
  paymentToken: string;
  templateId?: string;
  image?: string;
  tag?: string;
  checksum?: string;
  dockerfilePath?: string;
  additionalDockerFilesPath?: string;
  additionalDockerFiles?: Record<string, string>;
  cmd?: string[];
  entrypoint?: string[];
  ports?: ServicePortRequest[];
  resources?: string;
  userDataInline?: string;
  userDataFilePath?: string;
  metadata?: ServiceMetadata;
  accept?: boolean;
  wait?: boolean;
  waitReady?: boolean;
  timeout?: number;
  subsidyProviders?: string[];
  outputBucketId?: string;
  buckets?: BucketMount[];
  chainId?: number;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function typeName(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Expand a leading "~" (the REPL does no shell expansion). */
export function expandHome(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

// Same limit and shape rule the node applies (isJobMetadataSizeValid): a plain object whose
// values are all string/number/boolean, JSON-serialized to at most 1024 characters.
export const MAX_SERVICE_METADATA_SIZE = 1024;

/** Why `v` is not valid service metadata, or undefined when it is. */
export function serviceMetadataError(v: unknown): string | undefined {
  if (!isPlainObject(v)) {
    return `must be a JSON object of string/number/boolean values (got ${typeName(v)})`;
  }
  for (const [key, value] of Object.entries(v)) {
    if (
      typeof value !== "string" &&
      typeof value !== "boolean" &&
      !(typeof value === "number" && Number.isFinite(value))
    ) {
      return `value of "${key}" must be a string, number or boolean (got ${typeName(value)})`;
    }
  }
  const size = JSON.stringify(v).length;
  if (size > MAX_SERVICE_METADATA_SIZE) {
    return `must be at most ${MAX_SERVICE_METADATA_SIZE} characters as JSON (got ${size})`;
  }
  return undefined;
}

/**
 * The labels a start from a catalogue template carries automatically, so the dashboard names the
 * exact template instead of guessing from the image (bundles and curated models share their parent
 * service's image). Same vocabulary and rule as the dashboard's own launches (nodes-dashboard
 * service-metadata.ts + isBundle): a bundle or curated model with a parent `service` is "template",
 * any other catalogue entry is "service"; `appId` is the template id.
 */
export function templateServiceMetadata(template: {
  id: string;
  kind?: unknown;
  service?: unknown;
}): ServiceMetadata {
  const bundled =
    (template.kind === "bundle" || template.kind === "curated") &&
    typeof template.service === "string" &&
    template.service.length > 0;
  return { appType: bundled ? "template" : "service", appId: template.id };
}

/** The metadata a start sends: a template's own labels, then --metadata keys on top. */
export function serviceStartMetadata(
  template: { id: string; kind?: unknown; service?: unknown } | undefined,
  user: ServiceMetadata | undefined,
): ServiceMetadata | undefined {
  return template ? { ...templateServiceMetadata(template), ...user } : user;
}

/** Parse a --metadata option value. Throws a plain Error naming the flag. */
export function parseServiceMetadata(
  name: string,
  value: string,
): ServiceMetadata {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error(
      `${name} must be a JSON object, e.g. '{"appType":"template","appId":"my-template"}'`,
    );
  }
  const problem = serviceMetadataError(parsed);
  if (problem) throw new Error(`${name} ${problem}`);
  return parsed as ServiceMetadata;
}

function editDistance(a: string, b: string): number {
  const dp: number[][] = [];
  for (let i = 0; i <= a.length; i++) {
    dp.push(new Array(b.length + 1).fill(0));
    dp[i][0] = i;
  }
  for (let j = 0; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
  }
  return dp[a.length][b.length];
}

// Names people reach for because they are the CLI flag / positional names.
const KEY_ALIASES: Record<string, string> = {
  algo: "algorithm",
  algoDid: "algorithm",
  datasetDids: "datasets",
  dataset: "datasets",
  token: "paymentToken",
  services: "serviceIds",
  algoService: "algoServiceId",
  "algo-service": "algoServiceId",
  computeEnvId: "env",
  envId: "env",
  environment: "env",
  templateId: "template",
  "user-data": "userData",
  "user-data-file": "userDataFile",
  "additional-docker-files": "additionalDockerFiles",
  "subsidy-providers": "subsidyProviders",
  bucket: "outputBucketId",
  "output-bucket": "outputBucketId",
  bucketId: "outputBucketId",
};

function unknownKeyMessage(key: string, allowed: string[]): string {
  const alias = KEY_ALIASES[key];
  if (alias && allowed.includes(alias)) {
    return `unknown key (did you mean "${alias}"?)`;
  }
  let best: string | undefined;
  let bestDistance = 3; // suggest only at distance <= 2
  for (const candidate of allowed) {
    const d = editDistance(key.toLowerCase(), candidate.toLowerCase());
    if (d < bestDistance) {
      bestDistance = d;
      best = candidate;
    }
  }
  return best ? `unknown key (did you mean "${best}"?)` : "unknown key";
}

/** Typed readers over the raw object that collect errors instead of throwing. */
class Fields {
  readonly errors: SpecError[] = [];
  constructor(private readonly raw: Record<string, unknown>) {}

  err(p: string, message: string): void {
    this.errors.push({ path: p, message });
  }

  /** null is treated like an absent key (decision D7). */
  get(key: string): unknown {
    const v = this.raw[key];
    return v === null ? undefined : v;
  }

  string(key: string, required = false): string | undefined {
    const v = this.get(key);
    if (v === undefined) {
      if (required) this.err(key, "required");
      return undefined;
    }
    if (typeof v !== "string" || v.trim() === "") {
      this.err(key, `must be a non-empty string (got ${typeName(v)})`);
      return undefined;
    }
    return v.trim();
  }

  integer(key: string, required = false, min = 1): number | undefined {
    const v = this.get(key);
    if (v === undefined) {
      if (required) this.err(key, "required");
      return undefined;
    }
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min) {
      const got = typeof v === "number" ? String(v) : typeName(v);
      this.err(key, `must be an integer >= ${min} (got ${got})`);
      return undefined;
    }
    return v;
  }

  boolean(key: string): boolean | undefined {
    const v = this.get(key);
    if (v === undefined) return undefined;
    if (typeof v !== "boolean") {
      this.err(key, `must be true or false (got ${typeName(v)})`);
      return undefined;
    }
    return v;
  }

  address(key: string, required = false): string | undefined {
    const v = this.string(key, required);
    if (v === undefined) return undefined;
    if (!ethers.isAddress(v)) {
      this.err(key, "must be a valid EVM address (0x + 40 hex characters)");
      return undefined;
    }
    return v;
  }

  object(key: string): Record<string, unknown> | undefined {
    const v = this.get(key);
    if (v === undefined) return undefined;
    if (!isPlainObject(v)) {
      this.err(key, `must be a JSON object (got ${typeName(v)})`);
      return undefined;
    }
    return v;
  }

  stringArray(key: string): string[] | undefined {
    const v = this.get(key);
    if (v === undefined) return undefined;
    if (!Array.isArray(v)) {
      this.err(key, `must be an array of strings (got ${typeName(v)})`);
      return undefined;
    }
    let ok = true;
    v.forEach((item, i) => {
      if (typeof item !== "string") {
        this.err(`${key}[${i}]`, `must be a string (got ${typeName(item)})`);
        ok = false;
      }
    });
    return ok ? (v as string[]) : undefined;
  }

  resources(key: string, required = false): ResourceRequest[] | undefined {
    const v = this.get(key);
    if (v === undefined) {
      if (required)
        this.err(key, "required (use [] for the environment minimums)");
      return undefined;
    }
    if (!Array.isArray(v)) {
      this.err(key, `must be an array of {id, amount} (got ${typeName(v)})`);
      return undefined;
    }
    let ok = true;
    const seen = new Set<string>();
    v.forEach((item, i) => {
      if (!isPlainObject(item)) {
        this.err(
          `${key}[${i}]`,
          `must be an object {id, amount} (got ${typeName(item)})`,
        );
        ok = false;
        return;
      }
      if (typeof item.id !== "string" || item.id.trim() === "") {
        this.err(
          `${key}[${i}].id`,
          `must be a non-empty string (got ${typeName(item.id)})`,
        );
        ok = false;
      } else if (seen.has(item.id)) {
        this.err(`${key}[${i}].id`, "duplicate resource id");
        ok = false;
      } else {
        seen.add(item.id);
      }
      if (
        typeof item.amount !== "number" ||
        !Number.isFinite(item.amount) ||
        item.amount < 0
      ) {
        const got =
          typeof item.amount === "number"
            ? String(item.amount)
            : typeName(item.amount);
        this.err(`${key}[${i}].amount`, `must be a number >= 0 (got ${got})`);
        ok = false;
      }
    });
    return ok ? (v as ResourceRequest[]) : undefined;
  }

  /** undefined = absent, [] = "none", list = checksummed addresses. */
  subsidyProviders(key: string): string[] | undefined {
    const v = this.get(key);
    if (v === undefined) return undefined;
    if (typeof v === "string") {
      if (v.trim().toLowerCase() === "none") return [];
      this.err(key, 'must be an array of addresses or the string "none"');
      return undefined;
    }
    if (!Array.isArray(v)) {
      this.err(
        key,
        `must be an array of addresses or "none" (got ${typeName(v)})`,
      );
      return undefined;
    }
    const out: string[] = [];
    let ok = true;
    v.forEach((item, i) => {
      if (typeof item !== "string" || !ethers.isAddress(item)) {
        this.err(`${key}[${i}]`, "must be a valid EVM address");
        ok = false;
      } else {
        out.push(ethers.getAddress(item));
      }
    });
    return ok ? out : undefined;
  }

  metadata(key: string): ServiceMetadata | undefined {
    const v = this.get(key);
    if (v === undefined) return undefined;
    const problem = serviceMetadataError(v);
    if (problem) {
      this.err(key, problem);
      return undefined;
    }
    return v as ServiceMetadata;
  }

  /** A path key: resolves against baseDir and checks the file exists. */
  file(key: string, baseDir: string): string | undefined {
    const v = this.string(key);
    if (v === undefined) return undefined;
    const abs = path.resolve(baseDir, expandHome(v));
    try {
      if (!fs.statSync(abs).isFile()) {
        this.err(key, `not a file: ${abs}`);
        return undefined;
      }
    } catch {
      this.err(key, `file not found: ${abs}`);
      return undefined;
    }
    return abs;
  }
}

// ---------------------------------------------------------------------------
// Reading the file
// ---------------------------------------------------------------------------

export function readJsonSpecFile(filePath: string): {
  raw: Record<string, unknown>;
  absPath: string;
  baseDir: string;
} {
  if (typeof filePath !== "string" || filePath.trim() === "") {
    throw new Error("--from-json requires a file path.");
  }
  const absPath = path.resolve(expandHome(filePath.trim()));
  let text = "";
  let readErr: NodeJS.ErrnoException | undefined;
  try {
    text = fs.readFileSync(absPath, "utf8");
  } catch (e) {
    readErr = e as NodeJS.ErrnoException;
  }
  if (readErr) {
    const code = readErr.code;
    if (code === "ENOENT") throw new Error(`Job file not found: ${absPath}`);
    if (code === "EISDIR") {
      throw new Error(`Job file path is a directory: ${absPath}`);
    }
    throw new Error(
      `Cannot read job file ${absPath} (${code ?? "unknown error"})`,
    );
  }
  let raw: unknown;
  let parseErr: Error | undefined;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    parseErr = e as Error;
  }
  if (parseErr) {
    // Do NOT echo V8's message (or attach it as a cause): it quotes the surrounding file
    // content, which may be a secret.
    const msg = parseErr.message ?? "";
    const lineCol = msg.match(/line (\d+) column (\d+)/);
    const pos = msg.match(/position (\d+)/);
    const where = lineCol
      ? ` at line ${lineCol[1]}, column ${lineCol[2]}`
      : pos
        ? ` at character ${pos[1]}`
        : "";
    throw new Error(`Job file ${absPath} is not valid JSON${where}.`);
  }
  if (!isPlainObject(raw)) {
    throw new Error(
      `Job file ${absPath} must contain a JSON object at the top level (got ${typeName(raw)}).`,
    );
  }
  return { raw, absPath, baseDir: path.dirname(absPath) };
}

export function formatSpecErrors(absPath: string, errors: SpecError[]): string {
  const n = errors.length;
  const lines = errors.map((e) => `  - ${e.path}: ${e.message}`);
  return `Invalid job file ${absPath} (${n} problem${n === 1 ? "" : "s"}):\n${lines.join("\n")}`;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

const COMPUTE_COMMON_KEYS = [
  "datasets",
  "algorithm",
  "env",
  "output",
  "serviceIds",
  "algoServiceId",
  "chainId",
  "buckets",
];
const COMPUTE_PAID_KEYS = [
  "maxJobDuration",
  "paymentToken",
  "resources",
  "subsidyProviders",
  "accept",
];
const SERVICE_KEYS = [
  "env",
  "duration",
  "paymentToken",
  "template",
  "image",
  "tag",
  "checksum",
  "dockerfile",
  "additionalDockerFiles",
  "cmd",
  "entrypoint",
  "ports",
  "resources",
  "userData",
  "userDataFile",
  "metadata",
  "chainId",
  "subsidyProviders",
  "outputBucketId",
  "buckets",
  "accept",
  "wait",
  "waitReady",
  "timeout",
];

// Normalise a `buckets` value into BucketMount[] (user-mounted persistent-storage buckets,
// ocean-node #1679). Each entry is either a shorthand string using the same grammar as the
// CLI `--bucket` token (`bucketId`, `bucketId:ro` or `bucketId:rw`, default ro) or an object
// `{ bucketId, mode? }`. Collects every problem onto `f` rather than throwing, matching the rest
// of the validator; returns undefined when anything was wrong (so a partial list is never
// surfaced) or when the list is empty (same "no mounts" result as the CLI flag). Kept in step
// with parseBucketMounts in commands.ts.
function normalizeBucketMounts(
  v: unknown,
  f: Fields,
): BucketMount[] | undefined {
  if (!Array.isArray(v)) {
    f.err("buckets", `must be an array of bucket mounts (got ${typeName(v)})`);
    return undefined;
  }
  const isMode = (m: unknown): m is BucketMountMode => m === "ro" || m === "rw";
  const out: BucketMount[] = [];
  let ok = true;
  v.forEach((item, i) => {
    if (typeof item === "string") {
      // Same grammar as the CLI --bucket token: bucketId[:ro|:rw].
      const [bucketId, mode, ...extra] = item.split(":").map((p) => p.trim());
      if (!bucketId || extra.length) {
        f.err(
          `buckets[${i}]`,
          'must be "bucketId", "bucketId:ro" or "bucketId:rw"',
        );
        ok = false;
      } else if (mode === undefined) {
        out.push({ bucketId });
      } else if (isMode(mode)) {
        out.push({ bucketId, mode });
      } else {
        f.err(`buckets[${i}]`, `mode must be "ro" or "rw" (got "${mode}")`);
        ok = false;
      }
    } else if (isPlainObject(item)) {
      let itemOk = true;
      for (const k of Object.keys(item)) {
        if (k !== "bucketId" && k !== "mode") {
          f.err(`buckets[${i}].${k}`, "unknown key");
          ok = false;
          itemOk = false;
        }
      }
      const bucketId = item.bucketId;
      if (typeof bucketId !== "string" || bucketId.trim() === "") {
        f.err(
          `buckets[${i}].bucketId`,
          `must be a non-empty string (got ${typeName(bucketId)})`,
        );
        ok = false;
        itemOk = false;
      }
      const mode = item.mode;
      if (mode !== undefined && !isMode(mode)) {
        const got = typeof mode === "string" ? `"${mode}"` : typeName(mode);
        f.err(`buckets[${i}].mode`, `must be "ro" or "rw" (got ${got})`);
        ok = false;
        itemOk = false;
      }
      if (itemOk) {
        const id = (bucketId as string).trim();
        out.push(
          mode === undefined
            ? { bucketId: id }
            : { bucketId: id, mode: mode as BucketMountMode },
        );
      }
    } else {
      f.err(
        `buckets[${i}]`,
        `must be a bucketId string or an object {bucketId, mode?} (got ${typeName(item)})`,
      );
      ok = false;
    }
  });
  // Empty list behaves like no flag (parseBucketMounts returns undefined for [] too).
  return ok ? (out.length ? out : undefined) : undefined;
}

export function validateComputeSpec(
  raw: Record<string, unknown>,
  opts: { free: boolean },
): { value?: ComputeSpec; errors: SpecError[] } {
  const f = new Fields(raw);
  const allowed = opts.free
    ? COMPUTE_COMMON_KEYS
    : [...COMPUTE_COMMON_KEYS, ...COMPUTE_PAID_KEYS];

  for (const key of Object.keys(raw)) {
    if (key === "$schema" || allowed.includes(key)) continue;
    if (opts.free && COMPUTE_PAID_KEYS.includes(key)) {
      f.err(
        key,
        "not valid for startFreeCompute (a free job has no payment); remove it or use startCompute",
      );
    } else {
      f.err(key, unknownKeyMessage(key, allowed));
    }
  }

  // datasets
  let datasets: ComputeInputEntry[] | undefined;
  const ds = f.get("datasets");
  if (ds === undefined) {
    f.err("datasets", "required (use [] for an algorithm-only job)");
  } else if (!Array.isArray(ds)) {
    f.err("datasets", `must be an array (got ${typeName(ds)})`);
  } else {
    let ok = true;
    ds.forEach((entry, i) => {
      if (typeof entry === "string") {
        if (entry.trim() === "") {
          f.err(`datasets[${i}]`, "must be a non-empty DID string");
          ok = false;
        }
      } else if (isPlainObject(entry)) {
        if (!isPlainObject(entry.fileObject)) {
          f.err(
            `datasets[${i}].fileObject`,
            "required for a raw dataset (must be an object)",
          );
          ok = false;
        }
      } else {
        f.err(
          `datasets[${i}]`,
          `must be a DID string or an object with a fileObject (got ${typeName(entry)})`,
        );
        ok = false;
      }
    });
    if (ok) datasets = ds as ComputeInputEntry[];
  }

  // algorithm
  let algorithm: ComputeInputEntry | undefined;
  const al = f.get("algorithm");
  if (al === undefined) {
    f.err("algorithm", "required");
  } else if (typeof al === "string") {
    if (al.trim() === "") f.err("algorithm", "must be a non-empty DID string");
    else algorithm = al.trim();
  } else if (isPlainObject(al)) {
    const meta = al.meta;
    const hasRawcode = isPlainObject(meta) && typeof meta.rawcode === "string";
    if (!isPlainObject(al.fileObject) && !hasRawcode) {
      f.err(
        "algorithm",
        "a raw algorithm must contain a fileObject object or meta.rawcode",
      );
    } else {
      algorithm = al;
    }
  } else {
    f.err(
      "algorithm",
      `must be a DID string or an object (got ${typeName(al)})`,
    );
  }

  // serviceIds
  let serviceIds: (string | null)[] | undefined;
  const sv = f.get("serviceIds");
  if (sv !== undefined) {
    if (!Array.isArray(sv)) {
      f.err("serviceIds", `must be an array (got ${typeName(sv)})`);
    } else {
      let ok = true;
      sv.forEach((item, i) => {
        if (item === null) return;
        if (typeof item !== "string" || item.trim() === "") {
          f.err(`serviceIds[${i}]`, "must be a non-empty string or null");
          ok = false;
        } else if (item.includes(",")) {
          f.err(
            `serviceIds[${i}]`,
            "must not contain a comma (service ids are joined by comma for positional mapping)",
          );
          ok = false;
        }
      });
      if (Array.isArray(ds) && sv.length !== ds.length) {
        f.err(
          "serviceIds",
          `has ${sv.length} entries but datasets has ${ds.length}; they map 1-1 by position (use null for the default service)`,
        );
        ok = false;
      }
      if (ok) serviceIds = sv as (string | null)[];
    }
  }

  const rawBuckets = f.get("buckets");
  const spec: ComputeSpec = {
    datasets: datasets ?? [],
    algorithm: algorithm ?? "",
    env: f.string("env"),
    output: f.object("output"),
    serviceIds,
    algoServiceId: f.string("algoServiceId"),
    chainId: f.integer("chainId"),
    buckets:
      rawBuckets === undefined
        ? undefined
        : normalizeBucketMounts(rawBuckets, f),
  };
  if (!opts.free) {
    spec.maxJobDuration = f.integer("maxJobDuration", true);
    spec.paymentToken = f.address("paymentToken", true);
    spec.resources = f.resources("resources", true);
    spec.subsidyProviders = f.subsidyProviders("subsidyProviders");
    spec.accept = f.boolean("accept");
  }

  return f.errors.length > 0
    ? { errors: f.errors }
    : { value: spec, errors: [] };
}

// Normalise a `ports` value (a service spec's) into ServicePortRequest[], accepting
// the legacy number form (auto-allocate), the object form {containerPort, hostPort?}
// (pin), or a mix. Collects every problem onto `f` (unknown keys, bad/duplicate
// ports) rather than throwing, matching the rest of the validator; returns undefined
// when anything was wrong so the caller does not surface a partial list. Kept in step
// with parseServicePorts in cli.ts (same range + duplicate-containerPort rules).
function normalizeServicePorts(
  p: unknown,
  f: Fields,
): ServicePortRequest[] | undefined {
  if (!Array.isArray(p)) {
    f.err("ports", `must be an array of ports (got ${typeName(p)})`);
    return undefined;
  }
  const out: ServicePortRequest[] = [];
  const seenContainer = new Set<number>();
  const seenHost = new Set<number>();
  let ok = true;
  const inRange = (n: unknown): n is number =>
    typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= 65535;
  const noteDuplicate = (cp: number, i: number) => {
    if (seenContainer.has(cp)) {
      f.err(`ports[${i}]`, `duplicate containerPort ${cp}`);
      ok = false;
      return;
    }
    seenContainer.add(cp);
  };
  // Two container ports pinned to the same host port can never both bind; the node
  // rejects it, but catch it here so --from-json matches the --ports flag. Only
  // valid, in-range host ports reach this; entries without a hostPort are untouched.
  const noteDuplicateHost = (hp: number, i: number) => {
    if (seenHost.has(hp)) {
      f.err(`ports[${i}].hostPort`, `duplicate hostPort ${hp}`);
      ok = false;
      return;
    }
    seenHost.add(hp);
  };
  p.forEach((item, i) => {
    if (typeof item === "number") {
      if (!inRange(item)) {
        f.err(`ports[${i}]`, "must be an integer 1-65535");
        ok = false;
      } else {
        noteDuplicate(item, i);
        out.push({ containerPort: item });
      }
    } else if (isPlainObject(item)) {
      const cp = item.containerPort;
      const hp = item.hostPort;
      let itemOk = true;
      // Reject typo'd / stray keys — a silently-dropped `hostport` pin is exactly
      // the failure this feature exists to prevent (and the file contract is
      // "unknown keys rejected").
      for (const k of Object.keys(item)) {
        if (k !== "containerPort" && k !== "hostPort") {
          f.err(`ports[${i}].${k}`, "unknown key");
          ok = false;
          itemOk = false;
        }
      }
      if (!inRange(cp)) {
        f.err(`ports[${i}].containerPort`, "must be an integer 1-65535");
        ok = false;
        itemOk = false;
      }
      if (hp !== undefined && !inRange(hp)) {
        f.err(`ports[${i}].hostPort`, "must be an integer 1-65535");
        ok = false;
        itemOk = false;
      }
      if (itemOk) {
        noteDuplicate(cp as number, i);
        if (hp !== undefined) noteDuplicateHost(hp as number, i);
        out.push(
          hp === undefined
            ? { containerPort: cp as number }
            : { containerPort: cp as number, hostPort: hp as number },
        );
      }
    } else {
      f.err(
        `ports[${i}]`,
        "must be a port number or {containerPort, hostPort?}",
      );
      ok = false;
    }
  });
  return ok ? out : undefined;
}

export function validateServiceSpec(
  raw: Record<string, unknown>,
  opts: { baseDir: string; partial?: boolean },
): { value?: ServiceSpec; errors: SpecError[] } {
  const f = new Fields(raw);

  for (const key of Object.keys(raw)) {
    if (key === "$schema" || SERVICE_KEYS.includes(key)) continue;
    f.err(key, unknownKeyMessage(key, SERVICE_KEYS));
  }

  const required = !opts.partial;
  const env = f.string("env", required);
  const duration = f.integer("duration", required);
  const paymentToken = f.address("paymentToken", required);

  const template = f.string("template");
  const image = f.string("image");
  const hasTemplate = f.get("template") !== undefined;
  const hasImage = f.get("image") !== undefined;
  if (hasTemplate && hasImage) {
    f.err("template", 'provide either "template" or "image", not both');
  } else if (!hasTemplate && !hasImage && required) {
    f.err("template", 'one of "template" or "image" is required');
  }

  const tag = f.string("tag");
  const checksum = f.string("checksum");
  const dockerfile = f.file("dockerfile", opts.baseDir);
  const specKeys = ["tag", "checksum", "dockerfile"].filter(
    (k) => f.get(k) !== undefined,
  );
  if (specKeys.length > 1) {
    f.err(
      specKeys[1],
      `provide at most one of "tag", "checksum" or "dockerfile" (found ${specKeys.join(", ")})`,
    );
  }

  let additionalDockerFiles: string | Record<string, string> | undefined;
  const adf = f.get("additionalDockerFiles");
  if (adf !== undefined) {
    if (typeof adf === "string") {
      additionalDockerFiles = f.file("additionalDockerFiles", opts.baseDir);
    } else if (isPlainObject(adf)) {
      let ok = true;
      for (const [name, content] of Object.entries(adf)) {
        if (typeof content !== "string") {
          f.err(
            `additionalDockerFiles.${name}`,
            `must be a string (got ${typeName(content)})`,
          );
          ok = false;
        }
      }
      if (ok) additionalDockerFiles = adf as Record<string, string>;
    } else {
      f.err(
        "additionalDockerFiles",
        `must be a file path or an object {filename: content} (got ${typeName(adf)})`,
      );
    }
  }

  const rawPorts = f.get("ports");
  const ports =
    rawPorts === undefined ? undefined : normalizeServicePorts(rawPorts, f);

  const rawBuckets = f.get("buckets");
  const buckets =
    rawBuckets === undefined ? undefined : normalizeBucketMounts(rawBuckets, f);

  const userData = f.object("userData");
  const userDataFile = f.file("userDataFile", opts.baseDir);
  if (f.get("userData") !== undefined && f.get("userDataFile") !== undefined) {
    f.err(
      "userDataFile",
      'provide either "userData" or "userDataFile", not both',
    );
  }

  const spec: ServiceSpec = {
    env: env ?? "",
    duration: duration ?? 0,
    paymentToken: paymentToken ?? "",
    template,
    image,
    tag,
    checksum,
    dockerfile,
    additionalDockerFiles,
    cmd: f.stringArray("cmd"),
    entrypoint: f.stringArray("entrypoint"),
    ports,
    resources: f.resources("resources"),
    userData,
    userDataFile,
    metadata: f.metadata("metadata"),
    chainId: f.integer("chainId"),
    subsidyProviders: f.subsidyProviders("subsidyProviders"),
    outputBucketId: f.string("outputBucketId"),
    buckets,
    accept: f.boolean("accept"),
    wait: f.boolean("wait"),
    waitReady: f.boolean("waitReady"),
    timeout: f.integer("timeout"),
  };

  return f.errors.length > 0
    ? { errors: f.errors }
    : { value: spec, errors: [] };
}

// ---------------------------------------------------------------------------
// Conversion to what the existing actions / Commands methods expect
// ---------------------------------------------------------------------------

export function computeSpecToInputs(spec: ComputeSpec): ComputeFileInputs {
  return {
    // parseComputeInput() accepts a JSON array of DIDs and/or raw objects.
    dsDids: JSON.stringify(spec.datasets),
    aDid:
      typeof spec.algorithm === "string"
        ? spec.algorithm
        : JSON.stringify(spec.algorithm),
    envId: spec.env,
    jobDuration:
      spec.maxJobDuration !== undefined
        ? String(spec.maxJobDuration)
        : undefined,
    token: spec.paymentToken,
    res:
      spec.resources !== undefined ? JSON.stringify(spec.resources) : undefined,
    outputLocation:
      spec.output !== undefined ? JSON.stringify(spec.output) : undefined,
    // Empty entries are positional placeholders ("svc0,,svc2"), so null -> "".
    svcIds: spec.serviceIds
      ? spec.serviceIds.map((s) => s ?? "").join(",")
      : "",
    algoSvcId: spec.algoServiceId ?? "",
    chainId: spec.chainId,
    subsidyProviders: spec.subsidyProviders,
    buckets: spec.buckets,
    accept: spec.accept,
  };
}

export function serviceSpecToInputs(spec: ServiceSpec): ServiceFileInputs {
  const adf = spec.additionalDockerFiles;
  return {
    envId: spec.env,
    duration: spec.duration,
    paymentToken: spec.paymentToken,
    templateId: spec.template,
    image: spec.image,
    tag: spec.tag,
    checksum: spec.checksum,
    dockerfilePath: spec.dockerfile,
    additionalDockerFilesPath: typeof adf === "string" ? adf : undefined,
    additionalDockerFiles:
      adf !== undefined && typeof adf !== "string" ? adf : undefined,
    cmd: spec.cmd,
    entrypoint: spec.entrypoint,
    ports: spec.ports,
    resources:
      spec.resources !== undefined ? JSON.stringify(spec.resources) : undefined,
    userDataInline:
      spec.userData !== undefined ? JSON.stringify(spec.userData) : undefined,
    userDataFilePath: spec.userDataFile,
    metadata: spec.metadata,
    accept: spec.accept,
    wait: spec.wait,
    waitReady: spec.waitReady,
    timeout: spec.timeout,
    subsidyProviders: spec.subsidyProviders,
    outputBucketId: spec.outputBucketId,
    buckets: spec.buckets,
    chainId: spec.chainId,
  };
}

// ---------------------------------------------------------------------------
// One-call entry points used by cli.ts. Both throw a plain Error on any problem.
// ---------------------------------------------------------------------------

export function loadComputeSpec(
  filePath: string,
  opts: { free: boolean },
): ComputeFileInputs {
  const { raw, absPath } = readJsonSpecFile(filePath);
  const { value, errors } = validateComputeSpec(raw, opts);
  if (!value) throw new Error(formatSpecErrors(absPath, errors));
  return computeSpecToInputs(value);
}

export function loadServiceSpec(filePath: string): ServiceFileInputs {
  const { raw, absPath, baseDir } = readJsonSpecFile(filePath);
  const { value, errors } = validateServiceSpec(raw, { baseDir });
  if (!value) throw new Error(formatSpecErrors(absPath, errors));
  return serviceSpecToInputs(value);
}

/**
 * startTemplate's optional [params] argument: an inline JSON object (starts with "{") or
 * a path to a JSON file. Same keys as a startService file, none of them required.
 * Absent env / duration / paymentToken come back falsy ("" / 0 / "").
 */
export function loadServiceOverrides(arg: string): ServiceFileInputs {
  const trimmed = arg.trim();
  let raw: Record<string, unknown>;
  let label: string;
  let baseDir: string;
  if (trimmed.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      // Do not echo the text: it may contain secrets.
      throw new Error(
        "The inline parameters are not valid JSON. Pass a JSON object such as " +
          "'{\"duration\":7200}' or the path of a JSON file.",
      );
    }
    if (!isPlainObject(parsed)) {
      throw new Error("The inline parameters must be a JSON object.");
    }
    raw = parsed;
    label = "(inline parameters)";
    baseDir = process.cwd();
  } else {
    const file = readJsonSpecFile(arg);
    raw = file.raw;
    label = file.absPath;
    baseDir = file.baseDir;
  }
  const { value, errors } = validateServiceSpec(raw, {
    baseDir,
    partial: true,
  });
  if (!value) throw new Error(formatSpecErrors(label, errors));
  return serviceSpecToInputs(value);
}
