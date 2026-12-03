import type { ComputeEnvironment, ComputeResource } from "@oceanprotocol/lib";
import { formatDuration, shortAddr, clean, num } from "./format.js";
import { summarizeServiceOnDemand } from "../helpers.js";

/**
 * Human renderer for `getComputeEnvironments`. Turns the raw ComputeEnvironment[]
 * into one scannable block per env where "how many GPUs" and "what does it cost"
 * are a single glance: resources become a table with the matching price on the
 * right. See ocean-cli-human-outputs.md.
 *
 * `symbols` is an optional best-effort map of lowercased token address -> symbol;
 * missing entries fall back to the address.
 */
export function renderComputeEnvironments(
  envs: ComputeEnvironment[],
  nodeUrl: string,
  symbols: Map<string, string> = new Map(),
): string {
  const blocks = envs.map((env) => renderEnv(env, symbols));
  const header = `Compute environments on ${clean(nodeUrl)} (${envs.length})`;
  return [header, "", blocks.join("\n\n")].join("\n");
}

function amount(_r: ComputeResource, v: number | undefined): string {
  if (v === undefined || v === null) return "-";
  // Resource amounts (cpu cores, ram/disk GiB) are plain unit counts, not bytes — print
  // them raw rather than humanizing to KiB/GiB/TiB. num(): the value is node-supplied and
  // may arrive non-numeric, so strip any terminal control characters.
  return num(v);
}

function resourceLabel(r: ComputeResource): string {
  const base = clean(r.id || r.type || "?");
  if ((r.type || "").toLowerCase() === "gpu" || (r.id || "").toLowerCase() === "gpu") {
    const desc = clean([r.description, r.kind].filter(Boolean).join(" "));
    return desc ? `gpu (${desc})` : "gpu";
  }
  return base;
}

function envTag(env: ComputeEnvironment): string {
  const hasFree = !!env.free;
  const feeChains = Object.keys(env.fees || {});
  const hasPaid = feeChains.length > 0;
  if (hasFree && hasPaid) return "[paid + free]";
  if (hasFree) return "[free]";
  return "[paid]";
}

