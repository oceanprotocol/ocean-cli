// indexingQueryHelpers.ts
//
// Pure, network-free helpers for the DHT indexing-discovery and query commands:
//
//   * searchIndexingNodes  — turns `ProviderInstance.findIndexingProviders` results into a
//                            printable list of nodes that index a chain.
//   * queryAssets / queryOrders / queryTags / queryOwners — turn CLI flags into the typed
//                            request objects ocean.js expects, and render the results.
//
// Kept free of any I/O (no `out`, no network, no libp2p) so it can be unit-tested with
// fabricated inputs, the way searchResourcesHelpers is.

import chalk from "chalk";
import type {
  AssetsQuery,
  OrdersQuery,
  TagsQuery,
  OwnersQuery,
  StatsQuery,
  EscrowEventsQuery,
  AccessListsQuery,
  EscrowEventType,
  QueryResult,
  FindIndexingProvidersResult,
  IndexingProviderMatch,
} from "@oceanprotocol/lib";
import { clean, shortAddr } from "./renderers/format.js";

// A node fully controls the `results` array of a query response: it may ignore the requested
// `--size` and return an arbitrarily large array. Cap how many rows the human renderers print
// so a hostile (or buggy) node cannot flood the terminal; JSON mode still carries every row.
const MAX_RENDER_ROWS = 1000;

/**
 * Defensive view of a node-authored `QueryResult.results` for the human renderers: tolerate a
 * non-array (a malformed response) as empty rather than throwing a TypeError on `.length`, and
 * cap the rows rendered. Returns the rows to print, the real total, and how many were elided.
 */
function renderRows(result: QueryResult): {
  rows: Record<string, any>[];
  total: number;
  more: number;
} {
  const all = Array.isArray(result.results)
    ? (result.results as Record<string, any>[])
    : [];
  const rows = all.slice(0, MAX_RENDER_ROWS);
  return { rows, total: all.length, more: all.length - rows.length };
}

/** The "…and N more not shown" footer line, or "" when nothing was elided. */
function moreLine(more: number): string {
  return more > 0
    ? chalk.gray(`  …and ${more} more not shown; use --output-format json for the full result.`)
    : "";
}

// ---------------------------------------------------------------------------
// Flag shapes (what commander hands each query action)
// ---------------------------------------------------------------------------

export interface AssetsQueryFlags {
  chain?: string; // comma-separated chain ids
  text?: string; // free-text search
  owner?: string; // comma-separated owner addresses
  type?: string; // dataset | algorithm (comma-separated allowed)
  tag?: string; // comma-separated tags
  sort?: string; // created | orders | price | tokenSymbol | relevance
  sortOrder?: string; // asc | desc
  page?: string;
  size?: string;
  query?: string; // raw JSON AssetsQuery (escape hatch)
}

export interface OrdersQueryFlags {
  consumer?: string;
  payer?: string;
  did?: string; // comma-separated dids
  datatoken?: string; // comma-separated datatoken addresses
  page?: string;
  size?: string;
  query?: string;
}

export interface TagsQueryFlags {
  chain?: string;
  owner?: string;
  type?: string;
  by?: string; // assets | orders
  size?: string;
  query?: string;
}

export interface OwnersQueryFlags {
  chain?: string;
  type?: string;
  by?: string; // assets | orders
  size?: string;
  query?: string;
}

export interface StatsQueryFlags {
  chain?: string; // comma-separated chain ids
  owner?: string; // comma-separated owner addresses
  type?: string; // dataset | algorithm
  query?: string;
}

export interface EscrowEventsQueryFlags {
  chain?: string; // a single chain id (the escrow filter takes one, not a list)
  eventType?: string; // Auth | Lock | ReLock | Claimed | Canceled | Deposit | Withdraw | ...
  payer?: string;
  payee?: string;
  token?: string;
  provider?: string;
  contract?: string;
  jobId?: string;
  txId?: string;
  reclaimable?: boolean; // presence => filter reclaimable === true
  sortOrder?: string; // asc | desc (always sorts by block)
  page?: string;
  size?: string;
  query?: string;
}

export interface AccessListsQueryFlags {
  chain?: string; // comma-separated chain ids
  wallet?: string; // the lists that hold this wallet
  contract?: string; // comma-separated access-list contract addresses
  page?: string;
  size?: string;
  query?: string;
}

