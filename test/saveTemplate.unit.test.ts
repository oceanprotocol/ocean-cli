import { expect } from "chai";
import fs from "fs";
import os from "os";
import path from "path";
import { Wallet } from "ethers";
import { ProviderInstance } from "@oceanprotocol/lib";
import { Commands } from "../src/commands.js";

// Offline test of Commands.saveTemplate: it needs a node and the filesystem, so the node calls
// (ProviderInstance.getServiceTemplates / getComputeEnvironments) are stubbed and everything else
// runs for real against a tmp dir. This covers the security-relevant file behaviour the pure
// helpers cannot: 0600 mode (new and on --force), the Dockerfile sibling, overwrite refusal, and
// reference mode. No network, no RPC, no Barge.

const TOKEN = "0x0000000000000000000000000000000000000001";
// Well-known Barge test key; used only to make an offline Wallet (no provider needed here).
const PK = "0x1d751ded5a32226054cd2e71261039b65afb9ee1c746d055dd699b1150a5befc";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const env: any = {
  id: "envA",
  consumerAddress: "0x0000000000000000000000000000000000000002",
  runningJobs: 0,
  // Open access (no `access` field) so resolveEnvAccess needs no on-chain read.
  resources: [
    { id: "cpu", type: "cpu", total: 8, min: 1, max: 8, inUse: 0 },
    { id: "ram", type: "ram", total: 16, min: 1, max: 16, inUse: 0 },
  ],
  fees: {
    "8996": [
      {
        feeToken: TOKEN,
        prices: [
          { id: "cpu", price: 1 },
          { id: "ram", price: 0 },
        ],
      },
    ],
  },
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const web: any = {
  id: "web",
  image: "nginx",
  tag: "alpine",
  exposedPorts: [8080],
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const built: any = {
  id: "built",
  image: "my",
  dockerfile: "FROM alpine\n",
  exposedPorts: [80],
};

const mode = (p: string) => fs.statSync(p).mode & 0o777;
// POSIX mode bits are not meaningful on Windows; assert 0600 only where they are.
const isPosix = process.platform !== "win32";
const expectMode0600 = (p: string) => {
  if (isPosix) expect(mode(p)).to.equal(0o600);
};

describe("Commands.saveTemplate (offline, stubbed node)", function () {
  this.timeout(20000);
  let tmpDir: string;
  let commands: Commands;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const orig: any = {};
  let templates = [web, built];

  before(() => {
    orig.NODE_URL = process.env.NODE_URL;
    process.env.NODE_URL = "http://127.0.0.1:1";
    orig.getServiceTemplates = ProviderInstance.getServiceTemplates;
    orig.getComputeEnvironments = ProviderInstance.getComputeEnvironments;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (ProviderInstance as any).getServiceTemplates = async () => templates;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (ProviderInstance as any).getComputeEnvironments = async () => [env];
    commands = new Commands(new Wallet(PK), 8996);
  });

  after(() => {
    ProviderInstance.getServiceTemplates = orig.getServiceTemplates;
    ProviderInstance.getComputeEnvironments = orig.getComputeEnvironments;
    if (orig.NODE_URL === undefined) delete process.env.NODE_URL;
    else process.env.NODE_URL = orig.NODE_URL;
  });

  beforeEach(() => {
    templates = [web, built];
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocean-cli-save-"));
  });
  afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  it("writes a self-contained spec with mode 0600", async () => {
    const out = path.join(tmpDir, "web.service.json");
    await commands.saveTemplate({
      templateId: "web",
      outPath: out,
      chainId: 8996,
    });
    expect(fs.existsSync(out)).to.equal(true);
    expectMode0600(out);
    const spec = JSON.parse(fs.readFileSync(out, "utf8"));
    expect(spec.image).to.equal("nginx");
    expect(spec.tag).to.equal("alpine");
    expect(spec).to.not.have.property("template");
  });

  it("re-tightens mode to 0600 when overwriting with force", async () => {
    const out = path.join(tmpDir, "web.service.json");
    fs.writeFileSync(out, "{}", { mode: 0o644 });
    if (isPosix) fs.chmodSync(out, 0o644);
    await commands.saveTemplate({
      templateId: "web",
      outPath: out,
      chainId: 8996,
      force: true,
    });
    expectMode0600(out);
  });

  it("writes the Dockerfile sibling with mode 0600 and refuses to overwrite it", async () => {
    const out = path.join(tmpDir, "built.service.json");
    // The sibling name strips only the ".json" suffix: built.service.json -> built.service.Dockerfile.
    const dockerfile = path.join(tmpDir, "built.service.Dockerfile");
    await commands.saveTemplate({
      templateId: "built",
      outPath: out,
      chainId: 8996,
    });
    expect(fs.existsSync(dockerfile)).to.equal(true);
    expectMode0600(dockerfile);
    const spec = JSON.parse(fs.readFileSync(out, "utf8"));
    expect(spec.dockerfile).to.equal("./built.service.Dockerfile");

    // A pre-existing Dockerfile without --force must be refused.
    let refused = "";
    try {
      await commands.saveTemplate({
        templateId: "built",
        outPath: out,
        chainId: 8996,
        force: false,
      });
    } catch (e) {
      refused = (e as Error).message;
    }
    expect(refused).to.contain("already exists");
  });

  it("writes a reference spec with --reference (no image/ports copied)", async () => {
    const out = path.join(tmpDir, "web.service.json");
    await commands.saveTemplate({
      templateId: "web",
      outPath: out,
      chainId: 8996,
      reference: true,
    });
    const spec = JSON.parse(fs.readFileSync(out, "utf8"));
    expect(spec.template).to.equal("web");
    expect(spec).to.not.have.property("image");
    expect(spec).to.not.have.property("ports");
    expectMode0600(out);
  });

  it("refuses atomically if the destination appears after the existence check (no truncation)", async () => {
    const out = path.join(tmpDir, "web.service.json");
    fs.writeFileSync(out, "PRE-EXISTING", { mode: 0o600 });
    // Simulate the TOCTOU window: force the early existence check to see nothing, while the file
    // is actually present when the atomic publish runs. The link-based publish must refuse to
    // overwrite, not truncate the existing file.
    const origExists = fs.existsSync;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (fs as any).existsSync = () => false;
    let refused = "";
    try {
      await commands.saveTemplate({
        templateId: "web",
        outPath: out,
        chainId: 8996,
      });
    } catch (e) {
      refused = (e as Error).message;
    } finally {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (fs as any).existsSync = origExists;
    }
    expect(refused).to.contain("already exists");
    expect(fs.readFileSync(out, "utf8")).to.equal("PRE-EXISTING");
  });

  it("does not delete a Dockerfile a competing process swapped in when JSON publish fails", async () => {
    const out = path.join(tmpDir, "built.service.json");
    const dockerfile = path.join(tmpDir, "built.service.Dockerfile");
    // Wrap writePrivateFile: let the Dockerfile write through, then when the JSON is published,
    // simulate a competing process replacing the Dockerfile (new inode) and the JSON publish
    // failing. Cleanup must not delete the competing file.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const orig = (commands as any).writePrivateFile.bind(commands);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (commands as any).writePrivateFile = (
      dest: string,
      content: string,
      force: boolean,
    ) => {
      if (dest === out) {
        fs.rmSync(dockerfile, { force: true });
        fs.writeFileSync(dockerfile, "COMPETING", { mode: 0o600 });
        throw new Error("simulated JSON publish failure");
      }
      return orig(dest, content, force);
    };
    let threw = false;
    try {
      await commands.saveTemplate({
        templateId: "built",
        outPath: out,
        chainId: 8996,
      });
    } catch {
      threw = true;
    } finally {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (commands as any).writePrivateFile = orig;
    }
    expect(threw).to.equal(true);
    // The competing Dockerfile (different inode) must survive — cleanup only removes our own file.
    expect(fs.existsSync(dockerfile)).to.equal(true);
    expect(fs.readFileSync(dockerfile, "utf8")).to.equal("COMPETING");
  });

  it("does not delete an identical competing Dockerfile when JSON publish fails", async () => {
    const out = path.join(tmpDir, "built.service.json");
    const dockerfile = path.join(tmpDir, "built.service.Dockerfile");
    // Simulate a competing export of the SAME template that already placed an *identical* Dockerfile
    // at the final path and won the JSON — content comparison cannot tell it apart from ours.
    fs.writeFileSync(dockerfile, "FROM alpine\n", { mode: 0o600 });
    // Force THIS export's JSON publish to fail.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const orig = (commands as any).writePrivateFile.bind(commands);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (commands as any).writePrivateFile = (
      dest: string,
      content: string,
      force: boolean,
    ) => {
      if (dest === out) throw new Error("simulated JSON publish failure");
      return orig(dest, content, force);
    };
    let threw = false;
    try {
      await commands.saveTemplate({
        templateId: "built",
        outPath: out,
        chainId: 8996,
        force: true,
      });
    } catch {
      threw = true;
    } finally {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (commands as any).writePrivateFile = orig;
    }
    expect(threw).to.equal(true);
    // The competing export's identical Dockerfile must survive — it was never ours to remove.
    expect(fs.existsSync(dockerfile)).to.equal(true);
    expect(fs.readFileSync(dockerfile, "utf8")).to.equal("FROM alpine\n");
    // And no staging leftover from this export.
    const leftovers = fs
      .readdirSync(tmpDir)
      .filter((f) => f.includes(".staging-"));
    expect(leftovers).to.deep.equal([]);
  });

  it("removes the partial temp and preserves the destination when the write fails mid-way", async () => {
    const out = path.join(tmpDir, "web.service.json");
    fs.writeFileSync(out, "PRE-EXISTING", { mode: 0o600 });
    const origWriteSync = fs.writeSync;
    // Simulate a mid-write failure (e.g. ENOSPC) AFTER the temp file was exclusively created.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (fs as any).writeSync = () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const err: any = new Error("ENOSPC: no space left on device");
      err.code = "ENOSPC";
      throw err;
    };
    let threw = false;
    try {
      await commands.saveTemplate({
        templateId: "web",
        outPath: out,
        chainId: 8996,
        force: true,
      });
    } catch {
      threw = true;
    } finally {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (fs as any).writeSync = origWriteSync;
    }
    expect(threw).to.equal(true);
    // The pre-existing destination is untouched (the publish never ran).
    expect(fs.readFileSync(out, "utf8")).to.equal("PRE-EXISTING");
    // No partial temp file is left behind.
    const leftovers = fs
      .readdirSync(tmpDir)
      .filter((f) => f.includes(".tmp-"));
    expect(leftovers).to.deep.equal([]);
  });
});
