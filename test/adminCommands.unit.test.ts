import { expect } from "chai";
import fs from "fs";
import os from "os";
import path from "path";
import { Wallet, ZeroAddress } from "ethers";
import { ProviderInstance, NodeStatus } from "@oceanprotocol/lib";
import {
  parseOnOff,
  parsePositiveInt,
  adminStanding,
  requireNodeChain,
  formatNodeError,
  collectFees,
  reindexTx,
  reindexChain,
  indexer,
  adminStopJob,
  setNodeConfig,
  getNodeConfig,
  downloadNodeLogs,
  stopNode,
  setMaintenance,
  getNodeLog,
  getNodeStatus,
} from "../src/adminCommands.js";

// A random wallet used as the "admin" signer. No provider needed — getAddress()
// works without one, and the CLI never signs in these unit tests (the lib calls
// are all stubbed).
const wallet = Wallet.createRandom();
const HTTP_NODE = "http://127.0.0.1:8001";

function makeStatus(overrides: Partial<NodeStatus> = {}): NodeStatus {
  return {
    id: "node-1",
    address: "0xNODEWALLET",
    version: "1.0.0",
    http: true,
    p2p: false,
    provider: [{ chainId: "8996", network: "development" }],
    indexer: [],
    allowedAdmins: { addresses: [wallet.address], accessLists: null },
    maintenance: { enabled: false },
    ...overrides,
  } as unknown as NodeStatus;
}

// Lib-method stubbing: snapshot the originals we touch, replace per test, and
// restore after each.
const PATCHED = [
  "getNodeStatus",
  "collectFees",
  "reindexTx",
  "reindexChain",
  "handleIndexingThread",
  "adminStopJob",
  "getNodeConfig",
  "setNodeConfig",
  "downloadNodeLogs",
  "stopNode",
  "setMaintenance",
  "getNodeLog",
] as const;
const originals: Record<string, any> = {};

