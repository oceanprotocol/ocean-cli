import type { NodeStatus } from "@oceanprotocol/lib";
import {
  formatBytes,
  formatDuration,
  formatTimestamp,
  shortAddr,
  clean,
  num,
} from "./format.js";

type Standing = "direct" | "maybe" | "no";

/**
 * Human renderer for `getNodeStatus`. Basic mode is a short health check; the
 * `detailed` flag appends the operator blocks (indexer sync, host hardware,
 * node config, C2D environments) that the raw status payload carries but the
 * old render discarded. See ocean-cli-human-outputs.md §getNodeStatus.
 */
export function renderNodeStatus(
  status: NodeStatus,
  opts: { detailed: boolean; address: string; standing: Standing },
): string {
  const s = status as NodeStatus & Record<string, any>;
  const lines: string[] = [];
  const name = s.friendlyName ? `   "${clean(s.friendlyName)}"` : "";
  lines.push(`Node ${clean(s.id)}${name}`);
  const code = s.codeHash ? `  (code ${short(s.codeHash)})` : "";
  lines.push(`  address:     ${shortAddr(s.address)}           version: ${clean(s.version)}${code}`);
  lines.push(
    `  transports:  http ${yn(s.http)}   p2p ${yn(s.p2p)}` +
      (s.uptime !== undefined ? `        uptime: ${formatDuration(s.uptime)}` : ""),
  );
  const chains = (s.provider || [])
    .map((p: any) => `${num(p.chainId)}${p.network ? ` (${clean(p.network)})` : ""}`)
    .join(", ");
  if (chains) lines.push(`  provides:    ${chains}`);

  lines.push(`  maintenance: ${maintenanceLine(s)}`);

  const admins = s.allowedAdmins?.addresses ?? [];
  const al = s.allowedAdmins?.accessLists;
  const alStr =
    Array.isArray(al) && al.length ? `   access lists: ${al.length}` : "";
  lines.push(
    `  admins:      ${
      admins.map((a: string) => clean(a)).join(", ") || "none"
    }  (${admins.length})${alStr}`,
  );
  lines.push(
    `  you (${shortAddr(opts.address)}): ${
      opts.standing === "direct"
        ? "admin ✓"
        : opts.standing === "maybe"
          ? "possibly (access list)"
          : "not an admin"
    }`,
  );

  if (!opts.detailed) {
    lines.push("  Full status: getNodeStatus --detailed    (or --output-format json)");
    return lines.join("\n");
  }

  // Indexer sync: left-join provider[] with indexer[] block heights.
  const indexerByChain = new Map<string, any>();
  for (const ix of s.indexer || []) indexerByChain.set(String(ix.chainId), ix);
  if ((s.provider || []).length) {
    lines.push("");
    lines.push("  Indexer (sync)");
    for (const p of s.provider || []) {
      const ix = indexerByChain.get(String(p.chainId));
      const net = p.network ? ` (${clean(p.network)})` : "";
      lines.push(
        `    ${pad(num(p.chainId) + net, 22)} ${
          ix ? `block ${thousands(ix.block)}` : "not indexed"
        }`,
      );
    }
  }

  if (s.platform) {
    const p = s.platform;
    lines.push("");
    lines.push("  Host");
    lines.push(
      `    cpus:     ${num(p.cpus)}        load: ${(p.loadavg || [])
        .map((n: unknown) => Number(n).toFixed(2))
        .join(", ")}`,
    );
    lines.push(
      `    memory:   ${formatBytes(p.freemem)} free / ${formatBytes(p.totalmem)} total`,
    );
    lines.push(
      `    platform: ${clean(p.platform)} ${clean(p.arch)}   ·   node ${clean(p.node)}   ·   machine ${clean(p.machine)}`,
    );
  }

  const cfg: string[] = [];
  if (s.supportedStorage)
    cfg.push(
      `    storage:    ${Object.keys(s.supportedStorage)
        .filter((k) => s.supportedStorage[k])
        .map((k) => clean(k))
        .join(", ")}`,
    );
  if (s.escrowAddress)
    cfg.push(
      `    escrow:     ${Object.entries(s.escrowAddress)
        .map(([c, a]) => `${clean(c)} ${shortAddr(a as string)}`)
        .join("   ·   ")}`,
    );
  if (s.subsidyProviders)
    cfg.push(
      `    subsidy:    ${Object.entries(s.subsidyProviders)
        .map(([c, arr]) => `${clean(c)} ${(arr as string[]).length} provider(s)`)
        .join("   ·   ")}` +
        (s.subsidyProviderFilter !== undefined
          ? `        filter: ${s.subsidyProviderFilter ? "on" : "off"}`
          : ""),
    );
  if (s.claimDurationTimeout !== undefined)
    cfg.push(`    escrow claim timeout: ${formatDuration(s.claimDurationTimeout)}`);
  if (s.authTokenPolicy) {
    const a = s.authTokenPolicy;
    cfg.push(
      `    auth tokens: max lifetime ${formatDuration(a.maxTokenLifetime)}   ·   cross-node ${clean(String(a.crossNode))}   ·   revocation ${clean(String(a.revocationFallback))}`,
    );
  }
  if (s.persistentStorage)
    cfg.push(
      `    persistent storage: enabled` +
        (s.persistentStorage.allowBucketSharing ? ", bucket sharing on" : "") +
        (s.persistentStorage.accessLists?.length
          ? `, ${s.persistentStorage.accessLists.length} access list(s)`
          : ""),
    );
  if (cfg.length) {
    lines.push("");
    lines.push("  Config");
    lines.push(...cfg);
  }

  if (Array.isArray(s.c2dClusters) && s.c2dClusters.length) {
    lines.push("");
    lines.push(`  C2D clusters (${s.c2dClusters.length})`);
    for (const cluster of s.c2dClusters as any[]) {
      lines.push(`    ${clean(cluster.type || "cluster")} ${short(cluster.hash)}`);
      for (const env of cluster.environments || []) {
        const all = (env.resources || []) as any[];
        const parts: string[] = [];
        // GPUs are reported as one resource per device (gpu0, gpu1, …), each
        // with total:1. Aggregate them into a single count so N devices read as
        // "gpu N (discrete)" instead of N repeated "gpu 1" entries.
        const gpus = all.filter(
          (r) => (r.type || r.id || "").toLowerCase() === "gpu",
        );
        if (gpus.length) {
          const count = gpus.reduce(
            (sum, r) => sum + (Number(r.total ?? r.max) || 0),
            0,
          );
          const kinds = [
            ...new Set(
              gpus.map((r) => (r.kind ? clean(r.kind) : "")).filter(Boolean),
            ),
          ];
          parts.push(`gpu ${count}${kinds.length ? ` (${kinds.join(", ")})` : ""}`);
        }
        for (const r of all) {
          const t = clean((r.type || r.id || "").toLowerCase());
          if (t === "gpu") continue;
          // cpu/ram/disk amounts are plain unit counts (cores, GiB), not bytes —
          // print them raw (clean(): the amount is node-supplied and echoed to the terminal).
          parts.push(`${t} ${clean(String(r.total ?? r.max))}`);
        }
        const res = parts.join(" · ");
        lines.push(
          `      ${pad(clean(env.id), 14)} ${res}   — ${num(env.runningJobs ?? 0)} running`,
        );
      }
    }
  }

  return lines.join("\n");
}

