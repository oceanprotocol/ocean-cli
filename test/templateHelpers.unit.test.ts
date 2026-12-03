import { expect } from "chai";
import os from "os";
import {
  TemplateInfo,
  resolveTemplateStart,
  envAccessNeeds,
  buildServiceSpec,
  selectTemplates,
  templateSummaryLines,
  templateDetailLines,
  templatePlanLines,
  templatePlanData,
  parseSetPairs,
  mergeUserData,
  parseJsonObjectArg,
  missingRequiredEnvVars,
  validateUserData,
  findUnfilledPlaceholders,
} from "../src/templateHelpers.js";
import { validateServiceSpec } from "../src/jobSpec.js";

// Pure unit tests for the Service-templates helpers. No infra.

// Returns the thrown message, or fails if the call did not throw.
function grab(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error("expected the call to throw, but it did not");
}

// Ends in a hex letter so the case-insensitivity test (13a) actually exercises mixed case.
const TOKEN = "0x000000000000000000000000000000000000000a";
const OTHER_TOKEN = "0x0000000000000000000000000000000000000009";

const envWith = (cpuPrice: number) => ({
  consumerAddress: "0x0000000000000000000000000000000000000002",
  runningJobs: 0,
  resources: [
    { id: "cpu", type: "cpu", total: 32, min: 1, max: 32, inUse: 0 },
    { id: "ram", type: "ram", total: 128, min: 1, max: 128, inUse: 0 },
    { id: "disk", type: "disk", total: 500, min: 1, max: 500, inUse: 0 },
    {
      id: "gpu0",
      type: "gpu",
      kind: "discrete",
      total: 1,
      min: 0,
      max: 1,
      inUse: 0,
      description: "NVIDIA A6000",
      memoryTotal: "49140 MiB",
    },
    {
      id: "gpu1",
      type: "gpu",
      kind: "discrete",
      total: 1,
      min: 0,
      max: 1,
      inUse: 0,
      description: "NVIDIA A6000",
      memoryTotal: "49140 MiB",
    },
  ],
  fees: {
    "8996": [
      {
        feeToken: TOKEN,
        prices: [
          { id: "cpu", price: cpuPrice },
          { id: "ram", price: 0 },
          { id: "disk", price: 0 },
          { id: "gpu0", price: 2 },
          { id: "gpu1", price: 3 },
        ],
      },
    ],
  },
});
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const envs: any[] = [
  { id: "envB", ...envWith(5) },
  { id: "envA", ...envWith(1) },
  { id: "envC", ...envWith(1), features: { services: false } },
];

const llm: TemplateInfo = {
  id: "llm",
  name: "LLM",
  description: "line1\nline2",
  kind: "bundle",
  category: "llm",
  order: 2,
  image: "vllm/vllm-openai",
  tag: "latest",
  exposedPorts: [8000],
  entrypoint: ["/bin/bash", "-c"],
  command: ["x".repeat(300)],
  userConfigurableEnvVars: [
    { key: "PASS", required: true, sensitive: true, validation: "^\\S{4,}$" },
    { key: "TP" },
  ],
  recommendedResources: [
    { id: "cpu", recommended: 8, unit: "cores" },
    { id: "ram", recommended: 32, unit: "GB" },
    { id: "disk", recommended: 100, unit: "GB" },
    {
      kind: "discrete",
      type: "gpu",
      recommended: 40,
      unit: "GB",
      gpuCountEnv: "TP",
      layouts: [{ gpuCount: 1 }, { gpuCount: 2, vramPerGpu: 24 }],
    },
  ],
  includes: [{ name: "m", kind: "model", sizeGb: 30.9 }],
};
const web: TemplateInfo = {
  id: "web",
  image: "nginx",
  tag: "alpine",
  exposedPorts: [8080],
  unlisted: true,
};
const base = { templateId: "llm", templates: [llm, web], envs, chainId: 8996 };