// ---------------------------------------------------------------------------
// Scalar parsers (throw a clear, user-facing Error on bad input)
// ---------------------------------------------------------------------------

/** Split a comma-separated list, trimming and dropping empties. "" / undefined -> []. */
export function parseList(value?: string): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** Comma-separated chain ids -> number[]; every entry must be a positive integer. */
export function parseChainIds(value?: string): number[] {
  return parseList(value).map((raw) => {
    const n = Number(raw);
    // isSafeInteger (not isInteger): Number() rounds inputs above 2^53-1, so a value like
    // "9007199254740993" would otherwise pass the check and silently query a different chain.
    if (!Number.isSafeInteger(n) || n <= 0) {
      throw new Error(`Invalid chain id "${raw}": must be a positive integer.`);
    }
    return n;
  });
}

/** Comma-separated asset types, each dataset|algorithm. */
export function parseTypes(value?: string): ("dataset" | "algorithm")[] {
  return parseList(value).map((raw) => {
    const t = raw.toLowerCase();
    if (t !== "dataset" && t !== "algorithm") {
      throw new Error(`Invalid --type "${raw}": use "dataset" or "algorithm".`);
    }
    return t as "dataset" | "algorithm";
  });
}

/** A positive integer flag (page/size), or undefined when absent. */
export function parseCount(value: string | undefined, label: string): number | undefined {
  if (value === undefined || value === "") return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`Invalid --${label} "${value}": must be a positive integer.`);
  }
  return n;
}

/** Parse a raw JSON flag into an object, with the flag name in any error. */
export function parseJsonObject(value: string, label: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch (e) {
    throw new Error(`--${label} is not valid JSON: ${(e as Error).message}`, {
      cause: e,
    });
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`--${label} must be a JSON object.`);
  }
  return parsed as Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Flags -> typed request objects
// ---------------------------------------------------------------------------

export function buildAssetsQuery(flags: AssetsQueryFlags): AssetsQuery {
  // Raw escape hatch: the whole request is taken verbatim from --query, convenience flags
  // are ignored (predictable, no merge ambiguity).
  if (flags.query) return parseJsonObject(flags.query, "query") as AssetsQuery;

  const filter: AssetsQuery["filter"] = {};
  const chainIds = parseChainIds(flags.chain);
  if (chainIds.length) filter.chainIds = chainIds;
  if (flags.text) filter.text = flags.text;
  const owners = parseList(flags.owner);
  if (owners.length) filter.owners = owners;
  const types = parseTypes(flags.type);
  if (types.length) filter.types = types;
  const tags = parseList(flags.tag);
  if (tags.length) filter.tags = tags;

  const request: AssetsQuery = {};
  if (Object.keys(filter).length) request.filter = filter;

  // Validate --sort-order on its own, before the --sort branch: otherwise a standalone
  // `--sort-order asc` would be silently dropped and `--sort-order up` would skip validation.
  const order = flags.sortOrder;
  if (order && order !== "asc" && order !== "desc") {
    throw new Error(`Invalid --sort-order "${order}": use "asc" or "desc".`);
  }
  const allowedSorts = ["created", "orders", "price", "tokenSymbol", "relevance"];
  if (flags.sort) {
    const by = flags.sort as NonNullable<AssetsQuery["sort"]>["by"];
    if (!allowedSorts.includes(by)) {
      throw new Error(`Invalid --sort "${flags.sort}": use one of ${allowedSorts.join(", ")}.`);
    }
    request.sort = { by, ...(order ? { order: order as "asc" | "desc" } : {}) };
  } else if (order) {
    // The node's sort request requires a field, so an order with no field is unusable.
    throw new Error(
      `--sort-order "${order}" needs --sort: also pass --sort <field> ` +
        `(one of ${allowedSorts.join(", ")}).`,
    );
  }

  const page = parseCount(flags.page, "page");
  if (page !== undefined) request.page = page;
  const size = parseCount(flags.size, "size");
  if (size !== undefined) request.size = size;
  return request;
}

