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
import { renderNodeStatus, renderNodeLog } from "../src/renderers/admin.js";
import type { NodeStatus } from "@oceanprotocol/lib";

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
