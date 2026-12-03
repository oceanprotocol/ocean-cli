import { expect } from "chai";
import path from "path";
import fs from "fs";
import os, { homedir } from "os";
import { ProviderInstance } from "@oceanprotocol/lib";
import { getAddress } from "ethers";
import { projectRoot, runCommand, DID_RE } from "./util.js";

describe("Ocean CLI Paid Compute", function () {
  this.timeout(600000); // Set a longer timeout to allow the command to execute

  let computeDatasetDid: string;
  let jsAlgoDid: string;
  let computeEnvId: string;
  let resources: any;
  let computeJobId: string;
  let agreementId: string;
  process.env.AVOID_LOOP_RUN = "true";

  const getAddresses = () => {
    const data = JSON.parse(
      fs.readFileSync(
        process.env.ADDRESS_FILE ||
          `${homedir}/.ocean/ocean-contracts/artifacts/address.json`,
        "utf8",
      ),
    );
    return data.development;
  };

  it("should publish a compute dataset using 'npm run cli publish'", async function () {
    const metadataFile = path.resolve(
      projectRoot,
      "metadata/simpleComputeDataset.json",
    );
    // Ensure the metadata file exists
    if (!fs.existsSync(metadataFile)) {
      throw new Error("Metadata file not found: " + metadataFile);
    }

    process.env.PRIVATE_KEY =
      "0x1d751ded5a32226054cd2e71261039b65afb9ee1c746d055dd699b1150a5befc";
    // Using this account: 0xe2DD09d719Da89e5a3D0F2549c7E24566e947260
    process.env.RPC = "http://localhost:8545";
    process.env.NODE_URL = "http://localhost:8001";
    process.env.ADDRESS_FILE = path.join(
      process.env.HOME || "",
      ".ocean/ocean-contracts/artifacts/address.json",
    );

    const output = await runCommand(`npm run cli publish ${metadataFile}`);

    const jsonMatch = output.match(DID_RE);
    if (!jsonMatch) {
      console.error("Raw output:", output);
      throw new Error("Could not find compute dataset did in the output");
    }

    try {
      computeDatasetDid = jsonMatch[0];
    } catch (error) {
      console.error("Extracted output:", jsonMatch[0]);
      throw new Error("Failed to parse the extracted output:\n" + error);
    }
  });

  it("should publish a js Algorithm using 'npm run cli publishAlgo'", async function () {
    const filePath = path.resolve(projectRoot, "metadata/jsAlgo.json");

    // Ensure the metadata file exists
    if (!fs.existsSync(filePath)) {
      throw new Error("Metadata file not found: " + filePath);
    }

    const output = await runCommand(`npm run cli publishAlgo ${filePath}`);

    const jsonMatch = output.match(DID_RE);
    if (!jsonMatch) {
      console.error("Raw output:", output);
      throw new Error("Could not find algo did in the output");
    }

    try {
      jsAlgoDid = jsonMatch[0];
    } catch (error) {
      console.error("Extracted output:", jsonMatch[0]);
      throw new Error("Failed to parse the extracted output:\n" + error);
    }
  });

  it("should get DDO using 'npm run cli getDDO' for compute dataset", async function () {
    const output = await runCommand(`npm run cli getDDO ${computeDatasetDid}`);

    const jsonMatch = output.match(/s*([\s\S]*)/);
    if (!jsonMatch) {
      console.error("Raw output:", output);
      throw new Error("Could not find ddo in the output");
    }

    try {
      expect(output).to.contain(
        `Resolving Asset with DID: ${computeDatasetDid}`,
      );
    } catch (error) {
      console.error("Extracted output:", jsonMatch[0]);
      throw new Error("Failed to parse the extracted output:\n" + error);
    }
  });

  it("should get DDO using 'npm run cli getDDO' for JS algorithm", async function () {
    const output = await runCommand(`npm run cli getDDO ${jsAlgoDid}`);

    const jsonMatch = output.match(/s*([\s\S]*)/);
    if (!jsonMatch) {
      console.error("Raw output:", output);
      throw new Error("Could not find ddo in the output");
    }

    try {
      expect(output).to.contain(`Resolving Asset with DID: ${jsAlgoDid}`);
    } catch (error) {
      console.error("Extracted output:", jsonMatch[0]);
      throw new Error("Failed to parse the extracted output:\n" + error);
    }
  });

  it("should get compute environments using 'npm run cli getComputeEnvironments'", async function () {
    // --output-format json emits a single JSON envelope on stdout whose `data` is the
    // compute-environments array. The human format now prints a per-env summary, not a
    // parseable JSON blob, so we read the canonical JSON envelope instead.
    const output = await runCommand(
      `npm run cli -- getComputeEnvironments --output-format json`,
    );

    const line = output
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.startsWith("{"))
      .pop();
    if (!line) {
      console.error("Raw output:", output);
      throw new Error("Could not find the JSON envelope in the output");
    }

    let environments;
    try {
      const envelope = JSON.parse(line);
      expect(envelope.ok, "envelope should be ok").to.equal(true);
      environments = envelope.data;
    } catch (error) {
      console.error("Envelope line:", line);
      throw new Error("Failed to parse the JSON envelope:\n" + error);
    }

    expect(environments).to.be.an("array").that.is.not.empty;

    const firstEnv = environments[0];

    expect(firstEnv).to.have.property("id").that.is.a("string");
    expect(firstEnv).to.have.property("consumerAddress").that.is.a("string");
    expect(firstEnv).to.have.property("resources").that.is.an("array");

    computeEnvId = firstEnv.id;

    console.log(`Fetched Compute Env ID: ${computeEnvId}`);
  });

  it("should start paid compute on compute dataset and algorithm with services id for dataset and algorithm", async function () {
    const computeEnvs = await ProviderInstance.getComputeEnvironments(
      "http://127.0.0.1:8001",
    );
    const env = computeEnvs[0];
    expect(env).to.be.an("object").and.to.not.be.null.and.to.not.be.undefined;

    resources = [];
    const paymentToken = getAddresses().Ocean;
    const serviceIdDataset =
      "ccb398c50d6abd5b456e8d7242bd856a1767a890b537c2f8c10ba8b8a10e6025";
    const serviceIdAlgorithm =
      "db164c1b981e4d2974e90e61bda121512e6909c1035c908d68933ae4cfaba6b0";
    const output = await runCommand(
      `npm run cli -- startCompute ${computeDatasetDid} ${jsAlgoDid} ${computeEnvId} 900 ${paymentToken} '${JSON.stringify(resources)}' 'null' ${serviceIdDataset} ${serviceIdAlgorithm} --accept true`,
    );
    const jobIdMatch = output.match(/JobID:\s*([^\s]+)/);
    const agreementIdMatch = output.match(/Agreement ID:\s*([^\s]+)/);

    if (!jobIdMatch) {
      console.error("Raw output:", output);
      throw new Error("Could not find Job ID in the output");
    }

    if (!agreementIdMatch) {
      console.error("Raw output for finding agreement:", output);
      throw new Error("Could not find Agreement ID in the output");
    }

    computeJobId = jobIdMatch[1];
    agreementId = agreementIdMatch[1];

    expect(computeJobId).to.be.a("string");
    expect(agreementId).to.be.a("string");

    console.log(`jobId: ${computeJobId}`);
    console.log(`agreementId: ${agreementId}`);

    if (!computeJobId) {
      console.error("Job ID was empty:", output);
      throw new Error("Job ID is missing");
    }

    if (!agreementId) {
      console.error("Agreement ID was empty:", output);
      throw new Error("Agreement ID is missing");
    }
  });

  it("merges an enabled saved subsidy provider from the config file into startCompute (no --subsidyProviders)", async function () {
    // With no --subsidyProviders flag, resolveJobSubsidyProviders merges the enabled
    // saved provider for the payment chain (8996) with the node's advertised set and
    // prints a note naming it BEFORE ordering. Assert the note, tolerant of the job's
    // downstream outcome (an unknown provider may be rejected later by the node).
    const saved = getAddress("0x00000000000000000000000000000000c0ffee01");
    const cfgPath = path.join(os.tmpdir(), `ocean-cli-subsidy-${Date.now()}.json`);
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        version: 1,
        subsidyProviders: { "8996": [{ address: saved, enabled: true }] },
      }),
    );
    const paymentToken = getAddresses().Ocean;
    const serviceIdDataset =
      "ccb398c50d6abd5b456e8d7242bd856a1767a890b537c2f8c10ba8b8a10e6025";
    const serviceIdAlgorithm =
      "db164c1b981e4d2974e90e61bda121512e6909c1035c908d68933ae4cfaba6b0";
    let output: string;
    try {
      output = await runCommand(
        `OCEANCLI_CONFIG_PATH="${cfgPath}" npm run cli -- startCompute ${computeDatasetDid} ${jsAlgoDid} ${computeEnvId} 900 ${paymentToken} '[]' 'null' ${serviceIdDataset} ${serviceIdAlgorithm} --accept true`,
      );
    } catch (error: any) {
      // The job may fail after the merge note is printed; capture whatever was emitted.
      output = `${error.stdout || ""}${error.stderr || error.message || ""}`;
    } finally {
      fs.rmSync(cfgPath, { force: true });
    }
    // Either the cyan "Adding …" note (node filter off) or the yellow "Ignoring …" note
    // (filter on) proves the saved provider reached the merge for chain 8996.
    expect(output, output).to.match(
      /(Adding|Ignoring) saved subsidy provider\(s\)[\s\S]*8996/,
    );
    expect(output).to.contain(saved);
  });

  it("should delay for compute job", (done) => {
    setTimeout(() => done(), 10000);
  }).timeout(10200);

  it("should get job status", async () => {
    const output = await runCommand(
      `npm run cli getJobStatus ${computeJobId}`,
    );
    expect(output).to.contain(computeJobId);
    expect(output.toLowerCase()).to.match(/status/);
    console.log(`Job status retrieved for jobId: ${computeJobId}`);
  });

  it("should download compute job results", async () => {
    const destFolder = path.join(projectRoot, "test-results", computeJobId);
    fs.mkdirSync(destFolder, { recursive: true });

    const output = await runCommand(
      `npm run cli downloadJobResults ${computeJobId} 1 ${destFolder}`,
    );

    expect(output.toLowerCase()).to.match(/download(ed)?/);

    const files = fs.readdirSync(destFolder);
    expect(files.length).to.be.greaterThan(0, "No result files downloaded");
    console.log(`Downloaded results to: ${destFolder}`);
    fs.rmSync(path.join(projectRoot, "test-results"), { recursive: true });
  });

  it("should start paid compute from a JSON file with --from-json", async function () {
    const specPath = path.join(os.tmpdir(), `ocean-cli-job-${Date.now()}.json`);
    fs.writeFileSync(
      specPath,
      JSON.stringify({
        datasets: [computeDatasetDid],
        algorithm: jsAlgoDid,
        env: computeEnvId,
        maxJobDuration: 900,
        paymentToken: getAddresses().Ocean,
        resources: [],
        accept: true,
      }),
    );
    try {
      const output = await runCommand(
        `npm run cli -- startCompute --from-json "${specPath}"`,
      );
      expect(output, "no JobID in output").to.match(/JobID:\s*([^\s]+)/);
      expect(output).to.not.contain("initArgs:");
    } finally {
      fs.rmSync(specPath, { force: true });
    }
  });
});