export function buildOrdersQuery(flags: OrdersQueryFlags): OrdersQuery {
  if (flags.query) {
    return parseJsonObject(flags.query, "query") as unknown as OrdersQuery;
  }

  // The node's orders item requires exactly one of consumer / payer as the account.
  if (flags.consumer && flags.payer) {
    throw new Error("queryOrders: pass only one of --consumer / --payer, not both.");
  }
  if (!flags.consumer && !flags.payer) {
    throw new Error(
      "queryOrders needs an account: pass --consumer <address> or --payer <address> " +
        "(or --query <json> for the full request).",
    );
  }
  const filter: OrdersQuery["filter"] = flags.consumer
    ? { consumer: flags.consumer }
    : { payer: flags.payer as string };

  const dids = parseList(flags.did);
  if (dids.length) filter.dids = dids;
  const datatokens = parseList(flags.datatoken);
  if (datatokens.length) filter.datatokenAddresses = datatokens;

  const request: OrdersQuery = { filter };
  const page = parseCount(flags.page, "page");
  if (page !== undefined) request.page = page;
  const size = parseCount(flags.size, "size");
  if (size !== undefined) request.size = size;
  return request;
}

export function buildTagsQuery(flags: TagsQueryFlags): TagsQuery {
  if (flags.query) return parseJsonObject(flags.query, "query") as TagsQuery;

  const filter: TagsQuery["filter"] = {};
  const chainIds = parseChainIds(flags.chain);
  if (chainIds.length) filter.chainIds = chainIds;
  const owners = parseList(flags.owner);
  if (owners.length) filter.owners = owners;
  const types = parseTypes(flags.type);
  if (types.length) filter.types = types;

  const request: TagsQuery = {};
  if (Object.keys(filter).length) request.filter = filter;
  if (flags.by) request.by = assertBy(flags.by);
  const size = parseCount(flags.size, "size");
  if (size !== undefined) request.size = size;
  return request;
}

export function buildOwnersQuery(flags: OwnersQueryFlags): OwnersQuery {
  if (flags.query) return parseJsonObject(flags.query, "query") as OwnersQuery;

  const filter: OwnersQuery["filter"] = {};
  const chainIds = parseChainIds(flags.chain);
  if (chainIds.length) filter.chainIds = chainIds;
  const types = parseTypes(flags.type);
  if (types.length) filter.types = types;

  const request: OwnersQuery = {};
  if (Object.keys(filter).length) request.filter = filter;
  if (flags.by) request.by = assertBy(flags.by);
  const size = parseCount(flags.size, "size");
  if (size !== undefined) request.size = size;
  return request;
}

function assertBy(value: string): "assets" | "orders" {
  if (value !== "assets" && value !== "orders") {
    throw new Error(`Invalid --by "${value}": use "assets" or "orders".`);
  }
  return value;
}

/** A single positive-integer chain id (the escrow-events filter takes one, not a list). */
export function parseSingleChainId(value: string): number {
  const n = Number(value.trim());
  // isSafeInteger: reject values Number() cannot represent exactly (see parseChainIds).
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new Error(`Invalid --chain "${value}": must be a single positive integer.`);
  }
  return n;
}

// The escrow event types the node recognizes (see EscrowEventType in ocean.js). Matched
// case-insensitively; the canonical casing is returned so the node filter matches.
const ESCROW_EVENT_TYPES = [
  "Auth",
  "Lock",
  "ReLock",
  "Claimed",
  "Canceled",
  "Deposit",
  "Withdraw",
  "Subsidized",
  "LockSponsored",
  "SponsorRefunded",
] as const;

export function parseEventType(value: string): EscrowEventType {
  const match = ESCROW_EVENT_TYPES.find(
    (t) => t.toLowerCase() === value.trim().toLowerCase(),
  );
  if (!match) {
    throw new Error(
      `Invalid --event-type "${value}": use one of ${ESCROW_EVENT_TYPES.join(", ")}.`,
    );
  }
  return match;
}

export function buildStatsQuery(flags: StatsQueryFlags): StatsQuery {
  if (flags.query) return parseJsonObject(flags.query, "query") as StatsQuery;

  const filter: StatsQuery["filter"] = {};
  const chainIds = parseChainIds(flags.chain);
  if (chainIds.length) filter.chainIds = chainIds;
  const owners = parseList(flags.owner);
  if (owners.length) filter.owners = owners;
  const types = parseTypes(flags.type);
  if (types.length) filter.types = types;

  const request: StatsQuery = {};
  if (Object.keys(filter).length) request.filter = filter;
  return request;
}

