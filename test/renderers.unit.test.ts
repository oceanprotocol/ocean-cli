import { expect } from "chai";
import type { ComputeJob } from "@oceanprotocol/lib";
import {
  clean,
  shortAddr,
  formatTimestamp,
  formatBytes,
  formatDuration,
} from "../src/renderers/format.js";
import { renderDDO, renderComputeJobs } from "../src/renderers/asset.js";
import {
  renderNodeStatus,
  renderNodeLog,
  renderNodeConfig,
} from "../src/renderers/admin.js";
import { renderComputeEnvironments } from "../src/renderers/compute.js";
import type {
  NodeStatus,
  ComputeEnvironment,
} from "@oceanprotocol/lib";

// An ESC byte is the head of an ANSI control sequence; a node-supplied field carrying one
// could rewrite earlier terminal lines (e.g. spoof an admin/job status). The human
// renderers must strip it. These are pure (no infra). JSON mode is unaffected (not tested
// here) because JSON.stringify escapes control characters.
const ESC = "\u001b";
const EVIL = `${ESC}[31mSPOOFED`;

// Assert no raw ESC survived. (Legitimate "\n" line joins are fine — only ESC is the
// injection head we defend against.)
function noEsc(s: string): void {
  expect(s).to.not.contain(ESC);
}

