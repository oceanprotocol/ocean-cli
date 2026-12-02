import { expect } from "chai";
import fs from "fs";
import os from "os";
import path from "path";
import { REPL_PROMPT as PROMPT, runRepl } from "./util.js";

// CLI wiring for the template commands. No infra: runRepl points RPC / NODE_URL at an
// unreachable port, so anything that fails with the messages below failed BEFORE the network.
describe("template commands (CLI wiring)", function () {
  this.timeout(60000);

  // The line the REPL prints for a thrown Error, isolated from the echoed command.
  const commandErrorLine = (output: string): string =>
    output.split("\n").find((l) => l.startsWith("Command error:")) ?? "";

  it("1: help lists the three new commands", async function () {
    const { output } = await runRepl(["help", "exit"]);
    expect(output).to.contain("getServiceTemplate");
    expect(output).to.contain("startTemplate");
    expect(output).to.contain("saveTemplate");
  });

  it("2: startTemplate with no id is a Commander error and the REPL continues", async function () {
    const { output } = await runRepl(["startTemplate", "exit"]);
    expect(output).to.contain("missing required argument");
    // The prompt appears again after the error (the loop is alive).
    const afterError = output.slice(
      output.indexOf("missing required argument"),
    );
    expect(afterError).to.contain(PROMPT);
  });

  it("3: inline bad JSON is reported without reaching the network", async function () {
    const { output } = await runRepl(["startTemplate llm '{bad'", "exit"]);
    expect(output).to.contain("Command error:");
    expect(output).to.contain("not valid JSON");
  });

  it("4: a missing params file is reported", async function () {
    const { output } = await runRepl([
      "startTemplate llm /nonexistent/p.json",
      "exit",
    ]);
    expect(output).to.contain("Job file not found: /nonexistent/p.json");
  });

  it("5: an image override in params is rejected", async function () {
    const { output } = await runRepl([
      `startTemplate llm '{"image":"nginx"}'`,
      "exit",
    ]);
    expect(output).to.contain(
      "startTemplate takes the image from the template",
    );
  });

  it("6: a bad --set entry is reported without echoing the value", async function () {
    const { output } = await runRepl([
      "startTemplate llm --set topsecret",
      "exit",
    ]);
    const line = commandErrorLine(output);
    expect(line).to.contain("--set entry #1");
    expect(line).to.not.contain("topsecret");
  });

  it("7: --duration 0 is rejected offline", async function () {
    const { output } = await runRepl([
      "startTemplate llm --duration 0",
      "exit",
    ]);
    expect(output).to.contain("--duration must be a positive integer");
  });

  it("8: --resources that is not JSON is rejected offline", async function () {
    const { output } = await runRepl([
      "startTemplate llm --resources nope",
      "exit",
    ]);
    expect(output).to.contain("--resources must be a JSON array");
  });

  it("9: saveTemplate refuses to overwrite an existing file", async function () {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ocean-cli-tplcmd-"));
    const f = path.join(dir, "exists.json");
    fs.writeFileSync(f, "");
    try {
      const { output } = await runRepl([`saveTemplate llm "${f}"`, "exit"]);
      expect(output).to.contain(`File already exists: ${f}`);
      expect(fs.readFileSync(f, "utf8")).to.equal("");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("10: saveTemplate rejects a path-like template id", async function () {
    const { output } = await runRepl(["saveTemplate ../evil", "exit"]);
    expect(output).to.contain("Invalid template id");
  });

  it("11: one-shot bad JSON exits 1", async function () {
    const { output, code } = await runRepl([], {
      extraArgs: ["startTemplate", "llm", "{bad"],
      env: { AVOID_LOOP_RUN: "true" },
    });
    expect(code).to.equal(1);
    expect(output).to.contain("Program Error:");
    expect(output).to.contain("not valid JSON");
  });

  it("12: --dry-run passes the offline checks and only fails at the network", async function () {
    const { output } = await runRepl(["startTemplate llm --dry-run", "exit"]);
    expect(output).to.contain("Command error");
    expect(output).to.not.contain("Invalid option");
  });
});
