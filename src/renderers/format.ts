/**
 * Pure, dependency-free formatting helpers shared by the renderers. No network,
 * no `out`, no chalk requirement — safe to unit-test with fixtures.
 */

/**
 * Strip C0/C1 control characters (incl. ESC 0x1b) from an untrusted string before
 * printing it to a terminal. Node/DDO-authored fields (names, descriptions, log
 * messages, endpoints) are remote-controlled; the old util.inspect/JSON.stringify
 * dumps escaped these, so the human renderers must too, or a crafted value could
 * inject ANSI sequences to rewrite earlier terminal lines (e.g. spoof an admin
 * standing line). JSON mode is unaffected (JSON.stringify escapes controls).
 */
export function clean(s: unknown): string {
  if (s === undefined || s === null) return "";
  // eslint-disable-next-line no-control-regex
  return String(s).replace(/[\u0000-\u001f\u007f-\u009f]/g, "");
}

/**
 * Sanitized display for a value the node schema types as a number (chainId, cpu/job
 * counts, prices, …). These responses are not validated at runtime, so a malicious node
 * can send a string carrying terminal control characters; `clean(String(v))` strips them
 * so the value cannot inject ANSI sequences. Non-numeric text is kept minus its controls.
 */
export function num(v: unknown): string {
  return clean(String(v));
}

/** 16772672536 -> "15.6 GiB". 1024-based, 1 decimal. Values < 1024 print raw bytes. */
export function formatBytes(n: number): string {
  // clean() the fallback: a malformed node value typed as number may arrive non-numeric,
  // and echoing it raw to the terminal would reintroduce the ANSI-injection vector.
  if (!Number.isFinite(n)) return clean(String(n));
  if (n < 1024) return `${n} B`;
  const units = ["KiB", "MiB", "GiB", "TiB", "PiB"];
  let value = n / 1024;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i++;
  }
  return `${value.toFixed(1)} ${units[i]}`;
}

/** 3600 -> "1h", 90 -> "1m 30s", 0 -> "0s", 90061 -> "1d 1h 1m 1s". */
export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds)) return clean(String(seconds));
  const s = Math.max(0, Math.floor(seconds));
  if (s === 0) return "0s";
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const parts: string[] = [];
  if (d) parts.push(`${d}d`);
  if (h) parts.push(`${h}h`);
  if (m) parts.push(`${m}m`);
  if (sec) parts.push(`${sec}s`);
  return parts.join(" ");
}

/**
 * Epoch seconds or milliseconds, or a numeric/ISO string -> ISO UTC string.
 * Heuristic: a number (or numeric string) < 1e12 is treated as seconds.
 */
export function formatTimestamp(v: string | number): string {
  if (v === null || v === undefined || v === "") return "";
  let ms: number;
  if (typeof v === "number") {
    ms = v < 1e12 ? v * 1000 : v;
  } else {
    const trimmed = v.trim();
    // Accept a fractional epoch too (e.g. "1700000000.5"), so a numeric string behaves like
    // the equivalent number input instead of falling through to Date, which can't parse it.
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      ms = n < 1e12 ? n * 1000 : n;
    } else {
      const d = new Date(trimmed);
      // clean() the un-parseable fallback: it echoes the raw node value to the terminal.
      return isNaN(d.getTime()) ? clean(v) : d.toISOString();
    }
  }
  const d = new Date(ms);
  return isNaN(d.getTime()) ? clean(String(v)) : d.toISOString();
}

/** 0x1234…abcd — only for table cells, never where the value is copy-pasted. */
export function shortAddr(a: string | undefined | null): string {
  if (!a) return "";
  // clean(): addresses/ids are node-supplied; strip terminal controls on every path
  // (full value and the shortened form) so a crafted value can't inject ANSI sequences.
  const s = clean(a);
  if (s.length <= 13) return s;
  return `${s.slice(0, 6)}…${s.slice(-4)}`;
}

/** padEnd columns, 2-space gap, no borders. Header row included. */
export function table(headers: string[], rows: string[][]): string {
  const widths = headers.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)),
  );
  const fmt = (cols: string[]): string =>
    cols.map((c, i) => (c ?? "").padEnd(widths[i])).join("  ").trimEnd();
  return [fmt(headers), ...rows.map(fmt)].join("\n");
}

/** Aligned "key: value" lines, skipping pairs whose value is undefined. */
export function kv(
  pairs: [string, string | undefined][],
  indent = 2,
): string {
  const visible = pairs.filter(([, v]) => v !== undefined) as [
    string,
    string,
  ][];
  const width = Math.max(0, ...visible.map(([k]) => k.length));
  const pad = " ".repeat(indent);
  return visible
    .map(([k, v]) => `${pad}${(k + ":").padEnd(width + 1)} ${v}`)
    .join("\n");
}
