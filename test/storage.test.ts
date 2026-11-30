import { expect } from "chai";
import fs from "fs";
import path from "path";
import { homedir } from "os";
import { JsonRpcProvider, ethers } from "ethers";
import { runCommand, runCommandAs, projectRoot } from "./util.js";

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

  it("offset>0 resumes by appending the tail to an existing partial file", async function () {
    // Exercises the flags:"a" append path: a partial file of exactly `offset`
    // bytes already exists, and the range download must complete it.
    const downloadDir = path.join(projectRoot, "tmp-storage-download-offset");
    fs.mkdirSync(downloadDir, { recursive: true });
    const downloadedPath = path.join(downloadDir, fileName);
    try {
      // Pre-write the first 6 bytes ("hello "); offset 6 appends "from alice".
      fs.writeFileSync(downloadedPath, "hello ");
      const output = await runCommand(
        `npm run cli downloadBucketFile ${bucketId} ${fileName} ${downloadDir} 6`,
      );
      expect(output).to.match(/downloaded/i);
      expect(fs.existsSync(downloadedPath)).to.equal(true);
      const downloaded = fs.readFileSync(downloadedPath).toString("utf-8");
      expect(downloaded).to.equal("hello from alice");
    } finally {
      fs.rmSync(downloadDir, { recursive: true, force: true });
    }
  });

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
      // The lib throws before any bytes are written; the CLI logs to stderr and
      // exits 0, so stdout must not claim success and no file must appear.
      const output = await runCommand(
        `npm run cli downloadBucketFile ${bucketId} ${missingName} ${downloadDir}`,
      );
      expect(output).to.not.match(/downloaded/i);
      expect(fs.existsSync(downloadedPath)).to.equal(false);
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
      const bobOutput = await runCommandAs(
        BOB_KEY,
        `npm run cli listFilesInBucket ${ownerOnlyBucketId}`,
      );
      expect(bobOutput).to.not.include(fileName);
    });
  });
});
