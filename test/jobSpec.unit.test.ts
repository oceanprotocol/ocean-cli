import { expect } from "chai";
import fs from "fs";
import os from "os";
import path from "path";
import { ethers } from "ethers";
import {
  validateComputeSpec,
  validateServiceSpec,
  computeSpecToInputs,
  serviceSpecToInputs,
  readJsonSpecFile,
  loadComputeSpec,
  loadServiceSpec,
  loadServiceOverrides,
  formatSpecErrors,
  expandHome,
  parseServiceMetadata,
  serviceMetadataError,
  serviceStartMetadata,
  templateServiceMetadata,
  MAX_SERVICE_METADATA_SIZE,
  SpecError,
} from "../src/jobSpec.js";
import { parseComputeInput } from "../src/helpers.js";

const ADDR = "0x0000000000000000000000000000000000000001";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Raw = Record<string, any>;
const paths = (r: { errors: SpecError[] }) => r.errors.map((e) => e.path);
const msgOf = (r: { errors: SpecError[] }, p: string) =>
  r.errors.find((e) => e.path === p)?.message ?? "";

const validPaid = (extra: Raw = {}): Raw => ({
  datasets: ["did:op:a"],
  algorithm: "did:op:b",
  maxJobDuration: 900,
  paymentToken: ADDR,
  resources: [],
  ...extra,
});

