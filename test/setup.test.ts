import { expect } from "chai";
import { exec } from "child_process";
import path from "path";

import { dirname } from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
describe("Ocean CLI Setup", function () {
  process.env.AVOID_LOOP_RUN = "true";
  this.timeout(20000); // Set a longer timeout to allow the command to execute

  it("should return a valid response for 'npm run cli h'", function (done) {
    // Ensure the command is run from the project root directory
    const projectRoot = path.resolve(__dirname, "..");

    // Set environment variables for the test
    process.env.PRIVATE_KEY =
      "0x1d751ded5a32226054cd2e71261039b65afb9ee1c746d055dd699b1150a5befc";
    process.env.RPC = "http://127.0.0.1:8545";

    exec("npm run cli h", { cwd: projectRoot }, (error, stdout) => {
      // Check the stdout for the expected response
      try {
        // Topic group headings (help is now grouped by topic; command signatures
        // are shown per-command via `<cmd> --help`, not in this overview).
        expect(stdout).to.contain("Node & session");
        expect(stdout).to.contain("Discover compute providers");
        expect(stdout).to.contain("Assets — publish, edit, consume");
        expect(stdout).to.contain("Jobs (C2D):");
        expect(stdout).to.contain("Services on demand:");
        expect(stdout).to.contain("Tokens & auth");
        expect(stdout).to.contain("Escrow payments");
        expect(stdout).to.contain("Access lists");
        expect(stdout).to.contain("Persistent storage (buckets)");
        expect(stdout).to.contain("Admin");
        expect(stdout).to.contain("Configuration");

        // Commands are listed as "name (aliases)" followed by their description.
        expect(stdout).to.contain("getConfig (showConfig)");
        expect(stdout).to.contain("addFavouriteNode (addFavoriteNode)");
        expect(stdout).to.contain("addSubsidyProvider (addSubsidy)");
        expect(stdout).to.contain("help (h)");
        expect(stdout).to.contain("Display help for all commands");
        expect(stdout).to.contain("setNodeEnv (useNodeEnv)");
        expect(stdout).to.contain("searchComputeResources (findComputeNodes)");
        expect(stdout).to.contain("searchStorageProviders (findStorageNodes)");
        expect(stdout).to.contain("getDDO");
        expect(stdout).to.contain("Gets DDO for an asset using the asset did");
        expect(stdout).to.contain("publish");
        expect(stdout).to.contain(
          "Publishes a new asset with access service or compute service",
        );
        expect(stdout).to.contain("publishAlgo");
        expect(stdout).to.contain("Publishes a new algorithm");
        expect(stdout).to.contain("editAsset (edit)");
        expect(stdout).to.contain(
          "Updates DDO using the metadata items in the file",
        );
        expect(stdout).to.contain("download");
        expect(stdout).to.contain("Downloads an asset into specified folder");
        expect(stdout).to.contain("allowAlgo");
        expect(stdout).to.contain("Approves an algorithm to run on a dataset");
        expect(stdout).to.contain("startCompute");
        expect(stdout).to.contain("Starts a compute job");
        expect(stdout).to.contain("startFreeCompute");
        expect(stdout).to.contain("Starts a FREE compute job");
        expect(stdout).to.contain("stopCompute");
        expect(stdout).to.contain("Stops a compute job");
        expect(stdout).to.contain("getJobStatus");
        expect(stdout).to.contain("Displays the compute job status");
        expect(stdout).to.contain("downloadJobResults");
        expect(stdout).to.contain("Downloads compute job results");
        expect(stdout).to.contain("mintOcean");
        expect(stdout).to.contain("Mints Ocean tokens");
        expect(stdout).to.contain("getComputeEnvironments (getC2DEnvs)");
        expect(stdout).to.contain("Gets the existing compute environments");
        expect(stdout).to.contain("computeStreamableLogs");
        expect(stdout).to.contain("Gets the existing compute streamable logs");
        expect(stdout).to.contain("createAccessList");
        expect(stdout).to.contain("Create a new access list contract");
        expect(stdout).to.contain("addToAccessList");
        expect(stdout).to.contain("Add user(s) to an access list");
        expect(stdout).to.contain("checkAccessList");
        expect(stdout).to.contain("Check if user(s) are on an access list");
        expect(stdout).to.contain("removeFromAccessList");
        expect(stdout).to.contain("Remove user(s) from an access list");
        // Admin commands. Assert the description text too — the bare command
        // names appear as substrings elsewhere (e.g. "indexer" inside other
        // lines), so name-only checks could pass even if a command were missing.
        expect(stdout).to.contain("getNodeStatus (nodeStatus)");
        expect(stdout).to.contain("setMaintenance (maintenance)");
        expect(stdout).to.contain("Admin: turn node maintenance");
        expect(stdout).to.contain("getNodeConfig (fetchConfig)");
        expect(stdout).to.contain("setNodeConfig (pushConfig)");
        expect(stdout).to.contain("Admin: download node logs");
        expect(stdout).to.contain("Admin: fetch a single node log entry by id");
        expect(stdout).to.contain("Admin: reindex a single transaction");
        expect(stdout).to.contain("Admin: reset and reindex a whole chain");
        expect(stdout).to.contain("Admin: start or stop the node indexer thread");
        expect(stdout).to.contain("Admin: stop any compute job regardless of owner");
        expect(stdout).to.contain("Admin: transfer collected fees");
        expect(stdout).to.contain("Admin: stop the node process");

        done();
      } catch (assertionError) {
        done(assertionError);
      }
    });
  });

  // Additional comprehensive tests
  it("should return an error message when only MNEMONIC is set", function (done) {
    const projectRoot = path.resolve(__dirname, "..");
    process.env.MNEMONIC = "your-valid-mnemonic-here";
    delete process.env.PRIVATE_KEY;
    delete process.env.RPC;

    exec(
      "npm run cli getDDO did:op:123",
      { cwd: projectRoot },
      (error, stdout, stderr) => {
        try {
          expect(stderr).to.contain("Have you forgot to set env RPC?");
          done();
        } catch (assertionError) {
          done(assertionError);
        }
      },
    );
  });

  it("should return an error message when only PRIVATE_KEY is set", function (done) {
    const projectRoot = path.resolve(__dirname, "..");
    delete process.env.MNEMONIC;
    process.env.PRIVATE_KEY =
      "0x1d751ded5a32226054cd2e71261039b65afb9ee1c746d055dd699b1150a5befc";
    delete process.env.RPC;

    exec(
      "npm run cli getDDO did:op:123",
      { cwd: projectRoot },
      (error, stdout, stderr) => {
        try {
          expect(stderr).to.contain("Have you forgot to set env RPC?");
          done();
        } catch (assertionError) {
          done(assertionError);
        }
      },
    );
  });

  it("should return an error message when only RPC is set", function (done) {
    const projectRoot = path.resolve(__dirname, "..");
    delete process.env.MNEMONIC;
    delete process.env.PRIVATE_KEY;
    process.env.RPC = "http://127.0.0.1:8545";

    exec(
      "npm run cli getDDO did:op:123",
      { cwd: projectRoot },
      (error, stdout, stderr) => {
        try {
          expect(stderr).to.contain(
            "Have you forgot to set MNEMONIC or PRIVATE_KEY?",
          );
          done();
        } catch (assertionError) {
          done(assertionError);
        }
      },
    );
  });

  it("should reject a malformed JSON RPC map with a clear message", function (done) {
    const projectRoot = path.resolve(__dirname, "..");
    process.env.PRIVATE_KEY =
      "0x1d751ded5a32226054cd2e71261039b65afb9ee1c746d055dd699b1150a5befc";
    delete process.env.MNEMONIC;
    // A top-level array is a valid RPC-shaped input that must be rejected.
    process.env.RPC = '["http://127.0.0.1:8545"]';

    exec(
      "npm run cli getDDO did:op:123",
      { cwd: projectRoot },
      (error, stdout, stderr) => {
        try {
          const out = `${stdout}${stderr}`;
          expect(out).to.match(/not an array/i);
          // The old "Have you forgot to set env RPC?" message must NOT appear for a
          // set-but-malformed value.
          expect(out).to.not.contain("Have you forgot to set env RPC?");
          done();
        } catch (assertionError) {
          done(assertionError);
        } finally {
          process.env.RPC = "http://127.0.0.1:8545";
        }
      },
    );
  });

  // An invalid RPC value may embed a credential in its path/query/userinfo. The startup
  // parse error must not echo those secrets, in human OR JSON output.
  const CREDENTIALED_BAD_RPC =
    "https://user:pw@rpc.example:notaport/pathsecret?token=querysecret";

  it("does not leak RPC credentials in a human startup parse error", function (done) {
    const projectRoot = path.resolve(__dirname, "..");
    process.env.PRIVATE_KEY =
      "0x1d751ded5a32226054cd2e71261039b65afb9ee1c746d055dd699b1150a5befc";
    delete process.env.MNEMONIC;
    process.env.RPC = CREDENTIALED_BAD_RPC;

    exec(
      "npm run cli getDDO did:op:123",
      { cwd: projectRoot },
      (error, stdout, stderr) => {
        try {
          const out = `${stdout}${stderr}`;
          expect(out).to.match(/not a valid/i);
          expect(out).to.not.contain("pathsecret");
          expect(out).to.not.contain("querysecret");
          expect(out).to.not.contain("user:pw");
          // The host is not a credential and is kept (matching redactRpcUrl's policy).
          expect(out).to.contain("rpc.example");
          done();
        } catch (assertionError) {
          done(assertionError);
        } finally {
          process.env.RPC = "http://127.0.0.1:8545";
        }
      },
    );
  });

  it("does not leak RPC credentials in a JSON startup parse error envelope", function (done) {
    const projectRoot = path.resolve(__dirname, "..");
    process.env.PRIVATE_KEY =
      "0x1d751ded5a32226054cd2e71261039b65afb9ee1c746d055dd699b1150a5befc";
    delete process.env.MNEMONIC;
    process.env.RPC = CREDENTIALED_BAD_RPC;

    exec(
      "npm run cli -- getDDO did:op:123 --output-format json",
      { cwd: projectRoot },
      (error, stdout) => {
        try {
          expect(stdout).to.not.contain("pathsecret");
          expect(stdout).to.not.contain("querysecret");
          expect(stdout).to.not.contain("user:pw");
          const line = stdout
            .split("\n")
            .map((s) => s.trim())
            .filter((l) => l.startsWith("{"))
            .pop();
          expect(line, "expected a JSON envelope on stdout").to.be.a("string");
          const env = JSON.parse(line as string);
          expect(env.ok).to.equal(false);
          done();
        } catch (assertionError) {
          done(assertionError);
        } finally {
          process.env.RPC = "http://127.0.0.1:8545";
        }
      },
    );
  });

  // A URL-shaped invalid RPC map KEY must not leak its path/query secrets either, in
  // human OR JSON startup output (the host is kept; it is not a credential).
  const CREDENTIALED_BAD_RPC_KEY = JSON.stringify({
    "https://rpc.example/pathsecret?token=querysecret": "http://localhost:8545",
  });

  it("does not leak RPC map-key credentials in a human startup parse error", function (done) {
    const projectRoot = path.resolve(__dirname, "..");
    process.env.PRIVATE_KEY =
      "0x1d751ded5a32226054cd2e71261039b65afb9ee1c746d055dd699b1150a5befc";
    delete process.env.MNEMONIC;
    process.env.RPC = CREDENTIALED_BAD_RPC_KEY;

    exec(
      "npm run cli getDDO did:op:123",
      { cwd: projectRoot },
      (error, stdout, stderr) => {
        try {
          const out = `${stdout}${stderr}`;
          expect(out).to.match(/positive integers/i);
          expect(out).to.not.contain("pathsecret");
          expect(out).to.not.contain("querysecret");
          done();
        } catch (assertionError) {
          done(assertionError);
        } finally {
          process.env.RPC = "http://127.0.0.1:8545";
        }
      },
    );
  });

  it("does not leak RPC map-key credentials in a JSON startup parse error envelope", function (done) {
    const projectRoot = path.resolve(__dirname, "..");
    process.env.PRIVATE_KEY =
      "0x1d751ded5a32226054cd2e71261039b65afb9ee1c746d055dd699b1150a5befc";
    delete process.env.MNEMONIC;
    process.env.RPC = CREDENTIALED_BAD_RPC_KEY;

    exec(
      "npm run cli -- getDDO did:op:123 --output-format json",
      { cwd: projectRoot },
      (error, stdout) => {
        try {
          expect(stdout).to.not.contain("pathsecret");
          expect(stdout).to.not.contain("querysecret");
          const line = stdout
            .split("\n")
            .map((s) => s.trim())
            .filter((l) => l.startsWith("{"))
            .pop();
          expect(line, "expected a JSON envelope on stdout").to.be.a("string");
          const env = JSON.parse(line as string);
          expect(env.ok).to.equal(false);
          done();
        } catch (assertionError) {
          done(assertionError);
        } finally {
          process.env.RPC = "http://127.0.0.1:8545";
        }
      },
    );
  });

  // A SHORT, scheme-less invalid map key (e.g. "rpc/x?k=abc") has no scheme for the
  // fallback to match, so it must be fully redacted — in human AND JSON output.
  const SHORT_BAD_RPC_KEY = JSON.stringify({ "rpc/x?k=abc": "http://localhost:8545" });

  it("does not leak a short non-URL RPC map key in a human startup parse error", function (done) {
    const projectRoot = path.resolve(__dirname, "..");
    process.env.PRIVATE_KEY =
      "0x1d751ded5a32226054cd2e71261039b65afb9ee1c746d055dd699b1150a5befc";
    delete process.env.MNEMONIC;
    process.env.RPC = SHORT_BAD_RPC_KEY;

    exec(
      "npm run cli getDDO did:op:123",
      { cwd: projectRoot },
      (error, stdout, stderr) => {
        try {
          const out = `${stdout}${stderr}`;
          expect(out).to.match(/positive integers/i);
          expect(out).to.not.contain("k=abc");
          done();
        } catch (assertionError) {
          done(assertionError);
        } finally {
          process.env.RPC = "http://127.0.0.1:8545";
        }
      },
    );
  });

  it("does not leak a short non-URL RPC map key in a JSON startup parse error envelope", function (done) {
    const projectRoot = path.resolve(__dirname, "..");
    process.env.PRIVATE_KEY =
      "0x1d751ded5a32226054cd2e71261039b65afb9ee1c746d055dd699b1150a5befc";
    delete process.env.MNEMONIC;
    process.env.RPC = SHORT_BAD_RPC_KEY;

    exec(
      "npm run cli -- getDDO did:op:123 --output-format json",
      { cwd: projectRoot },
      (error, stdout) => {
        try {
          expect(stdout).to.not.contain("k=abc");
          const line = stdout
            .split("\n")
            .map((s) => s.trim())
            .filter((l) => l.startsWith("{"))
            .pop();
          expect(line, "expected a JSON envelope on stdout").to.be.a("string");
          const env = JSON.parse(line as string);
          expect(env.ok).to.equal(false);
          done();
        } catch (assertionError) {
          done(assertionError);
        } finally {
          process.env.RPC = "http://127.0.0.1:8545";
        }
      },
    );
  });

  // Conflicting --output-format values are rejected (not silently resolved by order).
  it("rejects conflicting --output-format in human mode", function (done) {
    const projectRoot = path.resolve(__dirname, "..");
    process.env.PRIVATE_KEY =
      "0x1d751ded5a32226054cd2e71261039b65afb9ee1c746d055dd699b1150a5befc";
    delete process.env.MNEMONIC;
    process.env.RPC = "http://127.0.0.1:8545";

    // Last value 'human' -> the rejection is reported in human mode (stderr).
    exec(
      "npm run cli -- listChains --output-format json --output-format human",
      { cwd: projectRoot },
      (error, stdout, stderr) => {
        try {
          expect(`${stdout}${stderr}`).to.match(/Conflicting --output-format/i);
          done();
        } catch (assertionError) {
          done(assertionError);
        }
      },
    );
  });

  it("rejects conflicting --output-format in JSON mode", function (done) {
    const projectRoot = path.resolve(__dirname, "..");
    process.env.PRIVATE_KEY =
      "0x1d751ded5a32226054cd2e71261039b65afb9ee1c746d055dd699b1150a5befc";
    delete process.env.MNEMONIC;
    process.env.RPC = "http://127.0.0.1:8545";

    // Last value 'json' -> the rejection is a single JSON envelope (ok:false) on stdout.
    exec(
      "npm run cli -- listChains --output-format human --output-format json",
      { cwd: projectRoot },
      (error, stdout) => {
        try {
          const line = stdout
            .split("\n")
            .map((s) => s.trim())
            .filter((l) => l.startsWith("{"))
            .pop();
          expect(line, "expected a JSON envelope on stdout").to.be.a("string");
          const env = JSON.parse(line as string);
          expect(env.ok).to.equal(false);
          expect(env.error.code).to.equal("INVALID_ARGUMENT");
          expect(env.error.message).to.match(/Conflicting --output-format/i);
          done();
        } catch (assertionError) {
          done(assertionError);
        }
      },
    );
  });
});