describe("resolveTemplateStart", () => {
  it("1: picks cheapest env, plans resources and fills gpuCountEnv", () => {
    const r = resolveTemplateStart({ ...base, userData: { PASS: "secret" } });
    expect(r.env.id).to.equal("envA");
    expect(r.paymentToken).to.equal(TOKEN);
    expect(r.duration).to.equal(3600);
    expect(r.resources).to.deep.equal([
      { id: "cpu", amount: 8 },
      { id: "ram", amount: 30 },
      { id: "disk", amount: 94 },
      { id: "gpu0", amount: 1 },
    ]);
    expect(r.gpuCount).to.equal(1);
    expect(r.userData).to.deep.equal({ PASS: "secret", TP: "1" });
    expect(r.cost).to.equal(600);
    expect(r.notes).to.have.length(2);
    expect(r.notes[0]).to.contain("cheapest of 2");
    expect(r.notes[0]).to.contain("envB");
  });

  it("2: forced TP=2 books two GPUs", () => {
    const r = resolveTemplateStart({
      ...base,
      userData: { PASS: "secret", TP: "2" },
    });
    expect(r.resources.slice(-2)).to.deep.equal([
      { id: "gpu0", amount: 1 },
      { id: "gpu1", amount: 1 },
    ]);
    expect(r.cost).to.equal(780);
    expect(r.userData.TP).to.equal("2");
    expect(r.notes.some((n) => n.includes("Set TP="))).to.equal(false);
  });

  it("3: forced TP=3 fits nowhere", () => {
    const msg = grab(() =>
      resolveTemplateStart({ ...base, userData: { PASS: "secret", TP: "3" } }),
    );
    expect(msg).to.contain("No compute environment");
    expect(msg).to.contain("exactly 3 GPU(s)");
  });

  it("4: non-integer TP throws", () => {
    expect(() =>
      resolveTemplateStart({
        ...base,
        userData: { PASS: "secret", TP: "abc" },
      }),
    ).to.throw(/whole number/);
  });

  it("5: missing required PASS throws with guidance", () => {
    const msg = grab(() => resolveTemplateStart({ ...base }));
    expect(msg).to.contain("requires: PASS");
    expect(msg).to.contain("--set KEY=VALUE");
  });

  it("6: allowMissingRequired reports instead of throwing", () => {
    const r = resolveTemplateStart({ ...base, allowMissingRequired: true });
    expect(r.missingRequired).to.deep.equal(["PASS"]);
  });

  it("7: value failing the pattern throws without echoing the value", () => {
    let message = "";
    try {
      resolveTemplateStart({ ...base, userData: { PASS: "abc" } });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).to.contain('"PASS"');
    expect(message).to.contain("pattern");
    expect(message).to.not.contain("abc");
  });

  it("8: unknown template id lists available ids", () => {
    const msg = grab(() =>
      resolveTemplateStart({ ...base, templateId: "nope" }),
    );
    expect(msg).to.contain("not found");
    expect(msg).to.contain("llm, web");
  });

  it("9: explicit envB costs more and prints no cheapest note", () => {
    const r = resolveTemplateStart({
      ...base,
      envId: "envB",
      userData: { PASS: "secret" },
    });
    expect(r.env.id).to.equal("envB");
    expect(r.cost).to.equal(2520);
    expect(r.notes.some((n) => n.includes("cheapest"))).to.equal(false);
  });

  it("10: explicit env with services disabled throws", () => {
    const msg = grab(() =>
      resolveTemplateStart({
        ...base,
        envId: "envC",
        userData: { PASS: "secret" },
      }),
    );
    expect(msg).to.contain("Environment envC cannot run");
    expect(msg).to.contain("services are disabled");
  });

  it("11: explicit missing env throws", () => {
    expect(() => resolveTemplateStart({ ...base, envId: "missing" })).to.throw(
      /No compute environment matches id: missing/,
    );
  });

  it("12: no pricing on the chain throws", () => {
    expect(() =>
      resolveTemplateStart({
        ...base,
        chainId: 1,
        userData: { PASS: "secret" },
      }),
    ).to.throw(/no pricing on chain 1/);
  });

  it("13: unaccepted token throws", () => {
    expect(() =>
      resolveTemplateStart({
        ...base,
        paymentToken: OTHER_TOKEN,
        userData: { PASS: "secret" },
      }),
    ).to.throw(/does not accept token/);
  });

  it("13a: token casing is normalized to the env's own spelling", () => {
    const r = resolveTemplateStart({
      ...base,
      paymentToken: TOKEN.toUpperCase().replace("0X", "0x"),
      userData: { PASS: "secret" },
    });
    expect(r.paymentToken).to.equal(TOKEN);
  });

  it("14: explicit duration scales cost", () => {
    const r = resolveTemplateStart({
      ...base,
      duration: 7200,
      userData: { PASS: "secret" },
    });
    expect(r.duration).to.equal(7200);
    expect(r.cost).to.equal(1200);
  });

  it("15: default duration clamps up to the env minimum", () => {
    const r = resolveTemplateStart({
      ...base,
      envs: [{ id: "envA", ...envWith(1), minServiceDuration: 7200 }],
      userData: { PASS: "secret" },
    });
    expect(r.duration).to.equal(7200);
  });

  it("16: duration below the env minimum throws", () => {
    expect(() =>
      resolveTemplateStart({
        ...base,
        envs: [{ id: "envA", ...envWith(1), minServiceDuration: 7200 }],
        duration: 600,
        userData: { PASS: "secret" },
      }),
    ).to.throw(/below the environment minimum/);
  });

  it("17: explicit resources are used verbatim, no GPU planning", () => {
    const r = resolveTemplateStart({
      ...base,
      resources: [{ id: "cpu", amount: 2 }],
      userData: { PASS: "secret" },
    });
    expect(r.resources).to.deep.equal([{ id: "cpu", amount: 2 }]);
    expect(r.gpuCount).to.equal(null);
    expect(r.userData.TP).to.equal(undefined);
    expect(r.cost).to.equal(120);
  });

  it("17a: explicit resources that disagree with gpuCountEnv are rejected", () => {
    const msg = grab(() =>
      resolveTemplateStart({
        ...base,
        envId: "envA",
        resources: [
          { id: "cpu", amount: 2 },
          { id: "gpu0", amount: 1 },
        ],
        userData: { PASS: "secret", TP: "2" },
      }),
    );
    expect(msg).to.contain("book 1 GPU(s)");
    expect(msg).to.contain("TP is set to 2");
  });

  it("17b: explicit resources that match gpuCountEnv are accepted verbatim", () => {
    const r = resolveTemplateStart({
      ...base,
      envId: "envA",
      resources: [
        { id: "cpu", amount: 2 },
        { id: "gpu0", amount: 1 },
      ],
      userData: { PASS: "secret", TP: "1" },
    });
    expect(r.resources).to.deep.equal([
      { id: "cpu", amount: 2 },
      { id: "gpu0", amount: 1 },
    ]);
    expect(r.userData.TP).to.equal("1");
  });

  it("18: a minimal template gets a minimal request", () => {
    const r = resolveTemplateStart({ ...base, templateId: "web" });
    expect(r.resources).to.deep.equal([
      { id: "cpu", amount: 1 },
      { id: "ram", amount: 1 },
    ]);
    expect(r.cost).to.equal(60);
    expect(r.env.id).to.equal("envA");
  });

  it("19: several tokens with no --token throws", () => {
    const env = {
      id: "envA",
      ...envWith(1),
    };
    env.fees["8996"] = [
      ...env.fees["8996"],
      {
        feeToken: OTHER_TOKEN,
        prices: [
          { id: "cpu", price: 1 },
          { id: "gpu0", price: 2 },
        ],
      },
    ];
    const msg = grab(() =>
      resolveTemplateStart({
        ...base,
        envs: [env],
        userData: { PASS: "secret" },
      }),
    );
    expect(msg).to.contain("several payment tokens");
    expect(msg).to.contain("--token");
  });
});