export function buildEscrowEventsQuery(
  flags: EscrowEventsQueryFlags,
): EscrowEventsQuery {
  if (flags.query) {
    return parseJsonObject(flags.query, "query") as unknown as EscrowEventsQuery;
  }

  const filter: NonNullable<EscrowEventsQuery["filter"]> = {};
  if (flags.chain) filter.chainId = parseSingleChainId(flags.chain);
  if (flags.eventType) filter.eventType = parseEventType(flags.eventType);
  if (flags.payer) filter.payer = flags.payer;
  if (flags.payee) filter.payee = flags.payee;
  if (flags.token) filter.token = flags.token;
  if (flags.provider) filter.provider = flags.provider;
  if (flags.contract) filter.contract = flags.contract;
  if (flags.jobId) filter.jobId = flags.jobId;
  if (flags.txId) filter.txId = flags.txId;
  if (flags.reclaimable) filter.reclaimable = true;

  const request: EscrowEventsQuery = {};
  if (Object.keys(filter).length) request.filter = filter;
  if (flags.sortOrder) {
    if (flags.sortOrder !== "asc" && flags.sortOrder !== "desc") {
      throw new Error(`Invalid --sort-order "${flags.sortOrder}": use "asc" or "desc".`);
    }
    request.sort = { by: "block", order: flags.sortOrder };
  }
  const page = parseCount(flags.page, "page");
  if (page !== undefined) request.page = page;
  const size = parseCount(flags.size, "size");
  if (size !== undefined) request.size = size;
  return request;
}

export function buildAccessListsQuery(
  flags: AccessListsQueryFlags,
): AccessListsQuery {
  if (flags.query) return parseJsonObject(flags.query, "query") as AccessListsQuery;

  const filter: AccessListsQuery["filter"] = {};
  const chainIds = parseChainIds(flags.chain);
  if (chainIds.length) filter.chainIds = chainIds;
  if (flags.wallet) filter.wallet = flags.wallet;
  const contracts = parseList(flags.contract);
  if (contracts.length) filter.contractAddresses = contracts;

  const request: AccessListsQuery = {};
  if (Object.keys(filter).length) request.filter = filter;
  const page = parseCount(flags.page, "page");
  if (page !== undefined) request.page = page;
  const size = parseCount(flags.size, "size");
  if (size !== undefined) request.size = size;
  return request;
}

// ---------------------------------------------------------------------------
// Auto-selection: the "best" indexing node to query when the user has not set one.
// ---------------------------------------------------------------------------

/**
 * Parse a node-reported block height into a BigInt for ordering. Block numbers are reported
 * as decimal strings and can exceed Number.MAX_SAFE_INTEGER on busy chains, so they are
 * compared as BigInts. A missing or non-numeric value (a malformed status from an untrusted
 * peer) sorts below any real height as `-1n`, so it never beats a well-formed node.
 */
export function parseBlockHeight(raw: unknown): bigint {
  const s = typeof raw === "string" || typeof raw === "number" ? String(raw).trim() : "";
  return /^\d+$/.test(s) ? BigInt(s) : -1n;
}

/**
 * The best confirmed provider to auto-select for a query: the node whose confirmed status
 * reports the highest last-indexed block on the chain — i.e. the most up-to-date index.
 * Ties keep the earlier (DHT-order) provider, which is a stable, deterministic choice.
 * Returns undefined only when `providers` is empty.
 */