// IMPORTANT: every hook below lives INSIDE this wrapping describe. Mocha attaches
// file-scope (top-level) hooks to the ROOT suite, so a top-level `beforeEach` here
// would run before EVERY test in EVERY spec file and re-stub
// `ProviderInstance.getNodeStatus` — leaking the mock into other files that call the
// real method (notably http.test.ts, whose status object would then be `makeStatus()`
// with no `publicKey`). Scoping the hooks keeps the stubbing contained to this file.
describe("adminCommands (unit)", () => {
  // Capture the REAL lib methods ONCE, before any hook has stubbed them.
  before(() => {
    for (const name of PATCHED) {
      originals[name] = (ProviderInstance as any)[name];
    }
  });

  beforeEach(() => {
    // Default: an admin status for the test wallet, so assertLikelyAdmin passes.
    (ProviderInstance as any).getNodeStatus = async () => makeStatus();
  });

  afterEach(() => {
    for (const name of PATCHED) {
      (ProviderInstance as any)[name] = originals[name];
    }
  });

  describe("adminCommands pure helpers", () => {
    it("parseOnOff accepts the documented spellings", () => {
      for (const v of ["on", "true", "1", "enable", "enabled", "ON", "True"]) {
        expect(parseOnOff(v)).to.equal(true);
      }
      for (const v of ["off", "false", "0", "disable", "disabled", "OFF"]) {
        expect(parseOnOff(v)).to.equal(false);
      }
      expect(() => parseOnOff("maybe")).to.throw('Expected "on" or "off"');
      expect(() => parseOnOff(undefined)).to.throw('Expected "on" or "off"');
    });

    it("parsePositiveInt validates integers", () => {
      expect(parsePositiveInt("24", "--last")).to.equal(24);
      for (const v of ["abc", "-1", "1.5", true, ""]) {
        expect(() => parsePositiveInt(v, "x")).to.throw("positive integer");
      }
      expect(() => parsePositiveInt("0", "x")).to.throw("positive integer");
      expect(parsePositiveInt("0", "x", true)).to.equal(0);
    });

    it("adminStanding classifies the caller", () => {
      // present with different casing -> direct
      const upper = makeStatus({
        allowedAdmins: {
          addresses: [wallet.address.toUpperCase()],
          accessLists: null,
        },
      } as any);
      expect(adminStanding(upper, wallet.address)).to.equal("direct");

      // absent + accessLists null -> no
      const none = makeStatus({
        allowedAdmins: { addresses: [], accessLists: null },
      } as any);
      expect(adminStanding(none, wallet.address)).to.equal("no");

      // absent + non-empty per-chain map (the real ocean-node shape) -> maybe
      const mapMaybe = makeStatus({
        allowedAdmins: { addresses: [], accessLists: { "8996": ["0xabc"] } },
      } as any);
      expect(adminStanding(mapMaybe, wallet.address)).to.equal("maybe");

      // absent + non-empty legacy flat array (older node) -> maybe
      const arrMaybe = makeStatus({
        allowedAdmins: { addresses: [], accessLists: ["0xabc"] },
      } as any);
      expect(adminStanding(arrMaybe, wallet.address)).to.equal("maybe");

      // absent + empty per-chain map -> no
      const mapEmpty = makeStatus({
        allowedAdmins: { addresses: [], accessLists: {} },
      } as any);
      expect(adminStanding(mapEmpty, wallet.address)).to.equal("no");

      // absent + per-chain map whose chains are all empty -> no
      const mapEmptyChains = makeStatus({
        allowedAdmins: { addresses: [], accessLists: { "8996": [] } },
      } as any);
      expect(adminStanding(mapEmptyChains, wallet.address)).to.equal("no");

      // absent + empty flat array -> no
      const empty = makeStatus({
        allowedAdmins: { addresses: [], accessLists: [] },
      } as any);
      expect(adminStanding(empty, wallet.address)).to.equal("no");

      // allowedAdmins undefined -> no
      const undef = makeStatus({ allowedAdmins: undefined } as any);
      expect(adminStanding(undef, wallet.address)).to.equal("no");
    });

    it("requireNodeChain passes for a served chain and throws otherwise", () => {
      const status = makeStatus();
      expect(() => requireNodeChain(status, 8996)).to.not.throw();
      expect(() => requireNodeChain(status, 1)).to.throw("Node chains: 8996");
    });

    it("formatNodeError normalizes error shapes", () => {
      expect(formatNodeError(new Error("boom"))).to.equal("boom");
      expect(
        formatNodeError({ message: "P2P command error: X", httpStatus: 400 }),
      ).to.equal("Node replied 400: X");
      expect(
        formatNodeError(
          new Error("the address ... not on the allowed admins list"),
        ),
      ).to.contain("not an admin on the node");
      expect(formatNodeError(new Error('{"error":"bad"}'))).to.equal("bad");
      // httpStatus + admin-list message -> friendly sentence, NOT "Node replied"
      expect(
        formatNodeError({
          message: "not on the allowed admins list",
          httpStatus: 400,
        }),
      ).to.contain("not an admin on the node");
      // non-Error inputs
      expect(formatNodeError("plain string")).to.equal("plain string");
      expect(formatNodeError(undefined)).to.equal("undefined");
    });
  });

  describe("adminCommands lib-call wiring (stubbed)", () => {
    it("collectFees omits tokenAmount when no amount is given", async () => {
      let received: any;
      (ProviderInstance as any).collectFees = async (
        _url: string,
        _signer: any,
        params: any,
      ) => {
        received = params;
        return { tx: "0xdead", message: "ok" };
      };
      await collectFees(HTTP_NODE, wallet as any, {
        chainId: "8996",
        token: ZeroAddress,
        to: wallet.address,
        accept: true,
      });
      expect("tokenAmount" in received).to.equal(false);
    });

    it("collectFees keeps the amount as a string", async () => {
      let received: any;
      (ProviderInstance as any).collectFees = async (
        _url: string,
        _signer: any,
        params: any,
      ) => {
        received = params;
        return { tx: "0xdead", message: "ok" };
      };
      await collectFees(HTTP_NODE, wallet as any, {
        chainId: "8996",
        token: ZeroAddress,
        to: wallet.address,
        amount: "0.5",
        accept: true,
      });
      expect(received.tokenAmount).to.equal("0.5");
    });

    it("collectFees rejects a bad address before any lib call", async () => {
      let called = false;
      (ProviderInstance as any).collectFees = async () => {
        called = true;
        return { tx: "0x", message: "" };
      };
      let threw = false;
      try {
        await collectFees(HTTP_NODE, wallet as any, {
          chainId: "8996",
          token: "0xnotanaddress",
          to: wallet.address,
          accept: true,
        });
      } catch (e: any) {
        threw = true;
        expect(e.message).to.contain("Invalid token address");
      }
      expect(threw).to.equal(true);
      expect(called).to.equal(false);
    });

    it("collectFees (amount omitted = whole balance) refuses non-TTY without --accept, before any transfer", async () => {
      // The riskiest collectFees call: no amount means the node sweeps its ENTIRE
      // balance. A non-TTY run with no --accept must be rejected at the
      // confirmation gate, before ProviderInstance.collectFees is ever reached.
      const original = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
      Object.defineProperty(process.stdin, "isTTY", {
        value: false,
        configurable: true,
      });
      let called = false;
      (ProviderInstance as any).collectFees = async () => {
        called = true;
        return { tx: "0xdead", message: "ok" };
      };
      let threw = false;
      try {
        await collectFees(HTTP_NODE, wallet as any, {
          chainId: "8996",
          token: ZeroAddress,
          to: wallet.address,
          // amount omitted on purpose (whole-balance case); accept omitted too.
        });
      } catch (e: any) {
        threw = true;
        expect(e.message).to.contain("Cannot prompt for confirmation");
      } finally {
        if (original) Object.defineProperty(process.stdin, "isTTY", original);
        else delete (process.stdin as any).isTTY;
      }
      expect(threw).to.equal(true);
      expect(called).to.equal(false);
    });

    it("reindexChain passes undefined / 0 for the block", async () => {
      const blocks: any[] = [];
      (ProviderInstance as any).reindexChain = async (
        _url: string,
        _signer: any,
        _chainId: number,
        block?: number,
      ) => {
        blocks.push(block);
        return {
          command: "reindexChain",
          timestamp: "",
          jobId: "j",
          status: "QUEUED",
          hash: "",
        };
      };
      await reindexChain(HTTP_NODE, wallet as any, {
        chainId: "8996",
        accept: true,
      });
      await reindexChain(HTTP_NODE, wallet as any, {
        chainId: "8996",
        block: "0",
        accept: true,
      });
      expect(blocks[0]).to.equal(undefined);
      expect(blocks[1]).to.equal(0);
    });

    it("reindexTx validates the hash and the chain", async () => {
      (ProviderInstance as any).reindexTx = async () => ({
        command: "reindexTx",
        timestamp: "",
        jobId: "j",
        status: "QUEUED",
        hash: "",
      });
      // bad hash: rejects before the lib call
      let threw = false;
      try {
        await reindexTx(HTTP_NODE, wallet as any, {
          chainId: "8996",
          tx: "0x123",
        });
      } catch (e: any) {
        threw = true;
        expect(e.message).to.contain("Invalid transaction hash");
      }
      expect(threw).to.equal(true);

      // chain not served
      const goodHash = "0x" + "a".repeat(64);
      let threw2 = false;
      try {
        await reindexTx(HTTP_NODE, wallet as any, {
          chainId: "1",
          tx: goodHash,
        });
      } catch (e: any) {
        threw2 = true;
        expect(e.message).to.contain("not served by this node");
      }
      expect(threw2).to.equal(true);
    });

    it("indexer maps start/stop and passes the chain id through", async () => {
      const calls: any[] = [];
      (ProviderInstance as any).handleIndexingThread = async (
        _url: string,
        _signer: any,
        action: string,
        chainId?: number,
      ) => {
        calls.push({ action, chainId });
      };
      await indexer(HTTP_NODE, wallet as any, {
        action: "start",
        chainId: "8996",
      });
      await indexer(HTTP_NODE, wallet as any, { action: "stop", accept: true });
      expect(calls[0]).to.deep.equal({ action: "START_THREAD", chainId: 8996 });
      expect(calls[1]).to.deep.equal({
        action: "STOP_THREAD",
        chainId: undefined,
      });
    });

    it("adminStopJob rejects a jobId without a dash", async () => {
      let called = false;
      (ProviderInstance as any).adminStopJob = async () => {
        called = true;
        return {};
      };
      let threw = false;
      try {
        await adminStopJob(HTTP_NODE, wallet as any, {
          job: "nodash",
          accept: true,
        });
      } catch (e: any) {
        threw = true;
        expect(e.message).to.contain("clusterHash");
      }
      expect(threw).to.equal(true);
      expect(called).to.equal(false);
    });

    it("setNodeConfig strips keys/over and rejects an empty patch", async () => {
      let received: any;
      (ProviderInstance as any).getNodeConfig = async () => ({ existing: 1 });
      (ProviderInstance as any).setNodeConfig = async (
        _url: string,
        _signer: any,
        patch: any,
      ) => {
        received = patch;
        return patch;
      };

      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "admincfg-"));
      const file = path.join(dir, "config.json");
      fs.writeFileSync(
        file,
        JSON.stringify({ keys: { privateKey: "x" }, over: 1, httpPort: 9000 }),
      );
      await setNodeConfig(HTTP_NODE, wallet as any, { file, accept: true });
      expect("keys" in received).to.equal(false);
      expect("over" in received).to.equal(false);
      expect(received.httpPort).to.equal(9000);

      // only keys in the patch -> Nothing to update
      const file2 = path.join(dir, "config2.json");
      fs.writeFileSync(file2, JSON.stringify({ keys: { privateKey: "x" } }));
      let threw = false;
      try {
        await setNodeConfig(HTTP_NODE, wallet as any, {
          file: file2,
          accept: true,
        });
      } catch (e: any) {
        threw = true;
        expect(e.message).to.contain("Nothing to update");
      }
      expect(threw).to.equal(true);
    });

    it("setNodeConfig parses --set key=value entries", async () => {
      let received: any;
      (ProviderInstance as any).getNodeConfig = async () => ({});
      (ProviderInstance as any).setNodeConfig = async (
        _url: string,
        _signer: any,
        patch: any,
      ) => {
        received = patch;
        return patch;
      };
      await setNodeConfig(HTTP_NODE, wallet as any, {
        set: ["a=1", 'b="x"', "c=plain"],
        accept: true,
      });
      expect(received).to.deep.equal({ a: 1, b: "x", c: "plain" });
    });

    it("a confirming command without --accept rejects under non-TTY", async () => {
      // Force non-TTY so the test does not depend on how mocha was launched (an
      // interactive terminal would otherwise open readline and hang).
      const original = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
      Object.defineProperty(process.stdin, "isTTY", {
        value: false,
        configurable: true,
      });
      let called = false;
      (ProviderInstance as any).reindexChain = async () => {
        called = true;
        return {};
      };
      let threw = false;
      try {
        await reindexChain(HTTP_NODE, wallet as any, { chainId: "8996" });
      } catch (e: any) {
        threw = true;
        expect(e.message).to.contain("Cannot prompt for confirmation");
      } finally {
        if (original) Object.defineProperty(process.stdin, "isTTY", original);
        else delete (process.stdin as any).isTTY;
      }
      expect(threw).to.equal(true);
      expect(called).to.equal(false);
    });

    it("a non-admin wallet is rejected before the lib call", async () => {
      (ProviderInstance as any).getNodeStatus = async () =>
        makeStatus({
          allowedAdmins: { addresses: ["0xsomeoneelse"], accessLists: null },
        } as any);
      let called = false;
      (ProviderInstance as any).getNodeConfig = async () => {
        called = true;
        return {};
      };
      let threw = false;
      try {
        await getNodeConfig(HTTP_NODE, wallet as any, {});
      } catch (e: any) {
        threw = true;
        expect(e.message).to.contain("is not an admin on this node");
      }
      expect(threw).to.equal(true);
      expect(called).to.equal(false);
    });

    it("downloadNodeLogs writes, validates, and paginates", async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adminlogs-"));

      // happy path: 2 entries
      (ProviderInstance as any).downloadNodeLogs = async () => [
        { message: "a" },
        { message: "b" },
      ];
      await downloadNodeLogs(HTTP_NODE, wallet as any, { output: dir });
      const written = JSON.parse(
        fs.readFileSync(path.join(dir, "logs.json"), "utf8"),
      );
      expect(written).to.have.length(2);

      // non-array reply -> rejects
      (ProviderInstance as any).downloadNodeLogs = async () => ({ error: "x" });
      let threw = false;
      try {
        await downloadNodeLogs(HTTP_NODE, wallet as any, { output: dir });
      } catch (e: any) {
        threw = true;
        expect(e.message).to.contain("Unexpected reply");
      }
      expect(threw).to.equal(true);

      // last: "abc" -> rejects with a validation message (not a later stub error)
      let threw2 = false;
      try {
        await downloadNodeLogs(HTTP_NODE, wallet as any, {
          output: dir,
          last: "abc",
        });
      } catch (e: any) {
        threw2 = true;
        expect(e.message).to.contain("positive integer");
      }
      expect(threw2).to.equal(true);

      // from without to -> rejects
      let threw3 = false;
      try {
        await downloadNodeLogs(HTTP_NODE, wallet as any, {
          output: dir,
          from: "1",
        });
      } catch (e: any) {
        threw3 = true;
        expect(e.message).to.contain("Both --from and --to");
      }
      expect(threw3).to.equal(true);

      // --all: pages of 2, 2, 1 -> 3 calls, 5 entries
      let callCount = 0;
      const pages = [
        [{ message: "1" }, { message: "2" }],
        [{ message: "3" }, { message: "4" }],
        [{ message: "5" }],
      ];
      (ProviderInstance as any).downloadNodeLogs = async () =>
        pages[callCount++];
      await downloadNodeLogs(HTTP_NODE, wallet as any, {
        output: dir,
        maxLogs: "2",
        all: true,
      });
      expect(callCount).to.equal(3);
      const all = JSON.parse(
        fs.readFileSync(path.join(dir, "logs.json"), "utf8"),
      );
      expect(all).to.have.length(5);
    });

    it("downloadNodeLogs forwards args to the lib and computes the --last window", async function () {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adminlogs2-"));
      let args: any[] = [];
      (ProviderInstance as any).downloadNodeLogs = async (...a: any[]) => {
        args = a;
        return [];
      };
      const before = Date.now();
      await downloadNodeLogs(HTTP_NODE, wallet as any, {
        output: dir,
        last: "2",
        module: "http",
        level: "error",
        page: "3",
      });
      // (nodeUri, signer, fromStr, toStr, max, module, level, page)
      expect(args[0]).to.equal(HTTP_NODE);
      expect(typeof args[2]).to.equal("string");
      expect(typeof args[3]).to.equal("string");
      const from = Number(args[2]);
      const to = Number(args[3]);
      expect(to - from).to.equal(2 * 60 * 60 * 1000);
      expect(to).to.be.at.least(before);
      expect(args[4]).to.equal(100); // default maxLogs
      expect(args[5]).to.equal("http");
      expect(args[6]).to.equal("error");
      expect(args[7]).to.equal(3); // page forwarded as a number
    });

    it("downloadNodeLogs caps maxLogs at 1000 and rejects bad combos", async function () {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adminlogs3-"));
      let max: any;
      (ProviderInstance as any).downloadNodeLogs = async (...a: any[]) => {
        max = a[4];
        return [];
      };
      await downloadNodeLogs(HTTP_NODE, wallet as any, {
        output: dir,
        maxLogs: "99999",
      });
      expect(max).to.equal(1000);

      for (const [opts, msg] of [
        [{ output: dir, all: true, page: "1" }, "--all or --page"],
        [
          { output: dir, last: "1", from: "1", to: "2" },
          "--last or --from/--to",
        ],
        [{ output: dir, from: "5", to: "5" }, "earlier than"],
      ] as any[]) {
        let threw = false;
        try {
          await downloadNodeLogs(HTTP_NODE, wallet as any, opts);
        } catch (e: any) {
          threw = true;
          expect(e.message).to.contain(msg);
        }
        expect(threw, JSON.stringify(opts)).to.equal(true);
      }
    });

    it("setMaintenance parses the state and calls the lib with a real boolean", async function () {
      const calls: any[] = [];
      (ProviderInstance as any).setMaintenance = async (
        _url: string,
        _signer: any,
        enabled: boolean,
      ) => {
        calls.push(enabled);
        return { maintenance: enabled };
      };
      await setMaintenance(HTTP_NODE, wallet as any, { state: "on" });
      await setMaintenance(HTTP_NODE, wallet as any, { state: "off" });
      expect(calls).to.deep.equal([true, false]);

      let threw = false;
      try {
        await setMaintenance(HTTP_NODE, wallet as any, { state: "maybe" });
      } catch (e: any) {
        threw = true;
        expect(e.message).to.contain('Expected "on" or "off"');
      }
      expect(threw).to.equal(true);
    });

    it("getNodeLog requires an id and forwards it", async function () {
      let receivedId: any;
      (ProviderInstance as any).getNodeLog = async (
        _url: string,
        _signer: any,
        id: string,
      ) => {
        receivedId = id;
        return { message: "x" };
      };
      await getNodeLog(HTTP_NODE, wallet as any, { id: "log-42" });
      expect(receivedId).to.equal("log-42");

      let threw = false;
      try {
        await getNodeLog(HTTP_NODE, wallet as any, {});
      } catch (e: any) {
        threw = true;
        expect(e.message).to.contain("log id is required");
      }
      expect(threw).to.equal(true);
    });

    it("reindexTx forwards (url, signer, chainId:number, hash) and reports the job", async function () {
      const args: any[] = [];
      (ProviderInstance as any).reindexTx = async (...a: any[]) => {
        args.push(a);
        return {
          command: "reindexTx",
          timestamp: "",
          jobId: "job-1",
          status: "QUEUED",
          hash: "",
        };
      };
      const hash = "0x" + "b".repeat(64);
      await reindexTx(HTTP_NODE, wallet as any, { chainId: "8996", tx: hash });
      expect(args[0][0]).to.equal(HTTP_NODE);
      expect(args[0][2]).to.equal(8996); // a number, not the "8996" string
      expect(args[0][3]).to.equal(hash);
    });
  });

  describe("setNodeConfig safety branches (stubbed)", () => {
    beforeEach(() => {
      (ProviderInstance as any).getNodeStatus = async () => makeStatus();
    });
    afterEach(() => {
      for (const name of PATCHED) {
        (ProviderInstance as any)[name] = originals[name];
      }
    });

    function stubConfig(received: { patch?: any }) {
      (ProviderInstance as any).getNodeConfig = async () => ({ existing: 1 });
      (ProviderInstance as any).setNodeConfig = async (
        _url: string,
        _signer: any,
        patch: any,
      ) => {
        received.patch = patch;
        return patch;
      };
    }

    it("--allowKeys true sends a real keys object through", async function () {
      const received: { patch?: any } = {};
      stubConfig(received);
      await setNodeConfig(HTTP_NODE, wallet as any, {
        set: ['keys={"privateKey":"0xabc"}'],
        allowKeys: true,
        accept: true,
      });
      expect(received.patch.keys).to.deep.equal({ privateKey: "0xabc" });
    });

    it("refuses a masked (HIDDEN) privateKey even with --allowKeys", async function () {
      const received: { patch?: any } = {};
      stubConfig(received);
      let threw = false;
      try {
        await setNodeConfig(HTTP_NODE, wallet as any, {
          set: ['keys={"privateKey":"0xHIDDEN"}'],
          allowKeys: true,
          accept: true,
        });
      } catch (e: any) {
        threw = true;
        expect(e.message).to.contain("masked placeholder");
      }
      expect(threw).to.equal(true);
      expect(received.patch).to.equal(undefined);
    });

    it("rejects a non-object config file and a --set entry without '='", async function () {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cfgbad-"));
      const arrFile = path.join(dir, "arr.json");
      fs.writeFileSync(arrFile, "[1,2,3]");
      let t1 = false;
      try {
        await setNodeConfig(HTTP_NODE, wallet as any, {
          file: arrFile,
          accept: true,
        });
      } catch (e: any) {
        t1 = true;
        expect(e.message).to.contain("JSON object");
      }
      expect(t1).to.equal(true);

      let t2 = false;
      try {
        await setNodeConfig(HTTP_NODE, wallet as any, {
          set: ["noequals"],
          accept: true,
        });
      } catch (e: any) {
        t2 = true;
        expect(e.message).to.contain("key=value");
      }
      expect(t2).to.equal(true);

      let t3 = false;
      try {
        await setNodeConfig(HTTP_NODE, wallet as any, { accept: true });
      } catch (e: any) {
        t3 = true;
        expect(e.message).to.contain("Provide a config file");
      }
      expect(t3).to.equal(true);
    });

    it("splits a --set value on the first '=' only", async function () {
      const received: { patch?: any } = {};
      stubConfig(received);
      await setNodeConfig(HTTP_NODE, wallet as any, {
        set: ["url=http://a?x=1&y=2"],
        accept: true,
      });
      expect(received.patch.url).to.equal("http://a?x=1&y=2");
    });

    it("does not call the lib when the user declines", async function () {
      const original = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
      // TTY present but no --accept: confirmOrAbort would prompt. Force non-TTY so
      // it throws instead of hanging — and assert the lib was never called.
      Object.defineProperty(process.stdin, "isTTY", {
        value: false,
        configurable: true,
      });
      const received: { patch?: any } = {};
      stubConfig(received);
      let threw = false;
      try {
        await setNodeConfig(HTTP_NODE, wallet as any, { set: ["a=1"] });
      } catch {
        threw = true;
      } finally {
        if (original) Object.defineProperty(process.stdin, "isTTY", original);
        else delete (process.stdin as any).isTTY;
      }
      expect(threw).to.equal(true);
      expect(received.patch).to.equal(undefined);
    });
  });

  describe("non-admin is rejected before any lib call (stubbed)", () => {
    beforeEach(() => {
      // Status that does NOT list the test wallet and has no access list.
      (ProviderInstance as any).getNodeStatus = async () =>
        makeStatus({
          allowedAdmins: { addresses: ["0xsomeoneelse"], accessLists: null },
        } as any);
    });
    afterEach(() => {
      for (const name of PATCHED) {
        (ProviderInstance as any)[name] = originals[name];
      }
    });

    const cases: Array<[string, (called: { hit: boolean }) => Promise<any>]> = [
      [
        "setMaintenance",
        async (c) => {
          (ProviderInstance as any).setMaintenance = async () => {
            c.hit = true;
            return { maintenance: true };
          };
          return setMaintenance(HTTP_NODE, wallet as any, { state: "on" });
        },
      ],
      [
        "reindexTx",
        async (c) => {
          (ProviderInstance as any).reindexTx = async () => {
            c.hit = true;
            return {};
          };
          return reindexTx(HTTP_NODE, wallet as any, {
            chainId: "8996",
            tx: "0x" + "a".repeat(64),
          });
        },
      ],
      [
        "collectFees",
        async (c) => {
          (ProviderInstance as any).collectFees = async () => {
            c.hit = true;
            return { tx: "0x", message: "" };
          };
          return collectFees(HTTP_NODE, wallet as any, {
            chainId: "8996",
            token: ZeroAddress,
            to: wallet.address,
            accept: true,
          });
        },
      ],
      [
        "getNodeLog",
        async (c) => {
          (ProviderInstance as any).getNodeLog = async () => {
            c.hit = true;
            return {};
          };
          return getNodeLog(HTTP_NODE, wallet as any, { id: "x" });
        },
      ],
    ];

    for (const [name, run] of cases) {
      it(`${name} throws "not an admin" and skips the lib`, async function () {
        const called = { hit: false };
        let threw = false;
        try {
          await run(called);
        } catch (e: any) {
          threw = true;
          expect(e.message).to.contain("is not an admin on this node");
        }
        expect(threw, name).to.equal(true);
        expect(called.hit, name).to.equal(false);
      });
    }
  });

  describe("getNodeStatus output formatting (stubbed)", () => {
    afterEach(() => {
      for (const name of PATCHED) {
        (ProviderInstance as any)[name] = originals[name];
      }
    });

    it("does not throw for maintenance undefined / enabled / disabled", async function () {
      for (const maintenance of [
        undefined,
        { enabled: true },
        { enabled: false },
      ]) {
        (ProviderInstance as any).getNodeStatus = async () =>
          makeStatus({ maintenance } as any);
        // Should complete without throwing regardless of maintenance shape.
        const s = await getNodeStatus(HTTP_NODE, wallet as any, {});
        expect(s).to.be.an("object");
      }
    });
  });

  describe("stopNode error handling (stubbed)", () => {
    afterEach(() => {
      for (const name of PATCHED) {
        (ProviderInstance as any)[name] = originals[name];
      }
    });

    it("calls the lib once on success (with --accept)", async function () {
      let calls = 0;
      (ProviderInstance as any).stopNode = async () => {
        calls++;
      };
      await stopNode(HTTP_NODE, wallet as any, { accept: true });
      expect(calls).to.equal(1);
    });

    it("rethrows an HTTP error (numeric httpStatus)", async function () {
      (ProviderInstance as any).stopNode = async () => {
        throw { httpStatus: 500, message: "boom" };
      };
      let threw = false;
      try {
        await stopNode(HTTP_NODE, wallet as any, { accept: true });
      } catch (e: any) {
        threw = true;
        expect(e.message).to.contain("stopNode failed");
      }
      expect(threw).to.equal(true);
    });

    it("rethrows an admin rejection (never masked as 'already stopped')", async function () {
      (ProviderInstance as any).stopNode = async () => {
        throw new Error(
          "P2P command error: ... not on the allowed admins list ...",
        );
      };
      let threw = false;
      try {
        await stopNode(HTTP_NODE, wallet as any, { accept: true });
      } catch (e: any) {
        threw = true;
        expect(e.message).to.contain("stopNode failed");
        expect(e.message).to.contain("not an admin");
      }
      expect(threw).to.equal(true);
    });

    it("swallows a transport error with no httpStatus (likely already stopped)", async function () {
      (ProviderInstance as any).stopNode = async () => {
        throw new Error("socket hang up");
      };
      // Must NOT throw: this is the documented P2P "already down" path.
      await stopNode(HTTP_NODE, wallet as any, { accept: true });
    });

    it("does not call the lib when declined under non-TTY", async function () {
      const original = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
      Object.defineProperty(process.stdin, "isTTY", {
        value: false,
        configurable: true,
      });
      let calls = 0;
      (ProviderInstance as any).stopNode = async () => {
        calls++;
      };
      let threw = false;
      try {
        await stopNode(HTTP_NODE, wallet as any, {});
      } catch {
        threw = true;
      } finally {
        if (original) Object.defineProperty(process.stdin, "isTTY", original);
        else delete (process.stdin as any).isTTY;
      }
      expect(threw).to.equal(true);
      expect(calls).to.equal(0);
    });
  });
});