function renderEnv(
  env: ComputeEnvironment,
  symbols: Map<string, string>,
): string {
  const lines: string[] = [];
  const platform = env.platform
    ? clean(`${env.platform.os}/${env.platform.architecture}`)
    : undefined;
  lines.push(
    [clean(env.id), envTag(env), platform].filter(Boolean).join("   "),
  );
  if (env.description) lines.push(`  ${clean(env.description)}`);
  lines.push(`  consumer:  ${shortAddr(env.consumerAddress)}`);

  const feats: string[] = [];
  if (env.features?.computeJobs) feats.push("compute jobs");
  if (env.features?.services) feats.push("services");
  if (env.features?.secureTls) feats.push("secure TLS");
  if (feats.length) lines.push(`  features:  ${feats.join(", ")}`);

  const jobsParts = [
    `${num(env.runningJobs ?? 0)} running`,
    `${num(env.queuedJobs ?? 0)} queued`,
    env.maxJobs !== undefined ? `(max ${num(env.maxJobs)})` : undefined,
  ].filter(Boolean);
  let capacity = `  capacity:  ${jobsParts.join(", ")}`;
  if (env.free) {
    const freeParts = [
      `${num(env.runningfreeJobs ?? 0)} running`,
      env.free.maxJobs !== undefined ? `(max ${num(env.free.maxJobs)})` : undefined,
    ].filter(Boolean);
    capacity += `      free: ${freeParts.join(", ")}`;
  }
  lines.push(capacity);

  const dur: string[] = [];
  if (env.minJobDuration !== undefined || env.maxJobDuration !== undefined) {
    dur.push(
      `${formatDuration(env.minJobDuration ?? 0)} – ${formatDuration(
        env.maxJobDuration ?? 0,
      )} jobs`,
    );
  }
  if (env.minServiceDuration !== undefined || env.maxServiceDuration !== undefined) {
    dur.push(
      `${formatDuration(env.minServiceDuration ?? 0)} – ${formatDuration(
        env.maxServiceDuration ?? 0,
      )} services`,
    );
  }
  if (dur.length) lines.push(`  duration:  ${dur.join("    ")}`);
  if (env.storageExpiry) {
    lines.push(`  storage:   results kept ${formatDuration(env.storageExpiry)}`);
  }

  // Resource + price table.
  const resources = env.resources || [];
  if (resources.length) {
    // Build a price index: resourceId -> [ "SYM price", ... ] across fee chains.
    // When an env prices on more than one chain, qualify each token with its
    // chain ("SYM@chainId") so otherwise-identical prices on different chains
    // stay distinguishable; single-chain envs keep the plain "SYM price" form.
    const multiChain = Object.keys(env.fees || {}).length > 1;
    const priceByResource = new Map<string, string[]>();
    for (const [chainId, feeList] of Object.entries(env.fees || {})) {
      for (const fee of feeList || []) {
        const sym = clean(
          symbols.get((fee.feeToken || "").toLowerCase()) ||
            shortAddr(fee.feeToken),
        );
        const label = multiChain ? `${sym}@${num(chainId)}` : sym;
        for (const p of fee.prices || []) {
          const arr = priceByResource.get(p.id) || [];
          arr.push(`${label} ${num(p.price)}`);
          priceByResource.set(p.id, arr);
        }
      }
    }
    // Collapse exact duplicate "label price" entries (e.g. the same token+price
    // listed twice within one chain's fee array).
    for (const [id, arr] of priceByResource)
      priceByResource.set(id, [...new Set(arr)]);
    const freeIds = new Set(
      (env.free?.resources || []).map((r) => r.id),
    );
    const rows = resources.map((r) => {
      const priced = priceByResource.get(r.id);
      let price: string;
      if (priced && priced.length) price = priced.join(" · ");
      else if (freeIds.has(r.id)) price = "free";
      else price = "—";
      return [
        resourceLabel(r),
        amount(r, r.total),
        amount(r, r.max),
        amount(r, r.inUse),
        price,
      ];
    });
    lines.push("");
    lines.push(
      formatTable(
        ["Resource", "total", "max", "in use", "price (/unit/min)"],
        rows,
      ),
    );
    const feeChains = Object.keys(env.fees || {});
    if (feeChains.length) {
      lines.push(
        `  Prices quoted on chain(s) ${feeChains.map((c) => num(c)).join(", ")}`,
      );
    }
  }

  // Service-on-Demand host-port discovery (nodeHost / range / in-use / max),
  // shown only for envs whose daemon advertises it. Preserves the summary added
  // in #239 within the human output; the raw fields stay in JSON mode.
  const sod = summarizeServiceOnDemand(
    env as unknown as Parameters<typeof summarizeServiceOnDemand>[0],
  );
  // clean(): the summary embeds node-supplied fields (e.g. nodeHost) on a single line.
  if (sod) lines.push(clean(sod));

  const access = env.access;
  if (access && (access.addresses?.length || access.accessLists)) {
    const parts: string[] = [];
    if (access.addresses?.length)
      parts.push(`${access.addresses.length} address(es)`);
    const al = access.accessLists;
    const alCount = Array.isArray(al)
      ? al.length
      : al && typeof al === "object"
        ? Object.keys(al).length
        : 0;
    if (alCount) parts.push(`${alCount} access list(s)`);
    if (parts.length) lines.push(`  Access:    restricted to ${parts.join(", ")}`);
  }

  return lines.join("\n");
}

/** Local 2-space-indented table so rows align under the env block. */
function formatTable(headers: string[], rows: string[][]): string {
  const widths = headers.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)),
  );
  const fmt = (cols: string[]): string =>
    "  " + cols.map((c, i) => (c ?? "").padEnd(widths[i])).join("   ").trimEnd();
  return [fmt(headers), ...rows.map(fmt)].join("\n");
}
