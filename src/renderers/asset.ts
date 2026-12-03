import type { ComputeJob } from "@oceanprotocol/lib";
import {
  formatBytes,
  formatDuration,
  formatTimestamp,
  shortAddr,
  clean,
} from "./format.js";
import { statusLabel } from "../serviceHelpers.js";

/**
 * Human renderer for a resolved DDO (`getDDO`). Reads fields defensively so it
 * works for both v4 DDOs and v5 verifiable-credential layouts. `files` on a
 * resolved service is an encrypted string, so it is reported as "encrypted",
 * never a count.
 */
export function renderDDO(ddo: unknown): string {
  const d = ddo as Record<string, any>;
  const meta = d.metadata || d.credentialSubject?.metadata || {};
  const indexed = d.indexedMetadata || {};
  const nft = indexed.nft || {};
  const lines: string[] = [];

  const version = d.version ? `DDO ${clean(d.version)}` : "DDO";
  const chain = d.chainId !== undefined ? `, chain ${clean(d.chainId)}` : "";
  lines.push(`Asset ${clean(d.id)}                     (${version}${chain})`);

  pushKV(lines, "name", clean(meta.name));
  pushKV(lines, "type", clean(meta.type), "author", clean(meta.author));
  pushKV(lines, "owner", shortAddr(nft.owner), "NFT", nftLabel(d.nftAddress, nft));
  pushKV(
    lines,
    "created",
    meta.created && formatTimestamp(meta.created),
    "updated",
    meta.updated && formatTimestamp(meta.updated),
  );
  if (Array.isArray(meta.tags) && meta.tags.length)
    lines.push(`  tags:      ${clean(meta.tags.join(", "))}`);
  if (meta.description)
    lines.push(`  description: ${clean(String(meta.description).slice(0, 200))}`);

  const services: any[] = d.services || d.credentialSubject?.services || [];
  if (services.length) {
    lines.push("");
    lines.push(`  Services (${services.length})`);
    services.forEach((s, i) => {
      const timeout =
        s.timeout !== undefined
          ? s.timeout === 0
            ? "no expiry"
            : formatDuration(s.timeout)
          : undefined;
      lines.push(
        `  [${i}] ${pad(clean(s.type || "service"), 8)} id ${short(s.id)}` +
          (timeout ? `   timeout ${timeout}` : "") +
          (s.datatokenAddress ? `   datatoken ${shortAddr(s.datatokenAddress)}` : ""),
      );
      const sub: string[] = [];
      if (s.serviceEndpoint) sub.push(`endpoint: ${clean(s.serviceEndpoint)}`);
      if (s.files !== undefined) sub.push("files: encrypted");
      if (sub.length) lines.push(`      ${sub.join("    ")}`);
      if (s.compute) {
        const c = s.compute;
        lines.push(
          `      compute: allowRawAlgorithm ${!!c.allowRawAlgorithm}, ` +
            `network ${!!c.allowNetworkAccess}, ` +
            `trusted algos ${(c.publisherTrustedAlgorithms || []).length}, ` +
            `trusted publishers ${(c.publisherTrustedAlgorithmPublishers || []).length}`,
        );
      }
    });
  }

  const stats = indexed.stats;
  if (Array.isArray(stats) && stats.length) {
    // Number(): s.orders is node-supplied; a string value would make `+` concatenate and
    // carry the raw (possibly control-char-laden) text into `orders`. Coerce to a number
    // (NaN -> 0) so the total is always numeric, and clean() the rendered form as a backstop.
    const orders = stats.reduce(
      (n: number, s: any) => n + (Number(s.orders) || 0),
      0,
    );
    lines.push("");
    lines.push(`  Stats: orders ${clean(String(orders))}`);
  }
  lines.push(`  Full document: getDDO ${clean(d.id)} --output-format json`);
  return lines.join("\n");
}

function nftLabel(addr: string | undefined, nft: any): string | undefined {
  if (!addr) return undefined;
  // clean(): NFT name/symbol are node/DDO-authored and untrusted — strip terminal controls.
  const sym = [clean(nft.name), clean(nft.symbol)].filter(Boolean).join(" / ");
  return sym ? `${shortAddr(addr)}  (${sym})` : shortAddr(addr);
}

/** Human renderer for one or more ComputeJobs (`getJobStatus`, `stopCompute`). */
export function renderComputeJobs(jobs: ComputeJob[]): string {
  return jobs.map(renderJob).join("\n\n");
}

function renderJob(job: ComputeJob): string {
  const lines: string[] = [];
  // clean(): statusLabel preserves the node-provided statusText, which is untrusted.
  const label = clean(statusLabel(job.status, job.statusText));
  lines.push(`Job ${clean(job.jobId)}   [${label} (${clean(job.status)})]`);
  lines.push(`  status:      ${label} (${clean(job.status)})`);
  lines.push(`  owner:       ${shortAddr(job.owner)}`);
  const created = job.dateCreated ? formatTimestamp(job.dateCreated) : "";
  const finished = job.dateFinished ? formatTimestamp(job.dateFinished) : "";
  lines.push(
    `  created:     ${created}` + (finished ? `     finished: ${finished}` : ""),
  );
  if (job.expireTimestamp)
    lines.push(`  expires:     ${formatTimestamp(job.expireTimestamp)}`);
  if (job.agreementId) lines.push(`  agreement:   ${shortAddr(job.agreementId)}`);
  const inputs = (job.inputDID || []).map((x: string) => clean(x)).join(", ");
  if (inputs || job.algoDID)
    lines.push(
      `  inputs:      ${inputs || "—"}` +
        (job.algoDID ? `       algorithm: ${clean(job.algoDID)}` : ""),
    );
  if (job.terminationDetails) {
    const t = job.terminationDetails;
    const term = t.OOMKilled
      ? "OOMKilled"
      : t.exitCode !== undefined
        ? `exit code ${clean(String(t.exitCode))}`
        : undefined;
    if (term) lines.push(`  termination: ${term}`);
  }
  const results = job.results || [];
  if (results.length) {
    lines.push("  Results");
    results.forEach((r, i) => {
      lines.push(
        `    ${i}  ${pad(clean(r.filename), 16)} ${pad(
          r.filesize !== undefined ? formatBytes(r.filesize) : "",
          10,
        )} ${clean(r.type)}`.trimEnd(),
      );
    });
    lines.push(`  Download: downloadJobResults ${clean(job.jobId)} <#> [folder]`);
  }
  return lines.join("\n");
}

function pushKV(
  lines: string[],
  k1: string,
  v1: unknown,
  k2?: string,
  v2?: unknown,
): void {
  if (v1 === undefined || v1 === null || v1 === "") {
    if (k2 && v2 !== undefined && v2 !== null && v2 !== "")
      lines.push(`  ${pad(k2 + ":", 11)}${v2}`);
    return;
  }
  let line = `  ${pad(k1 + ":", 11)}${v1}`;
  if (k2 && v2 !== undefined && v2 !== null && v2 !== "")
    line += `       ${k2}: ${v2}`;
  lines.push(line);
}

function pad(s: string, n: number): string {
  return s.length >= n ? s : s + " ".repeat(n - s.length);
}

function short(id: unknown): string {
  const s = clean(id);
  if (!s) return "";
  return s.length > 10 ? s.slice(0, 8) + "…" : s;
}
