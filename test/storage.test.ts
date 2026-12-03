import { expect } from "chai";
import fs from "fs";
import path from "path";
import { homedir } from "os";
import { JsonRpcProvider, ethers } from "ethers";
import { runCommand, runCommandAs, projectRoot, execPromise } from "./util.js";

describe("Ocean CLI Persistent Storage", function () {
  this.timeout(200000);

  const ALICE_KEY =
    "0xc594c6e5def4bab63ac29eed19a134c130388f74f019bc74b8f4389df2837a58";
  const BOB_KEY =
    "0xef4b441145c1d0f3b4bc6d61d29f5c6e502359481152f869247c7a4244d45209";

  let alice: ethers.Wallet;
  let bob: ethers.Wallet;
  let accessListAddress: string;
  let bucketId: string;
  const fileName = "alice-bob.txt";
  const tempFilePath = path.join(projectRoot, fileName);

  before(async function () {
    process.env.PRIVATE_KEY = ALICE_KEY;
    process.env.RPC = "http://127.0.0.1:8545";
    process.env.NODE_URL = "http://127.0.0.1:8001";
    process.env.ADDRESS_FILE = `${homedir()}/.ocean/ocean-contracts/artifacts/address.json`;

    const provider = new JsonRpcProvider(process.env.RPC);
    alice = new ethers.Wallet(ALICE_KEY, provider);
    bob = new ethers.Wallet(BOB_KEY, provider);

    fs.writeFileSync(tempFilePath, "hello from alice");
  });

  after(function () {
    if (fs.existsSync(tempFilePath)) {
      fs.unlinkSync(tempFilePath);
    }
  });

  it("should create an access list and add Alice and Bob", async function () {
    const createOutput = await runCommand(
      `npm run cli createAccessList StorageTestACL STACL`,
    );
    expect(createOutput).to.include("Access list created successfully");
    const addressMatch = createOutput.match(
      /Contract address: (0x[a-fA-F0-9]{40})/,
    );
    if (!addressMatch) {
      throw new Error("Could not extract access list address");
    }
    accessListAddress = addressMatch[1];

    const addOutput = await runCommand(
      `npm run cli addToAccessList ${accessListAddress} ${alice.address},${bob.address}`,
    );
    expect(addOutput).to.include("Successfully added");
  });

  it("should create a bucket gated by the access list", async function () {
    const output = await runCommand(
      `npm run cli createBucket ${accessListAddress}`,
    );
    expect(output).to.include("Bucket created.");
    const idMatch = output.match(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/,
    );
    if (!idMatch) {
      throw new Error("Could not extract bucketId from output");
    }
    bucketId = idMatch[0];
    expect(output.toLowerCase()).to.include(alice.address.toLowerCase());
  });

  it("Alice should upload a file to the bucket", async function () {
    const output = await runCommand(
      `npm run cli addFileToBucket ${bucketId} ${tempFilePath}`,
    );
    expect(output).to.include(fileName);
    expect(output).to.include("size:");
  });

  it("Alice should list files and see the uploaded file", async function () {
    const output = await runCommand(
      `npm run cli listFilesInBucket ${bucketId}`,
    );
    expect(output).to.include(fileName);
  });

  it("Alice should list her buckets and see the new one", async function () {
    const output = await runCommand(`npm run cli listBuckets`);
    expect(output).to.include(bucketId);
    expect(output.toLowerCase()).to.include(alice.address.toLowerCase());
  });

  it("Alice should get the file-object descriptor", async function () {
    const output = await runCommand(
      `npm run cli getFileObject ${bucketId} ${fileName}`,
    );
    expect(output).to.include('"type": "nodePersistentStorage"');
    expect(output).to.include(bucketId);
    expect(output).to.include(fileName);
  });

  it("Bob (on the ACL) should list files in the bucket", async function () {
    const output = await runCommandAs(
      BOB_KEY,
      `npm run cli listFilesInBucket ${bucketId}`,
    );
    expect(output).to.include(fileName);
  });

  it("Alice should download the file and get back the original bytes", async function () {
    const downloadDir = path.join(projectRoot, "tmp-storage-download");
    fs.mkdirSync(downloadDir, { recursive: true });
    const downloadedPath = path.join(downloadDir, fileName);
    try {
      const output = await runCommand(
        `npm run cli downloadBucketFile ${bucketId} ${fileName} ${downloadDir}`,
      );
      expect(output).to.match(/downloaded/i);
      expect(fs.existsSync(downloadedPath)).to.equal(true);
      const downloaded = fs.readFileSync(downloadedPath).toString("utf-8");
      expect(downloaded).to.equal("hello from alice");
    } finally {
      fs.rmSync(downloadDir, { recursive: true, force: true });
    }
  });

  // NOTE: the `offset>0` resume path is intentionally NOT integration-tested.
  // It relies on the node honoring an HTTP `Range` request (206 Partial
  // Content); the Barge node used in CI returns 200 (full body) instead, and
  // ocean.js throws "range request was not honored". The command handles that
  // gracefully (surfaces the error, keeps the partial file, prints a resume
  // hint), but a round-trip assertion can't pass against a non-range node, so
  // resume is left as a documented passthrough for nodes that support ranges.

  it("offset 0 overwrites a stale same-named file", async function () {
    const downloadDir = path.join(projectRoot, "tmp-storage-download-overwrite");
    fs.mkdirSync(downloadDir, { recursive: true });
    const downloadedPath = path.join(downloadDir, fileName);
    try {
      fs.writeFileSync(downloadedPath, "STALE-GARBAGE-LONGER-THAN-THE-FILE");
      const output = await runCommand(
        `npm run cli downloadBucketFile ${bucketId} ${fileName} ${downloadDir}`,
      );
      expect(output).to.match(/downloaded/i);
      const downloaded = fs.readFileSync(downloadedPath).toString("utf-8");
      expect(downloaded).to.equal("hello from alice");
    } finally {
      fs.rmSync(downloadDir, { recursive: true, force: true });
    }
  });

  it("downloading a nonexistent file writes no output file", async function () {
    const downloadDir = path.join(projectRoot, "tmp-storage-download-missing");
    fs.mkdirSync(downloadDir, { recursive: true });
    const missingName = "does-not-exist.txt";
    const downloadedPath = path.join(downloadDir, missingName);
    try {
      // The download fails before any bytes are written; the CLI reports via out.fail
      // (stderr) and exits non-zero (ok:false), so execPromise rejects. stdout must not
      // claim success. Depending on where ocean.js throws (before returning the stream,
      // or on first chunk) either no file appears or an empty one does — never content.
      let failed = false;
      let err: any;
      try {
        await execPromise(
          `npm run cli downloadBucketFile ${bucketId} ${missingName} ${downloadDir}`,
          { cwd: projectRoot },
        );
      } catch (e) {
        failed = true;
        err = e;
      }
      expect(failed, "download of a missing file was expected to fail").to.be
        .true;
      expect(err.stdout || "").to.not.match(/downloaded/i);
      if (fs.existsSync(downloadedPath)) {
        expect(fs.statSync(downloadedPath).size).to.equal(0);
      }
    } finally {
      fs.rmSync(downloadDir, { recursive: true, force: true });
    }
  });

  it("does not suggest resume for an untouched stale file when the download fails before writing", async function () {
    // Regression: offset 0 + a pre-existing unrelated file + a download that
    // fails before the output is opened (missing remote file) must NOT report
    // the stale file as a resumable partial, or a follow-up `offset` would
    // append the remote tail onto stale content and corrupt it.
    const downloadDir = path.join(projectRoot, "tmp-storage-download-stale");
    fs.mkdirSync(downloadDir, { recursive: true });
    const missingName = "does-not-exist-stale.txt";
    const stalePath = path.join(downloadDir, missingName);
    try {
      fs.writeFileSync(stalePath, "WRONG!"); // 6 bytes, unrelated to the bucket
      // The CLI reports via out.fail (stderr) and exits non-zero, so execPromise rejects;
      // capture its stdout/stderr from the rejection.
      let failed = false;
      let err: any;
      try {
        await execPromise(
          `npm run cli downloadBucketFile ${bucketId} ${missingName} ${downloadDir}`,
          { cwd: projectRoot },
        );
      } catch (e) {
        failed = true;
        err = e;
      }
      expect(failed, "download of a missing file was expected to fail").to.be
        .true;
      expect(err.stdout || "").to.not.match(/downloaded/i);
      // The core fix: a stale, unrelated file is never advertised as resumable.
      expect(err.stderr || "").to.not.match(/Resume with offset/i);
      // Integrity: the file never received remote bytes. Depending on where the
      // lib throws it is either untouched ("WRONG!") or truncated to empty if
      // offset-0 opened the stream first — never appended/corrupted.
      const after = fs.existsSync(stalePath)
        ? fs.readFileSync(stalePath).toString("utf-8")
        : "";
      expect(after).to.not.match(/alice/i);
      expect(["WRONG!", ""]).to.include(after);
    } finally {
      fs.rmSync(downloadDir, { recursive: true, force: true });
    }
  });

  it("does not suggest resume when the output cannot be opened for writing", async function () {
    // Regression: the output open fails AFTER the provider returns a stream.
    // A directory sitting where the output file would go makes the "w" open
    // fail with EISDIR (robust regardless of uid, unlike a chmod 0o444 file
    // that root could still write). The untouched directory must not be
    // reported as a resumable partial.
    const downloadDir = path.join(projectRoot, "tmp-storage-download-openfail");
    fs.mkdirSync(downloadDir, { recursive: true });
    const outPath = path.join(downloadDir, fileName);
    fs.mkdirSync(outPath, { recursive: true }); // occupy the output path
    try {
      let failed = false;
      let err: any;
      try {
        await execPromise(
          `npm run cli downloadBucketFile ${bucketId} ${fileName} ${downloadDir}`,
          { cwd: projectRoot },
        );
      } catch (e) {
        failed = true;
        err = e;
      }
      expect(failed, "download into an unwritable path was expected to fail").to
        .be.true;
      expect(err.stdout || "").to.not.match(/downloaded/i);
      expect(err.stderr || "").to.not.match(/Resume with offset/i);
      // The pre-existing entry is untouched (still a directory).
      expect(fs.statSync(outPath).isDirectory()).to.equal(true);
    } finally {
      fs.rmSync(downloadDir, { recursive: true, force: true });
    }
  });

  it("Alice should delete the file from the bucket", async function () {
    const output = await runCommand(
      `npm run cli deleteFile ${bucketId} ${fileName}`,
    );
    expect(output).to.match(/deleted|success/i);

    const listOutput = await runCommand(
      `npm run cli listFilesInBucket ${bucketId}`,
    );
    expect(listOutput).to.not.include(fileName);
  });

  describe("Owner-only bucket (no ACL)", function () {
    let ownerOnlyBucketId: string;

    it("Alice should create a bucket without an access list", async function () {
      const output = await runCommand(`npm run cli createBucket`);
      expect(output).to.include("Bucket created.");
      const idMatch = output.match(
        /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/,
      );
      if (!idMatch) {
        throw new Error("Could not extract bucketId from output");
      }
      ownerOnlyBucketId = idMatch[0];
      expect(output.toLowerCase()).to.include(alice.address.toLowerCase());
    });

    it("Alice (owner) should upload and list files in the no-ACL bucket", async function () {
      const uploadOutput = await runCommand(
        `npm run cli addFileToBucket ${ownerOnlyBucketId} ${tempFilePath}`,
      );
      expect(uploadOutput).to.include(fileName);

      const listOutput = await runCommand(
        `npm run cli listFilesInBucket ${ownerOnlyBucketId}`,
      );
      expect(listOutput).to.include(fileName);
      expect(listOutput).to.not.match(/Error listing files/i);
    });

    it("Bob (not the owner) should not see Alice's files in the no-ACL bucket", async function () {
      // Bob is not allowed to access Alice's bucket: the node denies it, so the CLI
      // out.fails (stderr) and exits non-zero — a stronger guarantee than an empty list.
      let failed = false;
      let err: any;
      try {
        await runCommandAs(
          BOB_KEY,
          `npm run cli listFilesInBucket ${ownerOnlyBucketId}`,
        );
      } catch (e) {
        failed = true;
        err = e;
      }
      expect(failed, "Bob should be denied access to Alice's bucket").to.be.true;
      expect(err.stdout || "").to.not.include(fileName);
      expect(err.stderr || err.message || "").to.match(
        /not allowed to access this bucket|Error listing files/i,
      );
    });
  });
});