describe("renderers — terminal-injection defense (clean)", function () {
  it("clean() strips C0/C1 control characters", function () {
    expect(clean(`a${ESC}b`)).to.equal("ab");
    expect(clean("x\u0007y\u009fz")).to.equal("xyz");
  });

  it("shortAddr cleans both the short and the sliced (long) path", function () {
    noEsc(shortAddr(`0x${ESC}`)); // short (<=13): returned without the ESC
    noEsc(shortAddr(`0x${ESC}abcdefghijklmnopqrstuvwxyz1234`)); // long: sliced + cleaned
  });

  it("formatTimestamp cleans the invalid-date fallback", function () {
    noEsc(formatTimestamp(`not-a-date${EVIL}`));
    // A valid epoch still formats to a clean ISO string.
    expect(formatTimestamp(1700000000)).to.match(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("formatBytes / formatDuration clean their non-finite fallbacks", function () {
    noEsc(formatBytes(`x${EVIL}` as unknown as number));
    noEsc(formatDuration(`x${EVIL}` as unknown as number));
  });

  it("renderDDO cleans id, version and chainId", function () {
    const out = renderDDO({
      id: `did:op:${EVIL}`,
      version: `5.0.0${EVIL}`,
      chainId: `8996${EVIL}`,
      metadata: { name: `name${EVIL}` },
    });
    noEsc(out);
  });

  it("renderDDO coerces/cleans a malformed stats.orders value", function () {
    // A string orders value would make `+` concatenate and carry raw text into the total.
    const out = renderDDO({
      id: "did:op:1",
      metadata: { name: "x" },
      indexedMetadata: { stats: [{ orders: `5${EVIL}` }, { orders: 2 }] },
    });
    noEsc(out);
    // Non-numeric part is dropped (NaN -> 0); the clean numeric entry still counts.
    expect(out).to.contain("orders 2");
  });

  it("renderComputeJobs cleans terminationDetails.exitCode", function () {
    const job = {
      jobId: "j",
      status: 70,
      statusText: "done",
      owner: "0xowner",
      terminationDetails: { exitCode: `137${EVIL}` },
    } as unknown as ComputeJob;
    noEsc(renderComputeJobs([job]));
  });

  it("renderComputeJobs cleans jobId, status, owner, agreement and DIDs", function () {
    const job = {
      jobId: `job${EVIL}`,
      status: `70${EVIL}`,
      statusText: `running${EVIL}`,
      owner: `0xowner${EVIL}abcdefghijklmnop`,
      agreementId: `0xagr${EVIL}abcdefghijklmnop`,
      dateCreated: `bad${EVIL}`,
      inputDID: [`did:op:in${EVIL}`],
      algoDID: `did:op:algo${EVIL}`,
    } as unknown as ComputeJob;
    noEsc(renderComputeJobs([job]));
  });

  it("renderNodeStatus --detailed cleans every remote field", function () {
    const status = {
      id: `node${EVIL}`,
      version: `1.0${EVIL}`,
      address: "0xabc",
      friendlyName: `name${EVIL}`,
      allowedAdmins: { addresses: [`0xadmin${EVIL}`] },
      provider: [{ chainId: 8996, network: `barge${EVIL}` }],
      platform: {
        cpus: 4,
        loadavg: [0.1],
        freemem: 1024,
        totalmem: 2048,
        platform: `linux${EVIL}`,
        arch: `x64${EVIL}`,
        node: `v24${EVIL}`,
        machine: `x86${EVIL}`,
      },
      supportedStorage: { [`ipfs${EVIL}`]: true },
      escrowAddress: { [`8996${EVIL}`]: `0xescrow${EVIL}longenoughaddress` },
      subsidyProviders: { [`8996${EVIL}`]: ["p"] },
      authTokenPolicy: {
        maxTokenLifetime: 60,
        crossNode: `yes${EVIL}`,
        revocationFallback: `strategy${EVIL}`,
      },
      c2dClusters: [
        {
          type: `k8s${EVIL}`,
          hash: `0xhash${EVIL}`,
          environments: [
            {
              id: `env${EVIL}`,
              runningJobs: 0,
              resources: [
                { type: `cpu${EVIL}`, total: `4${EVIL}` },
                { id: "gpu", total: 1, kind: `nvidia${EVIL}` },
              ],
            },
          ],
        },
      ],
      maintenance: { enabled: false },
    } as unknown as NodeStatus;
    noEsc(
      renderNodeStatus(status, {
        detailed: true,
        address: "0xabc",
        standing: "no",
      }),
    );
  });

  it("renderNodeStatus sanitizes numeric fields sent as control-char strings", function () {
    // The HTTP status schema types these as numbers, but the response isn't validated at
    // runtime, so a malicious node can send strings with ESC sequences.
    const status = {
      id: "node",
      version: "1",
      address: "0xabc",
      provider: [{ chainId: `8996${EVIL}`, network: "barge" }],
      indexer: [{ chainId: `8996${EVIL}`, block: `100${EVIL}` }],
      platform: {
        cpus: `4${EVIL}`,
        loadavg: [`0.5${EVIL}` as unknown as number],
        freemem: 1024,
        totalmem: 2048,
        platform: "linux",
        arch: "x64",
        node: "v24",
        machine: "x86",
      },
      c2dClusters: [
        {
          type: "k8s",
          hash: "0xhash",
          environments: [
            { id: "env", runningJobs: `3${EVIL}`, resources: [] },
          ],
        },
      ],
      maintenance: {
        enabled: true,
        runningComputeJobs: `2${EVIL}`,
        runningServices: `1${EVIL}`,
      },
    } as unknown as NodeStatus;
    noEsc(
      renderNodeStatus(status, {
        detailed: true,
        address: "0xabc",
        standing: "no",
      }),
    );
  });

  it("renderNodeLog cleans level, timestamp, module and message", function () {
    noEsc(
      renderNodeLog({
        id: `log${EVIL}`,
        level: `error${EVIL}`,
        timestamp: `2026-01-01${EVIL}`,
        moduleName: `indexer${EVIL}`,
        message: `boom${EVIL}`,
      }),
    );
  });
});

// Broad fuzz-style sweep: for each renderer, poison EVERY node-supplied leaf (strings and
// numeric-typed fields) with a variety of control-character payloads, render, and assert
// the output contains no forbidden control character. The renderers build structure with
// "\n" (0x0a) only, and clean() strips "\t" from values too, so the sole control char
// allowed in the output is the newline — anything else means a field reached the terminal
// unsanitized. This is the guard that keeps new raw interpolations from slipping in.
describe("renderers — broad control-character fuzz", function () {
  // ESC (C0), CSI (C1), BEL, DEL, NUL, and an ESC mid-text with a cursor-clear sequence.
  const PAYLOADS = ["\u001b[2J", "\u009b6n", "\u0007", "\u007f", "\u0000", "a\u001b[1Gb"];

  // Every control char except newline (0x0a) is forbidden in rendered human output.
  // eslint-disable-next-line no-control-regex
  const FORBIDDEN = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/;
  function assertSanitized(label: string, out: string, p: string): void {
    const m = out.match(FORBIDDEN);
    expect(
      m,
      `${label}: unsanitized control char U+${(m?.[0].codePointAt(0) ?? 0)
        .toString(16)
        .padStart(4, "0")} survived payload ${JSON.stringify(p)}`,
    ).to.equal(null);
  }

  for (const p of PAYLOADS) {
    it(`sanitizes every renderer for payload ${JSON.stringify(p)}`, function () {
      // asset: renderDDO
      assertSanitized(
        "renderDDO",
        renderDDO({
          id: `did${p}`,
          version: `5${p}`,
          chainId: `8996${p}`,
          nftAddress: `0xnft${p}0000000000000000`,
          metadata: {
            name: `n${p}`,
            type: `t${p}`,
            author: `a${p}`,
            created: `bad${p}`,
            updated: `bad${p}`,
            tags: [`tag${p}`],
            description: `d${p}`,
          },
          indexedMetadata: {
            nft: { owner: `0xown${p}0000000000000000`, name: `nn${p}`, symbol: `sy${p}` },
            stats: [{ orders: `5${p}` }],
          },
          services: [
            {
              type: `compute${p}`,
              id: `svc${p}`,
              timeout: 3600,
              datatokenAddress: `0xdt${p}0000000000000000`,
              serviceEndpoint: `http://x${p}`,
              files: "enc",
              compute: {
                allowRawAlgorithm: true,
                allowNetworkAccess: true,
                publisherTrustedAlgorithms: [1],
                publisherTrustedAlgorithmPublishers: [1],
              },
            },
          ],
        }),
        p,
      );

      // asset: renderComputeJobs
      assertSanitized(
        "renderComputeJobs",
        renderComputeJobs([
          {
            jobId: `j${p}`,
            status: `70${p}`,
            statusText: `run${p}`,
            owner: `0xo${p}0000000000000000`,
            dateCreated: `bad${p}`,
            dateFinished: `bad${p}`,
            expireTimestamp: `bad${p}`,
            agreementId: `0xagr${p}0000000000000000`,
            inputDID: [`did:in${p}`],
            algoDID: `did:algo${p}`,
            terminationDetails: { exitCode: `137${p}` },
            results: [{ filename: `f${p}`, filesize: 1024, type: `ty${p}` }],
          },
        ] as unknown as ComputeJob[]),
        p,
      );

      // admin: renderNodeStatus (detailed)
      assertSanitized(
        "renderNodeStatus",
        renderNodeStatus(
          {
            id: `node${p}`,
            version: `1${p}`,
            address: `0xabc`,
            friendlyName: `fn${p}`,
            allowedAdmins: { addresses: [`0xadmin${p}`] },
            provider: [{ chainId: `8996${p}`, network: `net${p}` }],
            indexer: [{ chainId: `8996${p}`, block: `100${p}` }],
            uptime: 123,
            platform: {
              cpus: `4${p}`,
              loadavg: [`0.5${p}` as unknown as number],
              freemem: 1024,
              totalmem: 2048,
              platform: `linux${p}`,
              arch: `x64${p}`,
              node: `v24${p}`,
              machine: `x86${p}`,
            },
            supportedStorage: { [`ipfs${p}`]: true },
            escrowAddress: { [`8996${p}`]: `0xesc${p}0000000000000000` },
            subsidyProviders: { [`8996${p}`]: ["x"] },
            claimDurationTimeout: 60,
            authTokenPolicy: {
              maxTokenLifetime: 60,
              crossNode: `yes${p}`,
              revocationFallback: `strat${p}`,
            },
            c2dClusters: [
              {
                type: `k8s${p}`,
                hash: `0xhash${p}`,
                environments: [
                  {
                    id: `env${p}`,
                    runningJobs: `3${p}`,
                    resources: [
                      { type: `cpu${p}`, total: `4${p}` },
                      { id: "gpu", total: 1, kind: `nv${p}` },
                    ],
                  },
                ],
              },
            ],
            maintenance: {
              enabled: true,
              runningComputeJobs: `2${p}`,
              runningServices: `1${p}`,
              latestExpectedEndTime: `soon${p}`,
            },
          } as unknown as NodeStatus,
          { detailed: true, address: "0xabc", standing: "no" },
        ),
        p,
      );

      // admin: renderNodeLog
      assertSanitized(
        "renderNodeLog",
        renderNodeLog({
          id: `log${p}`,
          level: `error${p}`,
          timestamp: `2026${p}`,
          moduleName: `mod${p}`,
          message: `msg${p}`,
        }),
        p,
      );

      // admin: renderNodeConfig (masked; keys + non-secret values must still be clean)
      assertSanitized(
        "renderNodeConfig",
        renderNodeConfig({ [`httpPort${p}`]: `8000${p}`, [`privateKey${p}`]: `secret${p}` }),
        p,
      );

      // compute: renderComputeEnvironments
      assertSanitized(
        "renderComputeEnvironments",
        renderComputeEnvironments(
          [
            {
              id: `env${p}`,
              description: `desc${p}`,
              consumerAddress: `0xc${p}0000000000000000`,
              platform: { os: `linux${p}`, architecture: `x64${p}` },
              features: { computeJobs: true, services: true, secureTls: true },
              runningJobs: `3${p}`,
              queuedJobs: `1${p}`,
              maxJobs: `10${p}`,
              runningfreeJobs: `0${p}`,
              free: { maxJobs: `2${p}`, resources: [{ id: "cpu" }] },
              minJobDuration: 60,
              maxJobDuration: 3600,
              minServiceDuration: 60,
              maxServiceDuration: 3600,
              storageExpiry: 86400,
              resources: [
                {
                  id: `cpu${p}`,
                  type: `cpu${p}`,
                  total: `4${p}`,
                  max: `8${p}`,
                  inUse: `1${p}`,
                  description: `rd${p}`,
                  kind: `k${p}`,
                },
              ],
              fees: {
                [`8996${p}`]: [
                  {
                    feeToken: `0xtok${p}0000000000000000`,
                    prices: [{ id: `cpu${p}`, price: `0.5${p}` }],
                  },
                ],
              },
              serviceOnDemand: {
                nodeHost: `host${p}`,
                hostPortRange: [1, 2],
                usedHostPorts: [1],
                maxPortsPerService: 5,
              },
              access: { addresses: [`0xa${p}`], accessLists: {} },
            } as unknown as ComputeEnvironment,
          ],
          `http://node${p}`,
          new Map([[`0xtok${p}0000000000000000`.toLowerCase(), `SYM${p}`]]),
        ),
        p,
      );
    });
  }
});