describe("environment access", () => {
  const ME = "0x00000000000000000000000000000000000000Aa";
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const withAccess = (access: unknown): any => ({
    id: "x",
    ...envWith(1),
    access,
  });

  it("19a: denied env is skipped, no cheapest note when one remains", () => {
    const r = resolveTemplateStart({
      ...base,
      userData: { PASS: "secret" },
      envAccess: { envA: "denied" },
    });
    expect(r.env.id).to.equal("envB");
    expect(r.notes.some((n) => n.includes("cheapest"))).to.equal(false);
  });

  it("19b: a verified env beats a cheaper unknown one", () => {
    const r = resolveTemplateStart({
      ...base,
      userData: { PASS: "secret" },
      envAccess: { envA: "unknown" },
    });
    expect(r.env.id).to.equal("envB");
    expect(r.notes[0]).to.contain("cheapest of 2");
    expect(r.notes[0]).to.contain("envA");
  });

  it("19c: unknown chosen prints a could-not-verify note", () => {
    const r = resolveTemplateStart({
      ...base,
      userData: { PASS: "secret" },
      envAccess: { envA: "unknown", envB: "denied" },
    });
    expect(r.env.id).to.equal("envA");
    expect(
      r.notes.some((n) => n.includes("Could not verify your access to envA")),
    ).to.equal(true);
  });

  it("19d: all denied throws listing each reason", () => {
    let message = "";
    try {
      resolveTemplateStart({
        ...base,
        userData: { PASS: "secret" },
        envAccess: { envA: "denied", envB: "denied" },
      });
    } catch (e) {
      message = (e as Error).message;
    }
    const accessHits = message.match(/not on this environment's access list/g);
    expect(accessHits).to.have.length(2);
    expect(message).to.contain("services are disabled");
  });

  it("19e: explicit denied env throws", () => {
    const msg = grab(() =>
      resolveTemplateStart({
        ...base,
        envId: "envA",
        envAccess: { envA: "denied" },
      }),
    );
    expect(msg).to.contain("Environment envA cannot run");
    expect(msg).to.contain("access list");
  });

  it("19f: open access needs", () => {
    const expected = { open: true, addressListed: false, lists: [] };
    expect(envAccessNeeds(withAccess(undefined), ME)).to.deep.equal(expected);
    expect(
      envAccessNeeds(withAccess({ addresses: [], accessLists: null }), ME),
    ).to.deep.equal(expected);
  });

  it("19g: address-listed plus an access-list contract", () => {
    expect(
      envAccessNeeds(
        withAccess({
          addresses: [ME.toLowerCase()],
          accessLists: [
            { "8453": ["0xcb7Db55Ca9Aa9C3b25F5Bc266da63317fa02086a"] },
          ],
        }),
        ME,
      ),
    ).to.deep.equal({
      open: false,
      addressListed: true,
      lists: [
        {
          chainId: 8453,
          address: "0xcb7Db55Ca9Aa9C3b25F5Bc266da63317fa02086a",
        },
      ],
    });
  });

  it("19h: address allow-list we are not on", () => {
    const needs = envAccessNeeds(
      withAccess({ addresses: ["0x0000000000000000000000000000000000000003"] }),
      ME,
    );
    expect(needs.open).to.equal(false);
    expect(needs.addressListed).to.equal(false);
    expect(needs.lists).to.be.empty;
  });
});

describe("buildServiceSpec", () => {
  const resolve = (templateId: string, extra = {}) =>
    resolveTemplateStart({
      ...base,
      templateId,
      allowMissingRequired: true,
      ...extra,
    });

  it("20: self-contained spec with placeholder for required var", () => {
    const { spec, dockerfileContent } = buildServiceSpec(resolve("llm"));
    expect(Object.keys(spec)).to.deep.equal([
      "env",
      "duration",
      "paymentToken",
      "chainId",
      "image",
      "tag",
      "ports",
      "cmd",
      "entrypoint",
      "resources",
      "userData",
    ]);
    expect(spec.image).to.equal("vllm/vllm-openai");
    expect(spec.tag).to.equal("latest");
    expect(spec.ports).to.deep.equal([8000]);
    expect(spec.userData).to.deep.equal({ TP: "1", PASS: "REPLACE_ME" });
    expect(spec).to.not.have.property("template");
    expect(dockerfileContent).to.equal(undefined);
  });

  it("21: reference mode writes template id and outputBucketId", () => {
    const { spec } = buildServiceSpec(resolve("llm"), {
      reference: true,
      outputBucketId: "b1",
    });
    expect(spec.template).to.equal("llm");
    expect(spec).to.not.have.property("image");
    expect(spec).to.not.have.property("tag");
    expect(spec).to.not.have.property("ports");
    expect(spec).to.not.have.property("cmd");
    expect(spec).to.not.have.property("entrypoint");
    expect(spec.outputBucketId).to.equal("b1");
  });

  it("22: a minimal template yields a minimal spec with no userData", () => {
    const { spec } = buildServiceSpec(resolve("web"));
    expect(spec).to.deep.equal({
      env: "envA",
      duration: 3600,
      paymentToken: TOKEN,
      chainId: 8996,
      image: "nginx",
      tag: "alpine",
      ports: [8080],
      resources: [
        { id: "cpu", amount: 1 },
        { id: "ram", amount: 1 },
      ],
    });
  });

  it("23: a Dockerfile template writes a relative path and extra files", () => {
    const built: TemplateInfo = {
      id: "built",
      image: "my",
      dockerfile: "FROM alpine\n",
      additionalDockerFiles: { "a.txt": "x" },
      exposedPorts: [80],
    };
    const r = resolveTemplateStart({
      templateId: "built",
      templates: [built],
      envs,
      chainId: 8996,
      allowMissingRequired: true,
    });
    const { spec, dockerfileContent } = buildServiceSpec(r, {
      dockerfileRelPath: "./built.Dockerfile",
    });
    expect(spec.dockerfile).to.equal("./built.Dockerfile");
    expect(dockerfileContent).to.equal("FROM alpine\n");
    expect(spec.additionalDockerFiles).to.deep.equal({ "a.txt": "x" });
    expect(spec).to.not.have.property("tag");
  });

  it("24: a Dockerfile template without a path throws", () => {
    const built: TemplateInfo = {
      id: "built",
      image: "my",
      dockerfile: "FROM alpine\n",
      exposedPorts: [80],
    };
    const r = resolveTemplateStart({
      templateId: "built",
      templates: [built],
      envs,
      chainId: 8996,
      allowMissingRequired: true,
    });
    expect(() => buildServiceSpec(r)).to.throw(/dockerfileRelPath/);
  });

  it("25: the generated spec round-trips through validateServiceSpec", () => {
    const { spec } = buildServiceSpec(resolve("llm"));
    const { errors } = validateServiceSpec(spec, { baseDir: os.tmpdir() });
    expect(errors).to.be.empty;
  });
});

describe("listing helpers", () => {
  it("26: listed templates hide unlisted ones", () => {
    const { shown, hiddenUnlisted } = selectTemplates([llm, web]);
    expect(shown.map((t) => t.id)).to.deep.equal(["llm"]);
    expect(hiddenUnlisted).to.equal(1);
  });

  it("27: ordered entry comes first with unlisted included", () => {
    const { shown } = selectTemplates([web, llm], { includeUnlisted: true });
    expect(shown.map((t) => t.id)).to.deep.equal(["llm", "web"]);
  });

  it("28: category filter", () => {
    const { shown, hiddenUnlisted } = selectTemplates([llm, web], {
      category: "llm",
      includeUnlisted: true,
    });
    expect(shown.map((t) => t.id)).to.deep.equal(["llm"]);
    expect(hiddenUnlisted).to.equal(0);
  });

  it("29: absent kind counts as service", () => {
    const { shown } = selectTemplates([llm, web], {
      kind: "service",
      includeUnlisted: true,
    });
    expect(shown.map((t) => t.id)).to.deep.equal(["web"]);
  });

  it("30: summary lines", () => {
    const lines = templateSummaryLines(llm, ["envA"]);
    expect(lines[0]).to.equal("llm — LLM   [bundle · llm]");
    expect(lines).to.include(
      "  recommended: cpu 8 cores, ram 32 GB, disk 100 GB, gpu 40 GB VRAM (1 GPU | 2 x 24 GB)",
    );
    expect(lines).to.include("  variables: PASS (required, sensitive), TP");
    expect(lines[lines.length - 1]).to.equal("  compatible environments: envA");
    expect(lines.every((l) => l.length <= 200)).to.equal(true);
  });

  it("31: no compatible environments", () => {
    const lines = templateSummaryLines(web, []);
    expect(lines[lines.length - 1]).to.contain("compatible environments: none");
  });

  it("32: detail lines", () => {
    const text = templateDetailLines(llm, [
      { envId: "envA", reason: null },
      { envId: "envC", reason: "services are disabled" },
    ]).join("\n");
    expect(text).to.contain("(304 characters, --full prints all)");
    expect(text).to.contain("includes (30.9 GB to download):");
    expect(text).to.contain("GPU count variable: TP");
    expect(text).to.contain("must match ^\\S{4,}$");
    expect(text).to.contain("- envA: fits");
    expect(text).to.contain("- envC: services are disabled");
  });

  it("33: detail lines with full print the whole command", () => {
    const text = templateDetailLines(
      llm,
      [{ envId: "envA", reason: null }],
      true,
    ).join("\n");
    expect(text).to.contain("x".repeat(300));
    expect(text).to.not.contain("--full prints all");
  });

  it("34: plan lines show keys, never values", () => {
    const r = resolveTemplateStart({ ...base, userData: { PASS: "secret" } });
    const text = templatePlanLines(r).join("\n");
    expect(text).to.contain("Variables:    PASS, TP");
    expect(text).to.not.contain("secret");
  });

  it("34b: plan DATA (JSON envelope) carries variable keys only, never values", () => {
    const r = resolveTemplateStart({ ...base, userData: { PASS: "secret" } });
    const data = templatePlanData(r);
    // Keys are exposed...
    expect(data.variableKeys).to.have.members(["PASS", "TP"]);
    // ...but the object has no `userData`, and no value leaks when serialized.
    expect(data).to.not.have.property("userData");
    expect(JSON.stringify(data)).to.not.contain("secret");
  });
});

describe("variables", () => {
  it("35: parseSetPairs keeps = in the value and allows empty", () => {
    expect(parseSetPairs(["A=b=c", "B="])).to.deep.equal({ A: "b=c", B: "" });
  });

  it("36: parseSetPairs rejects a bare value without echoing it", () => {
    let message = "";
    try {
      parseSetPairs(["topsecret"]);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).to.contain("entry #1");
    expect(message).to.not.contain("topsecret");
  });

  it("37: parseSetPairs with no args", () => {
    expect(parseSetPairs()).to.deep.equal({});
  });

  it("38: mergeUserData later wins, undefined skipped", () => {
    expect(mergeUserData({ a: 1, b: 1 }, undefined, { b: 2 })).to.deep.equal({
      a: 1,
      b: 2,
    });
  });

  it("39: parseJsonObjectArg rejects arrays and bad json", () => {
    expect(() => parseJsonObjectArg("--user-data", "[1]")).to.throw(
      /--user-data/,
    );
    expect(() => parseJsonObjectArg("--user-data", "{bad")).to.throw(
      /--user-data/,
    );
  });

  it("40: missingRequiredEnvVars treats empty string as missing", () => {
    expect(missingRequiredEnvVars(llm, { PASS: "" })).to.deep.equal(["PASS"]);
  });

  it("41: validateUserData exempts the placeholder", () => {
    expect(() => validateUserData(llm, { PASS: "REPLACE_ME" })).to.not.throw();
  });

  it("42: findUnfilledPlaceholders flags only exact REPLACE_ME values", () => {
    expect(
      findUnfilledPlaceholders({ PASS: "REPLACE_ME", X: "ok" }),
    ).to.deep.equal(["PASS"]);
    expect(findUnfilledPlaceholders({})).to.deep.equal([]);
    expect(findUnfilledPlaceholders(undefined)).to.deep.equal([]);
    // A value that merely contains the placeholder as a substring is not flagged.
    expect(findUnfilledPlaceholders({ X: "xREPLACE_MEx" })).to.deep.equal([]);
  });
});

describe("remembered-env (envIsDefault) fallback", () => {
  it("43: a missing default env falls back to automatic selection", () => {
    const r = resolveTemplateStart({
      ...base,
      envId: "missing",
      envIsDefault: true,
      userData: { PASS: "secret" },
    });
    expect(r.env.id).to.equal("envA");
    expect(
      r.notes.some((n) => n.includes('remembered environment "missing"')),
    ).to.equal(true);
  });

  it("44: an unusable default env (services disabled) falls back too", () => {
    const r = resolveTemplateStart({
      ...base,
      envId: "envC",
      envIsDefault: true,
      userData: { PASS: "secret" },
    });
    expect(r.env.id).to.equal("envA");
    expect(
      r.notes.some((n) => n.includes('remembered environment "envC"')),
    ).to.equal(true);
  });

  it("45: an explicit missing env (not default) still throws", () => {
    expect(() =>
      resolveTemplateStart({
        ...base,
        envId: "missing",
        envIsDefault: false,
        userData: { PASS: "secret" },
      }),
    ).to.throw(/No compute environment matches id: missing/);
  });
});