export function pickBestIndexingProvider(
  providers: readonly IndexingProviderMatch[],
): IndexingProviderMatch | undefined {
  let best: IndexingProviderMatch | undefined;
  let bestBlock = -1n;
  for (const provider of providers) {
    const block = parseBlockHeight(provider.indexer.block);
    // Strict `>` so a tie keeps the first-seen provider (DHT order), not the last.
    if (best === undefined || block > bestBlock) {
      best = provider;
      bestBlock = block;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// Renderers (human mode). JSON mode carries the raw result in the envelope.
// All node-authored strings pass through clean() to strip ANSI-injection controls.
// ---------------------------------------------------------------------------

/**
 * The address to put in a node's `setNode` line. A bare peer id is valid but forces a slow DHT
 * resolve on the next command (and can fail); when the node announced a stable, directly
 * dialable multiaddr we print that instead, with the `/p2p/<peerId>` suffix appended so
 * `setNode` can dial it without a lookup. Preference: a `/dns4|/dns6` TCP address (human-stable
 * and TLS-friendly), then a plain `/ip4|/ip6` TCP address, skipping the noisier `ws` / relay /
 * `libp2p.direct` forms; falls back to the bare peer id when nothing suitable was announced.
 */
export function bestDialAddress(
  peerId: string,
  multiaddrs: readonly { toString(): string }[] | undefined,
): string {
  const addrs = (multiaddrs ?? []).map((m) => m.toString());
  const isPlainTcp = (a: string) => a.includes("/tcp/") && !a.includes("/ws");
  const pick =
    addrs.find((a) => /^\/dns[46]\//.test(a) && isPlainTcp(a)) ??
    addrs.find((a) => /^\/ip[46]\//.test(a) && isPlainTcp(a));
  if (!pick) return peerId;
  return pick.includes("/p2p/") ? pick : `${pick}/p2p/${peerId}`;
}

export function renderIndexingProviders(
  chainId: number,
  result: FindIndexingProvidersResult,
): string {
  const lines: string[] = [];
  const confirmed = result.providers.length;
  const announced = result.providerIds.length;
  lines.push(
    chalk.cyan(
      `Found ${confirmed} node(s) indexing chain ${chainId}` +
        ` (${announced} announced on the DHT).`,
    ),
  );
  if (result.partial) {
    lines.push(
      chalk.yellow(
        `  Warning: result is partial${result.error ? ` (${clean(result.error)})` : ""} — ` +
          `some announcers could not be confirmed.`,
      ),
    );
  }
  if (confirmed === 0) {
    lines.push(chalk.yellow("  No node confirmed indexing of this chain."));
    return lines.join("\n");
  }
  result.providers.forEach((match, i) => {
    const peerId = clean(match.node.nodeId);
    lines.push("");
    lines.push(chalk.bold(`  ${i + 1}. ${peerId}`));
    lines.push(
      `     last-indexed block: ${clean(match.indexer.block)}` +
        `   network: ${clean(match.indexer.network)}`,
    );
    // Ready-to-paste: select this node, then run a query command against it. Prefer a
    // directly-dialable multiaddr over the bare peer id so setNode needs no DHT resolve.
    const dialAddr = clean(bestDialAddress(match.node.nodeId, match.node.multiaddress));
    lines.push(chalk.green(`     setNode ${dialAddr}`));
  });
  lines.push("");
  lines.push(
    chalk.gray(
      "Tip: copy a `setNode …` line to select that node, then run a query command " +
        "(queryAssets / queryOrders / queryTags / queryOwners / queryStats / " +
        "queryEscrowEvents / queryAccessLists) against it.",
    ),
  );
  return lines.join("\n");
}

/** A single DDO row for queryAssets: did, name, type, chain. Defensive over DDO versions. */
function assetLine(asset: unknown): string {
  const d = (asset ?? {}) as Record<string, any>;
  const meta = d.metadata || d.credentialSubject?.metadata || {};
  const name = clean(meta.name) || "(no name)";
  const type = clean(meta.type);
  // DDO v5 carries chainId under credentialSubject (like metadata), not at the top level.
  const chainId = d.chainId ?? d.credentialSubject?.chainId;
  const chain = chainId !== undefined ? ` chain ${clean(chainId)}` : "";
  return `  ${clean(d.id)}\n     ${name}${type ? ` [${type}]` : ""}${chain}`;
}

export function renderAssetsResult(result: QueryResult): string {
  const lines: string[] = [];
  const { rows, more } = renderRows(result);
  lines.push(chalk.cyan(`Assets: ${clean(result.totalResults)} total, showing ${rows.length}.`));
  if (rows.length === 0) {
    lines.push(chalk.yellow("  No assets matched the filter."));
    return lines.join("\n");
  }
  for (const asset of rows) lines.push(assetLine(asset));
  if (more > 0) lines.push(moreLine(more));
  return lines.join("\n");
}

export function renderOrdersResult(result: QueryResult): string {
  const lines: string[] = [];
  const { rows, more } = renderRows(result);
  lines.push(chalk.cyan(`Orders: ${clean(result.totalResults)} total, showing ${rows.length}.`));
  if (rows.length === 0) {
    lines.push(chalk.yellow("  No orders matched the filter."));
    return lines.join("\n");
  }
  for (const o of rows) {
    const type = clean(o?.type) || "order";
    const id = clean(o?.orderId);
    const did = clean(o?.did);
    const payer = o?.payer ? `  payer ${shortAddr(clean(o?.payer))}` : "";
    lines.push(`  ${type} ${id}${did ? `  ${did}` : ""}${payer}`);
  }
  if (more > 0) lines.push(moreLine(more));
  return lines.join("\n");
}

export function renderTagsResult(result: QueryResult): string {
  const lines: string[] = [];
  const { rows, more } = renderRows(result);
  lines.push(chalk.cyan(`Tags: ${clean(result.totalResults)} total, showing ${rows.length}.`));
  if (rows.length === 0) {
    lines.push(chalk.yellow("  No tags matched the filter."));
    return lines.join("\n");
  }
  for (const t of rows) {
    lines.push(
      `  ${clean(t?.tag)}  (${clean(t?.count)} asset(s), ${clean(t?.orders)} order(s))`,
    );
  }
  if (more > 0) lines.push(moreLine(more));
  return lines.join("\n");
}

export function renderOwnersResult(result: QueryResult): string {
  const lines: string[] = [];
  const { rows, more } = renderRows(result);
  lines.push(
    chalk.cyan(`Owners: ${clean(result.totalResults)} total, showing ${rows.length}.`),
  );
  if (rows.length === 0) {
    lines.push(chalk.yellow("  No owners matched the filter."));
    return lines.join("\n");
  }
  for (const o of rows) {
    lines.push(
      `  ${shortAddr(clean(o?.owner))}  (${clean(o?.assets)} asset(s), ${clean(o?.orders)} order(s))`,
    );
  }
  if (more > 0) lines.push(moreLine(more));
  return lines.join("\n");
}

export function renderStatsResult(result: QueryResult): string {
  const lines: string[] = [];
  const { rows, more } = renderRows(result);
  lines.push(
    chalk.cyan(`Stats: ${clean(result.totalResults)} total, showing ${rows.length}.`),
  );
  if (rows.length === 0) {
    lines.push(chalk.yellow("  No stats matched the filter."));
    return lines.join("\n");
  }
  for (const s of rows) {
    lines.push(
      `  chain ${clean(s?.chainId)}: ${clean(s?.count)} asset(s), ${clean(s?.orders)} order(s)`,
    );
  }
  if (more > 0) lines.push(moreLine(more));
  return lines.join("\n");
}

export function renderEscrowEventsResult(result: QueryResult): string {
  const lines: string[] = [];
  const { rows, more } = renderRows(result);
  lines.push(
    chalk.cyan(
      `Escrow events: ${clean(result.totalResults)} total, showing ${rows.length}.`,
    ),
  );
  if (rows.length === 0) {
    lines.push(chalk.yellow("  No escrow events matched the filter."));
    return lines.join("\n");
  }
  for (const e of rows) {
    const parties = e?.payer || e?.payee ? `  ${shortAddr(clean(e?.payer))} → ${shortAddr(clean(e?.payee))}` : "";
    const amount = e?.amount !== undefined ? `  amount ${clean(e?.amount)}` : "";
    lines.push(
      `  ${clean(e?.eventType) || "event"}  chain ${clean(e?.chainId)}  block ${clean(e?.block)}` +
        `${parties}${amount}`,
    );
    lines.push(`     tx ${clean(e?.txHash)}`);
  }
  if (more > 0) lines.push(moreLine(more));
  return lines.join("\n");
}

export function renderAccessListsResult(result: QueryResult): string {
  const lines: string[] = [];
  const { rows, more } = renderRows(result);
  lines.push(
    chalk.cyan(
      `Access lists: ${clean(result.totalResults)} total, showing ${rows.length}.`,
    ),
  );
  if (rows.length === 0) {
    lines.push(chalk.yellow("  No access lists matched the filter."));
    return lines.join("\n");
  }
  for (const a of rows) {
    const label = clean(a?.name) || clean(a?.symbol);
    const users = Array.isArray(a?.users) ? a.users.length : 0;
    lines.push(
      `  ${clean(a?.contractAddress)}${label ? ` (${label})` : ""}` +
        `  chain ${clean(a?.chainId)}  ${users} user(s)`,
    );
  }
  if (more > 0) lines.push(moreLine(more));
  return lines.join("\n");
}