function maintenanceLine(s: any): string {
  if (s.maintenance === undefined) return "unknown (older node)";
  if (!s.maintenance.enabled) return "off";
  const extra: string[] = [];
  if (s.maintenance.runningComputeJobs !== undefined)
    extra.push(`${num(s.maintenance.runningComputeJobs)} compute jobs`);
  if (s.maintenance.runningServices !== undefined)
    extra.push(`${num(s.maintenance.runningServices)} services`);
  const running = extra.length ? ` — ${extra.join(", ")} still running` : "";
  // Restore the expected drain-end time when the node reports one. clean(): formatTimestamp
  // returns the raw node value when it can't parse it, so strip any terminal controls.
  const end = s.maintenance.latestExpectedEndTime
    ? `, expected drain end ${clean(formatTimestamp(s.maintenance.latestExpectedEndTime))}`
    : "";
  return `ENABLED (draining)${running}${end}`;
}

/** Masked key/value summary for `getNodeConfig` (full config via --file only; JSON output is masked too). */
export function renderNodeConfig(config: unknown): string {
  const c = (config || {}) as Record<string, unknown>;
  const keys = Object.keys(c);
  const SECRET = /key|secret|password|token|mnemonic|private/i;
  const lines = ["Node config (private key masked by node)"];
  for (const k of keys.slice(0, 20)) {
    const v = SECRET.test(k) ? "<hidden>" : clean(summarize(c[k]));
    lines.push(`  ${pad(clean(k) + ":", 16)} ${v}`);
  }
  if (keys.length > 20) lines.push(`  … ${keys.length} keys total`);
  lines.push(
    "  Full (unmasked) config: getNodeConfig --file config.json   (JSON output is masked too)",
  );
  return lines.join("\n");
}

/** One log entry for `getNodeLog`. */
export function renderNodeLog(log: unknown): string {
  const l = (log || {}) as Record<string, any>;
  const lines: string[] = [];
  lines.push(
    `Log ${short(l.id || l._id || "")}   [${clean(l.level ?? "log")}]  ${clean(l.timestamp ?? "")}`,
  );
  if (l.moduleName || l.module)
    lines.push(`  module:   ${clean(l.moduleName || l.module)}`);
  if (l.message) lines.push(`  message:  ${clean(l.message)}`);
  return lines.join("\n");
}

function summarize(v: unknown): string {
  if (v === null || v === undefined) return String(v);
  if (Array.isArray(v)) return `[${v.length} item(s)]`;
  if (typeof v === "object") return `{${Object.keys(v as object).length} keys}`;
  return String(v);
}

function yn(b: boolean | undefined): string {
  return b ? "✓" : "✗";
}

function thousands(v: unknown): string {
  const n = Number(v);
  // clean() the fallback: v is node-supplied and echoed raw when not numeric.
  return Number.isFinite(n) ? n.toLocaleString("en-US") : clean(String(v));
}

function pad(s: string, n: number): string {
  return s.length >= n ? s : s + " ".repeat(n - s.length);
}

function short(id: unknown): string {
  const s = clean(id);
  if (!s) return "";
  return s.length > 12 ? s.slice(0, 10) + "…" : s;
}