describe("jobSpec", function () {
  let tmpDir: string;
  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ocean-cli-jobspec-"));
  });
  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe("validateComputeSpec (paid)", () => {
    const v = (raw: Raw) => validateComputeSpec(raw, { free: false });

    it("1 accepts a minimal valid spec", () => {
      const r = v(validPaid());
      expect(r.errors).to.deep.equal([]);
      expect(r.value!.datasets).to.deep.equal(["did:op:a"]);
      expect(r.value!.env).to.equal(undefined);
    });

    it("2 accepts a full valid spec with $schema", () => {
      const r = v({
        $schema: "x",
        datasets: [
          "did:op:a",
          {
            fileObject: { type: "url", url: "https://e.com/d", method: "GET" },
          },
        ],
        algorithm: "did:op:b",
        env: "0xenv",
        maxJobDuration: 3600,
        paymentToken: ADDR,
        resources: [{ id: "cpu", amount: 3 }],
        chainId: 8453,
        output: { remoteStorage: { type: "s3" } },
        serviceIds: ["svc", null],
        algoServiceId: "algosvc",
        subsidyProviders: [ADDR],
        accept: true,
      });
      expect(r.errors).to.deep.equal([]);
    });

    it("3 reports every missing required key at once", () => {
      const r = v({});
      expect(paths(r)).to.include.members([
        "datasets",
        "algorithm",
        "maxJobDuration",
        "paymentToken",
        "resources",
      ]);
    });

    it("4 datasets must be an array", () => {
      const r = v(validPaid({ datasets: "did:op:a" }));
      expect(paths(r)).to.include("datasets");
      expect(msgOf(r, "datasets")).to.contain("must be an array");
    });

    it("5 raw dataset needs fileObject", () => {
      expect(paths(v(validPaid({ datasets: [{}] })))).to.include(
        "datasets[0].fileObject",
      );
    });

    it("6 dataset entry of wrong type", () => {
      expect(paths(v(validPaid({ datasets: [5] })))).to.include("datasets[0]");
    });

    it("7 empty datasets are fine", () => {
      expect(v(validPaid({ datasets: [] })).errors).to.deep.equal([]);
    });

    it("8 raw algorithm with meta.rawcode", () => {
      const r = v(validPaid({ algorithm: { meta: { rawcode: "print(1)" } } }));
      expect(r.errors).to.deep.equal([]);
    });

    it("9 raw algorithm without fileObject or rawcode", () => {
      expect(paths(v(validPaid({ algorithm: { meta: {} } })))).to.include(
        "algorithm",
      );
    });

    for (const bad of [0, -5, 1.5, "900"]) {
      it(`10 maxJobDuration ${JSON.stringify(bad)} is rejected`, () => {
        expect(paths(v(validPaid({ maxJobDuration: bad })))).to.include(
          "maxJobDuration",
        );
      });
    }

    it("11 invalid paymentToken", () => {
      expect(paths(v(validPaid({ paymentToken: "0x123" })))).to.include(
        "paymentToken",
      );
    });

    it("12 resource amount wrong type", () => {
      const r = v(validPaid({ resources: [{ id: "cpu", amount: "1" }] }));
      expect(paths(r)).to.include("resources[0].amount");
      expect(msgOf(r, "resources[0].amount")).to.contain("got string");
    });

    it("13 duplicate resource id", () => {
      const r = v(
        validPaid({
          resources: [
            { id: "cpu", amount: 1 },
            { id: "cpu", amount: 2 },
          ],
        }),
      );
      expect(paths(r)).to.include("resources[1].id");
      expect(msgOf(r, "resources[1].id")).to.contain("duplicate");
    });

    it("14 serviceIds length mismatch", () => {
      const r = v(validPaid({ datasets: ["a", "b"], serviceIds: ["a"] }));
      expect(paths(r)).to.include("serviceIds");
      expect(msgOf(r, "serviceIds")).to.contain("1-1");
    });

    it("15 serviceIds with null placeholder", () => {
      const r = v(validPaid({ datasets: ["a", "b"], serviceIds: ["a", null] }));
      expect(r.errors).to.deep.equal([]);
    });

    it("15b serviceIds entry with a comma is rejected", () => {
      const r = v(
        validPaid({ datasets: ["a", "b"], serviceIds: ["a,b", null] }),
      );
      expect(paths(r)).to.include("serviceIds[0]");
      expect(msgOf(r, "serviceIds[0]")).to.contain("comma");
    });

    it("16 subsidyProviders tri-state", () => {
      expect(v(validPaid()).value!.subsidyProviders).to.equal(undefined);
      expect(
        v(validPaid({ subsidyProviders: [] })).value!.subsidyProviders,
      ).to.deep.equal([]);
      expect(
        v(validPaid({ subsidyProviders: "none" })).value!.subsidyProviders,
      ).to.deep.equal([]);
      expect(
        v(validPaid({ subsidyProviders: "NONE" })).value!.subsidyProviders,
      ).to.deep.equal([]);
      const lower = "0x" + "ab".repeat(20);
      expect(
        v(validPaid({ subsidyProviders: [lower] })).value!.subsidyProviders,
      ).to.deep.equal([ethers.getAddress(lower)]);
    });

    it("17 invalid subsidy provider address", () => {
      expect(paths(v(validPaid({ subsidyProviders: ["nope"] })))).to.include(
        "subsidyProviders[0]",
      );
    });

    it("18 suggests close key names", () => {
      const r = v(validPaid({ maxJobDuraton: 5 }));
      expect(paths(r)).to.include("maxJobDuraton");
      expect(msgOf(r, "maxJobDuraton")).to.contain(
        'did you mean "maxJobDuration"',
      );
    });

    it("19 suggests alias names", () => {
      const r = v(validPaid({ token: ADDR }));
      expect(msgOf(r, "token")).to.contain('did you mean "paymentToken"');
    });

    it("20 null equals absent", () => {
      const r = v(validPaid({ env: null, chainId: null }));
      expect(r.errors).to.deep.equal([]);
    });

    it("21 accept must be boolean", () => {
      expect(paths(v(validPaid({ accept: "true" })))).to.include("accept");
    });

    it("22 never echoes a value from the file", () => {
      const r = v(validPaid({ output: "TOPSECRET" }));
      expect(paths(r)).to.include("output");
      expect(msgOf(r, "output")).to.contain("got string");
      expect(formatSpecErrors("/x.json", r.errors)).to.not.contain("TOPSECRET");
    });

    it("22a buckets: object + string forms, mode defaults to ro-less entry", () => {
      const r = v(
        validPaid({
          buckets: [
            "b1",
            "b2:rw",
            { bucketId: "b3" },
            { bucketId: "b4", mode: "ro" },
          ],
        }),
      );
      expect(r.errors).to.deep.equal([]);
      expect(r.value!.buckets).to.deep.equal([
        { bucketId: "b1" },
        { bucketId: "b2", mode: "rw" },
        { bucketId: "b3" },
        { bucketId: "b4", mode: "ro" },
      ]);
    });

    it("22b buckets empty array is treated as none (undefined)", () => {
      expect(v(validPaid({ buckets: [] })).value!.buckets).to.equal(undefined);
    });

    it("22c buckets must be an array", () => {
      const r = v(validPaid({ buckets: "b1" }));
      expect(paths(r)).to.include("buckets");
    });

    it("22d bucket string with a bad mode rejected", () => {
      const r = v(validPaid({ buckets: ["b1:rx"] }));
      expect(paths(r)).to.include("buckets[0]");
      expect(msgOf(r, "buckets[0]")).to.contain("ro");
    });

    it("22e bucket string with an extra colon rejected", () => {
      expect(paths(v(validPaid({ buckets: ["b1:rw:oops"] })))).to.include(
        "buckets[0]",
      );
    });

    it("22f bucket object with a bad mode rejected", () => {
      const r = v(validPaid({ buckets: [{ bucketId: "b1", mode: "rx" }] }));
      expect(paths(r)).to.include("buckets[0].mode");
    });

    it("22g bucket object missing bucketId rejected", () => {
      const r = v(validPaid({ buckets: [{ mode: "rw" }] }));
      expect(paths(r)).to.include("buckets[0].bucketId");
    });

    it("22h bucket object with an unknown key rejected", () => {
      const r = v(validPaid({ buckets: [{ bucketId: "b1", mnt: "x" }] }));
      expect(paths(r)).to.include("buckets[0].mnt");
      expect(msgOf(r, "buckets[0].mnt")).to.contain("unknown key");
    });
  });

  describe("validateComputeSpec (free)", () => {
    const v = (raw: Raw) => validateComputeSpec(raw, { free: true });
    it("23 minimal free spec", () => {
      expect(v({ datasets: [], algorithm: "did:op:b" }).errors).to.deep.equal(
        [],
      );
    });
    it("24 rejects paid-only keys", () => {
      const r = v({ datasets: [], algorithm: "did:op:b", paymentToken: ADDR });
      expect(paths(r)).to.include("paymentToken");
      expect(msgOf(r, "paymentToken")).to.contain(
        "not valid for startFreeCompute",
      );
    });
    it("24a a free spec may declare buckets", () => {
      const r = v({
        datasets: [],
        algorithm: "did:op:b",
        buckets: ["b1:rw"],
      });
      expect(r.errors).to.deep.equal([]);
      expect(r.value!.buckets).to.deep.equal([{ bucketId: "b1", mode: "rw" }]);
    });
  });

  describe("computeSpecToInputs", () => {
    const toInputs = (raw: Raw) => {
      const r = validateComputeSpec(raw, { free: false });
      expect(r.errors).to.deep.equal([]);
      return computeSpecToInputs(r.value!);
    };

    it("25 DID-only datasets round-trip through parseComputeInput", () => {
      const i = toInputs(validPaid({ datasets: ["did:op:a", "did:op:c"] }));
      expect(parseComputeInput(i.dsDids)).to.deep.equal([
        "did:op:a",
        "did:op:c",
      ]);
      expect(i.aDid).to.equal("did:op:b");
    });

    it("26 mixed and raw inputs round-trip", () => {
      const datasets = [
        "did:op:a",
        { fileObject: { type: "url", url: "https://e.com/d", method: "GET" } },
      ];
      const algorithm = { fileObject: { type: "url", url: "https://e.com/a" } };
      const i = toInputs(validPaid({ datasets, algorithm }));
      expect(parseComputeInput(i.dsDids)).to.deep.equal(datasets);
      expect(parseComputeInput(i.aDid)[0]).to.deep.equal(algorithm);
    });

    it("27 empty datasets", () => {
      const i = toInputs(validPaid({ datasets: [] }));
      expect(i.dsDids).to.equal("[]");
      expect(parseComputeInput("[]")).to.deep.equal([]);
    });

    it("28 null serviceIds become placeholders", () => {
      const i = toInputs(
        validPaid({
          datasets: ["a", "b", "c"],
          serviceIds: ["s0", null, "s2"],
        }),
      );
      expect(i.svcIds).to.equal("s0,,s2");
    });

    it("29 defaults for absent service ids", () => {
      const i = toInputs(validPaid());
      expect(i.svcIds).to.equal("");
      expect(i.algoSvcId).to.equal("");
    });

    it("30 scalar conversions", () => {
      const i = toInputs(validPaid());
      expect(i.jobDuration).to.equal("900");
      expect(i.res).to.equal("[]");
      expect(i.outputLocation).to.equal(undefined);
    });

    it("30a buckets pass through to the inputs", () => {
      const i = toInputs(
        validPaid({ buckets: ["b1", { bucketId: "b2", mode: "rw" }] }),
      );
      expect(i.buckets).to.deep.equal([
        { bucketId: "b1" },
        { bucketId: "b2", mode: "rw" },
      ]);
    });

    it("30b absent buckets are undefined", () => {
      expect(toInputs(validPaid()).buckets).to.equal(undefined);
    });
  });

  describe("validateServiceSpec", () => {
    const v = (raw: Raw) => validateServiceSpec(raw, { baseDir: tmpDir });
    const base = (extra: Raw = {}): Raw => ({
      env: "e",
      duration: 600,
      paymentToken: ADDR,
      image: "nginx",
      ...extra,
    });

    it("31 minimal valid", () => {
      expect(v(base()).errors).to.deep.equal([]);
    });

    it("32 reports missing required keys", () => {
      expect(paths(v({}))).to.include.members([
        "env",
        "duration",
        "paymentToken",
        "template",
      ]);
    });

    it("33 template and image together", () => {
      const r = v(base({ template: "t" }));
      expect(paths(r)).to.include("template");
      expect(msgOf(r, "template")).to.contain("not both");
    });

    it("34 tag and checksum together", () => {
      const r = v(base({ tag: "x", checksum: "sha256:abc" }));
      expect(r.errors.length).to.equal(1);
      expect(r.errors[0].message).to.contain("at most one");
    });

    for (const bad of [[0], [70000], ["80"]]) {
      it(`35 ports ${JSON.stringify(bad)} rejected`, () => {
        expect(paths(v(base({ ports: bad })))).to.include("ports[0]");
      });
    }

    it("35a ports legacy number form normalised to {containerPort}", () => {
      const r = v(base({ ports: [8080, 8888] }));
      expect(r.errors).to.deep.equal([]);
      expect(r.value!.ports).to.deep.equal([
        { containerPort: 8080 },
        { containerPort: 8888 },
      ]);
    });

    it("35b ports object form (pinned + auto) normalised", () => {
      const r = v(
        base({
          ports: [
            { containerPort: 8080, hostPort: 30010 },
            { containerPort: 8888 },
          ],
        }),
      );
      expect(r.errors).to.deep.equal([]);
      expect(r.value!.ports).to.deep.equal([
        { containerPort: 8080, hostPort: 30010 },
        { containerPort: 8888 },
      ]);
    });

    it("35c ports mixed number + object form", () => {
      const r = v(
        base({ ports: [8080, { containerPort: 8081, hostPort: 30011 }] }),
      );
      expect(r.errors).to.deep.equal([]);
      expect(r.value!.ports).to.deep.equal([
        { containerPort: 8080 },
        { containerPort: 8081, hostPort: 30011 },
      ]);
    });

    it("35d ports object with bad containerPort", () => {
      expect(
        paths(v(base({ ports: [{ containerPort: 0, hostPort: 30010 }] }))),
      ).to.include("ports[0].containerPort");
    });

    it("35e ports object with bad hostPort", () => {
      expect(
        paths(v(base({ ports: [{ containerPort: 8080, hostPort: 70000 }] }))),
      ).to.include("ports[0].hostPort");
    });

    it("35f ports item of wrong type rejected", () => {
      const r = v(base({ ports: [true] }));
      expect(paths(r)).to.include("ports[0]");
      expect(msgOf(r, "ports[0]")).to.contain("containerPort");
    });

    it("35g duplicate containerPort rejected (consistent with --ports)", () => {
      const r = v(
        base({ ports: [8080, { containerPort: 8080, hostPort: 30010 }] }),
      );
      expect(paths(r)).to.include("ports[1]");
      expect(msgOf(r, "ports[1]")).to.contain("duplicate");
    });

    it("35g2 duplicate hostPort rejected (consistent with --ports)", () => {
      const r = v(
        base({
          ports: [
            { containerPort: 8080, hostPort: 30010 },
            { containerPort: 9090, hostPort: 30010 },
          ],
        }),
      );
      expect(paths(r)).to.include("ports[1].hostPort");
      expect(msgOf(r, "ports[1].hostPort")).to.contain("duplicate");
    });

    it("35h unknown key inside a ports object rejected (dropped-pin typo)", () => {
      const r = v(base({ ports: [{ containerPort: 8080, hostport: 30010 }] }));
      expect(paths(r)).to.include("ports[0].hostport");
      expect(msgOf(r, "ports[0].hostport")).to.contain("unknown key");
    });

    it("35i accepts boundary container/host ports 1 and 65535", () => {
      const r = v(base({ ports: [{ containerPort: 1, hostPort: 65535 }] }));
      expect(r.errors).to.deep.equal([]);
      expect(r.value!.ports).to.deep.equal([
        { containerPort: 1, hostPort: 65535 },
      ]);
    });

    it("36 cmd must be strings", () => {
      expect(paths(v(base({ cmd: ["a", 1] })))).to.include("cmd[1]");
    });

    it("35j buckets: string + object forms accepted", () => {
      const r = v(
        base({ buckets: ["b1:ro", { bucketId: "b2", mode: "rw" }, "b3"] }),
      );
      expect(r.errors).to.deep.equal([]);
      expect(r.value!.buckets).to.deep.equal([
        { bucketId: "b1", mode: "ro" },
        { bucketId: "b2", mode: "rw" },
        { bucketId: "b3" },
      ]);
    });

    it("35k buckets empty array treated as none", () => {
      expect(v(base({ buckets: [] })).value!.buckets).to.equal(undefined);
    });

    it("35l bucket with a bad mode rejected", () => {
      expect(
        paths(v(base({ buckets: [{ bucketId: "b1", mode: "x" }] }))),
      ).to.include("buckets[0].mode");
    });

    it("35m bucket of wrong type rejected", () => {
      const r = v(base({ buckets: [5] }));
      expect(paths(r)).to.include("buckets[0]");
    });

    it("37 userData and userDataFile together", () => {
      fs.writeFileSync(path.join(tmpDir, "ud.json"), "{}");
      const r = v(base({ userData: { A: "b" }, userDataFile: "ud.json" }));
      expect(paths(r)).to.include("userDataFile");
      expect(msgOf(r, "userDataFile")).to.contain("not both");
    });

    it("38 dockerfile resolved against baseDir", () => {
      fs.writeFileSync(path.join(tmpDir, "Dockerfile"), "FROM scratch");
      const r = v(base({ dockerfile: "Dockerfile" }));
      expect(r.errors).to.deep.equal([]);
      expect(r.value!.dockerfile).to.equal(path.join(tmpDir, "Dockerfile"));
    });

    it("39 missing dockerfile", () => {
      const r = v(base({ dockerfile: "missing" }));
      expect(paths(r)).to.include("dockerfile");
      expect(msgOf(r, "dockerfile")).to.contain("file not found");
    });

    it("40 additionalDockerFiles values must be strings", () => {
      expect(
        paths(v(base({ additionalDockerFiles: { "a.txt": 1 } }))),
      ).to.include("additionalDockerFiles.a.txt");
    });

    it("41 wait and timeout", () => {
      const r = v(base({ wait: false, timeout: 30 }));
      expect(r.value!.wait).to.equal(false);
      expect(r.value!.timeout).to.equal(30);
    });

    it("53 metadata: flat scalars accepted", () => {
      const metadata = { appType: "template", appId: "t", n: 1, ok: true };
      const r = v(base({ metadata }));
      expect(r.errors).to.deep.equal([]);
      expect(r.value!.metadata).to.deep.equal(metadata);
    });

    for (const [label, bad] of [
      ["array", ["a"]],
      ["string", "x"],
      ["nested object", { a: { b: 1 } }],
      ["array value", { a: [1] }],
    ] as const) {
      it(`54 metadata ${label} rejected`, () => {
        expect(paths(v(base({ metadata: bad })))).to.include("metadata");
      });
    }

    it("55 metadata over the node's 1 KB cap rejected", () => {
      const r = v(
        base({ metadata: { k: "x".repeat(MAX_SERVICE_METADATA_SIZE) } }),
      );
      expect(msgOf(r, "metadata")).to.contain("at most 1024");
    });

    it("41b waitReady true/false pass through", () => {
      expect(v(base({ waitReady: true })).value!.waitReady).to.equal(true);
      expect(v(base({ waitReady: false })).value!.waitReady).to.equal(false);
    });

    it("41c waitReady omitted is undefined (not false)", () => {
      expect(v(base()).value!.waitReady).to.equal(undefined);
    });

    it("41d waitReady must be a boolean (non-boolean rejected, value not echoed)", () => {
      const r = v(base({ waitReady: "yes" }));
      expect(r.errors.length).to.be.greaterThan(0);
      const msg = JSON.stringify(r.errors);
      expect(msg).to.include("waitReady");
      expect(msg).to.not.include("yes"); // spec values may hold secrets
    });

    it("41e an unknown key is still rejected alongside waitReady", () => {
      const r = v(base({ waitReady: true, bogusKey: 1 }));
      expect(JSON.stringify(r.errors)).to.include("bogusKey");
    });
  });

  describe("service metadata (--metadata)", () => {
    it("56 parses a flat object", () => {
      expect(
        parseServiceMetadata("--metadata", '{"appType":"service","appId":"b"}'),
      ).to.deep.equal({ appType: "service", appId: "b" });
    });

    it("57 rejects invalid JSON naming the flag", () => {
      expect(() => parseServiceMetadata("--metadata", "{bad")).to.throw(
        /--metadata must be a JSON object/,
      );
    });

    it("58 rejects non-scalar values naming the key", () => {
      expect(() => parseServiceMetadata("--metadata", '{"a":null}')).to.throw(
        /value of "a"/,
      );
    });

    it("61 template labels follow the dashboard rule", () => {
      expect(
        templateServiceMetadata({ id: "c", kind: "curated", service: "vllm" }),
      ).to.deep.equal({ appType: "template", appId: "c" });
      expect(
        templateServiceMetadata({ id: "b", kind: "bundle", service: "comfyui" }),
      ).to.deep.equal({ appType: "template", appId: "b" });
      // A bare service, a pre-kind template, or a bundle without a parent service.
      for (const t of [
        { id: "vllm", kind: "service" },
        { id: "jupyter" },
        { id: "x", kind: "bundle", service: "" },
      ]) {
        expect(templateServiceMetadata(t)).to.deep.equal({
          appType: "service",
          appId: t.id,
        });
      }
    });

    it("62 start metadata: template labels, --metadata on top", () => {
      const t = { id: "c", kind: "curated", service: "vllm" };
      expect(serviceStartMetadata(t, undefined)).to.deep.equal({
        appType: "template",
        appId: "c",
      });
      expect(
        serviceStartMetadata(t, { appId: "override", team: "qa" }),
      ).to.deep.equal({ appType: "template", appId: "override", team: "qa" });
      // An --image start carries only what the user passed.
      expect(serviceStartMetadata(undefined, undefined)).to.equal(undefined);
      expect(serviceStartMetadata(undefined, { a: 1 })).to.deep.equal({ a: 1 });
    });

    it("59 size limit matches the node (JSON length <= 1024)", () => {
      // {"k":"..."} is 8 characters of overhead.
      const fits = { k: "x".repeat(MAX_SERVICE_METADATA_SIZE - 8) };
      expect(JSON.stringify(fits).length).to.equal(MAX_SERVICE_METADATA_SIZE);
      expect(serviceMetadataError(fits)).to.equal(undefined);
      const over = { k: "x".repeat(MAX_SERVICE_METADATA_SIZE - 7) };
      expect(serviceMetadataError(over)).to.contain("at most 1024");
    });
  });

  describe("serviceSpecToInputs", () => {
    const toInputs = (raw: Raw) => {
      const r = validateServiceSpec(raw, { baseDir: tmpDir });
      expect(r.errors).to.deep.equal([]);
      return serviceSpecToInputs(r.value!);
    };
    const base = (extra: Raw = {}): Raw => ({
      env: "e",
      duration: 600,
      paymentToken: ADDR,
      template: "t",
      ...extra,
    });

    it("42 maps template, userData and resources", () => {
      const i = toInputs(
        base({
          userData: { A: "b" },
          resources: [{ id: "cpu", amount: 1 }],
        }),
      );
      expect(i.templateId).to.equal("t");
      expect(JSON.parse(i.userDataInline!)).to.deep.equal({ A: "b" });
      expect(JSON.parse(i.resources!)).to.deep.equal([
        { id: "cpu", amount: 1 },
      ]);
    });

    it("60 maps metadata", () => {
      const i = toInputs(
        base({ metadata: { appType: "template", appId: "t" } }),
      );
      expect(i.metadata).to.deep.equal({ appType: "template", appId: "t" });
    });

    it("60a maps buckets", () => {
      const i = toInputs(base({ buckets: ["b1:rw", { bucketId: "b2" }] }));
      expect(i.buckets).to.deep.equal([
        { bucketId: "b1", mode: "rw" },
        { bucketId: "b2" },
      ]);
    });

    it("42b maps waitReady through to inputs", () => {
      expect(toInputs(base({ waitReady: true })).waitReady).to.equal(true);
      expect(toInputs(base()).waitReady).to.equal(undefined);
    });

    it("43 inline additionalDockerFiles", () => {
      const i = toInputs(base({ additionalDockerFiles: { "a.txt": "x" } }));
      expect(i.additionalDockerFiles).to.deep.equal({ "a.txt": "x" });
      expect(i.additionalDockerFilesPath).to.equal(undefined);
    });

    it("44 additionalDockerFiles as a path", () => {
      fs.writeFileSync(path.join(tmpDir, "adf.json"), "{}");
      const i = toInputs(base({ additionalDockerFiles: "adf.json" }));
      expect(i.additionalDockerFilesPath).to.equal(
        path.join(tmpDir, "adf.json"),
      );
      expect(i.additionalDockerFiles).to.equal(undefined);
    });
  });

  describe("readJsonSpecFile / load*", () => {
    it("45 missing file", () => {
      const p = path.join(tmpDir, "nope.json");
      expect(() => readJsonSpecFile(p)).to.throw(`Job file not found: ${p}`);
    });

    it("46 directory", () => {
      expect(() => readJsonSpecFile(tmpDir)).to.throw(/is a directory/);
    });

    it("47 invalid JSON does not echo content", () => {
      const p = path.join(tmpDir, "bad.json");
      fs.writeFileSync(p, '{ "a": TOPSECRET }');
      let msg = "";
      try {
        readJsonSpecFile(p);
      } catch (e) {
        msg = (e as Error).message;
      }
      expect(msg).to.contain("is not valid JSON");
      expect(msg).to.not.contain("TOPSECRET");
    });

    it("48 top level must be an object", () => {
      const p = path.join(tmpDir, "arr.json");
      fs.writeFileSync(p, "[1,2]");
      expect(() => readJsonSpecFile(p)).to.throw(
        /JSON object at the top level/,
      );
    });

    it("49 expandHome", () => {
      expect(expandHome("~/x")).to.equal(path.join(os.homedir(), "x"));
      expect(expandHome("/abs")).to.equal("/abs");
    });

    it("50 loadComputeSpec aggregates problems", () => {
      const p = path.join(tmpDir, "two.json");
      fs.writeFileSync(p, JSON.stringify({ datasets: "x", algorithm: 5 }));
      let msg = "";
      try {
        loadComputeSpec(p, { free: true });
      } catch (e) {
        msg = (e as Error).message;
      }
      expect(msg.startsWith("Invalid job file")).to.equal(true);
      expect(msg).to.contain("(2 problems)");
      expect(msg).to.contain("datasets");
      expect(msg).to.contain("algorithm");
    });

    it("51 loadComputeSpec on a valid file", () => {
      const p = path.join(tmpDir, "ok.json");
      fs.writeFileSync(p, JSON.stringify(validPaid()));
      const i = loadComputeSpec(p, { free: false });
      expect(i.dsDids).to.be.a("string");
      expect(i.aDid).to.be.a("string");
      expect(i.jobDuration).to.be.a("string");
    });

    it("52 loadServiceSpec resolves paths against the file folder", () => {
      const sub = path.join(tmpDir, "sub");
      fs.mkdirSync(sub, { recursive: true });
      fs.writeFileSync(path.join(sub, "env.json"), "{}");
      const p = path.join(sub, "svc.json");
      fs.writeFileSync(
        p,
        JSON.stringify({
          env: "e",
          duration: 60,
          paymentToken: ADDR,
          image: "nginx",
          userDataFile: "env.json",
        }),
      );
      const i = loadServiceSpec(p);
      expect(i.userDataFilePath).to.equal(path.join(sub, "env.json"));
    });
  });

  describe("outputBucketId + partial mode + loadServiceOverrides", () => {
    it("1 partial mode: an empty object is valid", () => {
      const r = validateServiceSpec({}, { baseDir: tmpDir, partial: true });
      expect(r.errors).to.be.empty;
    });

    it("2 partial mode still type-checks given fields", () => {
      const r = validateServiceSpec(
        { duration: "x" },
        { baseDir: tmpDir, partial: true },
      );
      expect(r.errors.map((e) => e.path)).to.include("duration");
    });

    it("3 outputBucketId round-trips through serviceSpecToInputs", () => {
      const r = validateServiceSpec(
        {
          env: "e",
          duration: 600,
          paymentToken: ADDR,
          image: "nginx",
          outputBucketId: "b1",
        },
        { baseDir: tmpDir },
      );
      expect(r.errors).to.be.empty;
      expect(serviceSpecToInputs(r.value!).outputBucketId).to.equal("b1");
    });

    it("4 loadServiceOverrides parses an inline object", () => {
      const i = loadServiceOverrides('{"duration":7200,"userData":{"A":"b"}}');
      expect(i.duration).to.equal(7200);
      expect(JSON.parse(i.userDataInline!)).to.deep.equal({ A: "b" });
      expect(i.envId).to.not.be.ok;
    });

    it("5 loadServiceOverrides hides the text on invalid JSON", () => {
      let message = "";
      try {
        loadServiceOverrides('{"duration": TOPSECRET}');
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).to.contain("not valid JSON");
      expect(message).to.not.contain("TOPSECRET");
    });

    it("6 loadServiceOverrides suggests the nearest key", () => {
      let message = "";
      try {
        loadServiceOverrides('{"durration":5}');
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).to.contain("(inline parameters)");
      expect(message).to.contain('did you mean "duration"');
    });

    it("7 loadServiceOverrides reads a file path", () => {
      const p = path.join(tmpDir, "ov.json");
      fs.writeFileSync(p, JSON.stringify({ env: "e1" }));
      expect(loadServiceOverrides(p).envId).to.equal("e1");
    });

    it("8 loadServiceOverrides reports a missing file", () => {
      expect(() => loadServiceOverrides("/nonexistent/p.json")).to.throw(
        /Job file not found/,
      );
    });
  });
});
