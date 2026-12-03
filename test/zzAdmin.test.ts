import { expect } from "chai";
import fs from "fs";
import os from "os";
import path from "path";
import { JsonRpcProvider, ethers } from "ethers";
import { runCommandAs } from "./util.js";

// Named zzAdmin so the test/**/*.test.ts glob runs it LAST: it toggles node
// state (maintenance, indexer), and with mocha `bail` a failure here must not
// poison earlier, read-only flows.
//
// Requires a running Barge stack with an Ocean Node. NODE_URL comes from the
// environment (CI sets the HTTP URL or the node peer id); RPC is the local chain.

// Barge ALLOWED_ADMINS key (barge/compose-files/node.yml). Its address
// 0xe2DD09d719Da89e5a3D0F2549c7E24566e947260 is the node's configured admin.
const ADMIN_KEY =
  "0xc594c6e5def4bab63ac29eed19a134c130388f74f019bc74b8f4389df2837a58";
// A non-admin Barge key (used in setup.test.ts).
const NON_ADMIN_KEY =
  "0x1d751ded5a32226054cd2e71261039b65afb9ee1c746d055dd699b1150a5befc";
// A second funded Barge key, used only to derive a destination address.
const SECOND_KEY =
  "0xef4b441145c1d0f3b4bc6d61d29f5c6e502359481152f869247c7a4244d45209";

const RPC = "http://127.0.0.1:8545";

describe("Ocean CLI Admin commands (zz, needs Barge)", function () {
  this.timeout(120000);

  let tmpDir: string;
  const secondAddress = new ethers.Wallet(SECOND_KEY).address;

  before(function () {
    process.env.AVOID_LOOP_RUN = "true";
    process.env.RPC = RPC;
    process.env.NODE_URL = process.env.NODE_URL || "http://127.0.0.1:8001";
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "oceanadmin-"));
  });

  after(async function () {
    // Best-effort: leave the shared node as we found it.
    try {
      await runCommandAs(ADMIN_KEY, "npm run cli -- setMaintenance off");
    } catch {
      /* ignore */
    }
    try {
      await runCommandAs(ADMIN_KEY, "npm run cli -- indexer start 8996");
    } catch {
      /* ignore */
    }
  });

  it("getNodeStatus shows the admin line and maintenance", async function () {
    const out = await runCommandAs(ADMIN_KEY, "npm run cli -- getNodeStatus");
    expect(out).to.match(/maintenance:/i);
    // The "you (<address>): admin" line is the point of the test — a plain "admin"
    // substring check would pass on the "Admins:" label alone. The renderer abbreviates
    // the address (e.g. 0xe2DD…7260), so match that form, not the full 40 hex chars.
    expect(out).to.match(/you \(0x[0-9a-fA-F]{2,}[^)]*\): admin/i);
  });

  it("getNodeStatus --detailed exits 0", async function () {
    const out = await runCommandAs(
      ADMIN_KEY,
      "npm run cli -- getNodeStatus --detailed",
    );
    // The renderer prints "Node <peer id>" (no colon label).
    expect(out).to.match(/Node \S/);
  });

  it("downloadNodeLogs writes a JSON array", async function () {
    await runCommandAs(
      ADMIN_KEY,
      `npm run cli -- downloadNodeLogs ${tmpDir} 1`,
    );
    const file = path.join(tmpDir, "logs.json");
    expect(fs.existsSync(file)).to.equal(true);
    expect(Array.isArray(JSON.parse(fs.readFileSync(file, "utf8")))).to.equal(
      true,
    );
  });

  it("setMaintenance toggles and is reflected in status", async function () {
    const on = await runCommandAs(
      ADMIN_KEY,
      "npm run cli -- setMaintenance on",
    );
    expect(on).to.contain("ENABLED");
    const status = await runCommandAs(
      ADMIN_KEY,
      "npm run cli -- getNodeStatus",
    );
    expect(status).to.contain("ENABLED");
    const off = await runCommandAs(
      ADMIN_KEY,
      "npm run cli -- setMaintenance off",
    );
    expect(off).to.contain("disabled");
  });

  it("getNodeConfig writes a config with a keys property", async function () {
    const file = path.join(tmpDir, "config.json");
    await runCommandAs(ADMIN_KEY, `npm run cli -- getNodeConfig ${file}`);
    const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(cfg).to.be.an("object");
    expect(cfg).to.have.property("keys");
  });

  it("reindexTx queues a reindex for a real tx", async function () {
    const provider = new JsonRpcProvider(RPC);
    const latest = await provider.getBlockNumber();
    let hash: string | undefined;
    for (let b = latest; b >= 0 && b > latest - 200; b--) {
      const block = await provider.getBlock(b);
      if (block && block.transactions.length > 0) {
        hash = block.transactions[0];
        break;
      }
    }
    if (!hash) this.skip();
    const out = await runCommandAs(
      ADMIN_KEY,
      `npm run cli -- reindexTx 8996 ${hash}`,
    );
    expect(out).to.contain("Reindex queued");
  });

  it("indexer stop/start works per chain", async function () {
    const stop = await runCommandAs(
      ADMIN_KEY,
      "npm run cli -- indexer stop 8996 --accept true",
    );
    expect(stop).to.contain("stop requested");
    const start = await runCommandAs(
      ADMIN_KEY,
      "npm run cli -- indexer start 8996",
    );
    expect(start).to.contain("start requested");
  });

  it("collectFees sweeps a small native amount", async function () {
    try {
      const out = await runCommandAs(
        ADMIN_KEY,
        `npm run cli -- collectFees 8996 0x0000000000000000000000000000000000000000 ${secondAddress} 0.0001 --accept true`,
      );
      expect(out).to.contain("Transaction: 0x");
    } catch (error: any) {
      // No / low native balance on the node wallet is not a CLI failure — skip
      // rather than fail (which, under mocha `bail`, would abort the suite). Match
      // only a specific insufficient-funds error: a bare "balance" would swallow
      // balance-lookup RPC errors, and a bare "insufficient" would swallow e.g.
      // "insufficient permissions" — both real failures we must surface.
      const stderr = (error.stderr || "").toLowerCase();
      if (
        stderr.includes("amount too high") ||
        stderr.includes("insufficient funds")
      ) {
        this.skip();
      } else {
        throw error;
      }
    }
  });

  it("a non-admin wallet is rejected", async function () {
    let threw = false;
    try {
      await runCommandAs(NON_ADMIN_KEY, "npm run cli -- getNodeConfig");
    } catch (error: any) {
      threw = true;
      expect(error.stderr || "").to.contain("is not an admin on this node");
    }
    expect(threw).to.equal(true);
  });

  it("stopNode without --accept refuses under non-TTY", async function () {
    let threw = false;
    try {
      await runCommandAs(ADMIN_KEY, "npm run cli -- stopNode");
    } catch (error: any) {
      threw = true;
      expect(error.stderr || "").to.contain("Cannot prompt for confirmation");
    }
    expect(threw).to.equal(true);
  });
});
