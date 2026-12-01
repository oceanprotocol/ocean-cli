import { expect } from "chai";
import { ServiceJob } from "@oceanprotocol/lib";
import { parseServicePorts, parseServicePortsAllowEmpty } from "../src/cli.js";
import { summarizeServiceOnDemand } from "../src/helpers.js";
import { printServiceJob } from "../src/serviceHelpers.js";

// Capture everything printServiceJob writes to stdout for one call.
function captureServiceJob(job: ServiceJob): string {
  const original = console.log;
  const lines: string[] = [];
  console.log = (...args: unknown[]) => {
    lines.push(args.map((a) => String(a)).join(" "));
  };
  try {
    printServiceJob(job);
  } finally {
    console.log = original;
  }
  return lines.join("\n");
}

// Minimal ServiceJob with only the fields printServiceJob reads.
function makeJob(overrides: Partial<ServiceJob>): ServiceJob {
  return {
    serviceId: "svc-1",
    environment: "env-1",
    owner: "0xowner",
    image: "nginx",
    status: 40,
    statusText: "Running",
    dateCreated: "2026-11-30T00:00:00Z",
    expiresAt: 0,
    endpoints: [],
    payment: {},
    ...overrides,
  } as unknown as ServiceJob;
}

// Pure parsing / formatting unit tests — no infra, picked up by the test glob.
describe("service ports", function () {
  describe("parseServicePorts", () => {
    it("bare container port auto-allocates (legacy)", () => {
      expect(parseServicePorts("8888")).to.deep.equal([
        { containerPort: 8888 },
      ]);
    });

    it("container:host pins the host port", () => {
      expect(parseServicePorts("8080:30010")).to.deep.equal([
        { containerPort: 8080, hostPort: 30010 },
      ]);
    });

    it("mixed list of pinned and auto", () => {
      expect(parseServicePorts("8888,8080:30010")).to.deep.equal([
        { containerPort: 8888 },
        { containerPort: 8080, hostPort: 30010 },
      ]);
    });

    it("tolerates whitespace and trailing commas", () => {
      expect(parseServicePorts(" 8080 : 30010 , 9090:30011 , ")).to.deep.equal([
        { containerPort: 8080, hostPort: 30010 },
        { containerPort: 9090, hostPort: 30011 },
      ]);
    });

    it("rejects out-of-range and non-numeric tokens", () => {
      expect(() => parseServicePorts("0")).to.throw(/container port/i);
      expect(() => parseServicePorts("70000")).to.throw(/container port/i);
      expect(() => parseServicePorts("abc")).to.throw(/container port/i);
    });

    it("rejects an empty or bad host port", () => {
      expect(() => parseServicePorts("8080:")).to.throw(/host port/i);
      expect(() => parseServicePorts("8080:0")).to.throw(/host port/i);
      expect(() => parseServicePorts("8080:70000")).to.throw(/host port/i);
    });

    it("rejects more than one colon in a token", () => {
      expect(() => parseServicePorts("8080:30010:1")).to.throw(/expected/i);
    });

    it("rejects a duplicate container port", () => {
      expect(() => parseServicePorts("8080:30010,8080:30011")).to.throw(
        /duplicate container/i,
      );
    });

    it("rejects the same host port pinned twice", () => {
      expect(() => parseServicePorts("8080:30010,9090:30010")).to.throw(
        /duplicate host/i,
      );
    });

    it("accepts the boundary ports 1 and 65535", () => {
      expect(parseServicePorts("1:65535")).to.deep.equal([
        { containerPort: 1, hostPort: 65535 },
      ]);
    });
  });

  describe("parseServicePortsAllowEmpty", () => {
    it("empty string yields an explicit empty array", () => {
      expect(parseServicePortsAllowEmpty("")).to.deep.equal([]);
      expect(parseServicePortsAllowEmpty("   ")).to.deep.equal([]);
    });

    it("'none' (case-insensitive) yields an explicit empty array", () => {
      expect(parseServicePortsAllowEmpty("none")).to.deep.equal([]);
      expect(parseServicePortsAllowEmpty("NONE")).to.deep.equal([]);
    });

    it("otherwise delegates to parseServicePorts", () => {
      expect(parseServicePortsAllowEmpty("8080:30010")).to.deep.equal([
        { containerPort: 8080, hostPort: 30010 },
      ]);
      expect(() => parseServicePortsAllowEmpty("0")).to.throw();
    });
  });

  describe("summarizeServiceOnDemand", () => {
    it("returns null when the env advertises no Service-on-Demand", () => {
      expect(summarizeServiceOnDemand({})).to.equal(null);
    });

    it("formats the discovery line with used ports listed", () => {
      const line = summarizeServiceOnDemand({
        serviceOnDemand: {
          nodeHost: "1.2.3.4",
          hostPortRange: [30000, 30100],
          usedHostPorts: [30000, 30005],
          maxPortsPerService: 5,
        },
      });
      expect(line).to.contain("1.2.3.4");
      expect(line).to.contain("30000-30100");
      expect(line).to.contain("maxPerService 5");
      expect(line).to.contain("in use: 30000,30005");
    });

    it("shows 'none' when no host ports are in use", () => {
      const line = summarizeServiceOnDemand({
        serviceOnDemand: {
          nodeHost: "node.example",
          hostPortRange: [30000, 30100],
          usedHostPorts: [],
          maxPortsPerService: 10,
        },
      });
      expect(line).to.contain("in use: none");
    });
  });

  describe("printServiceJob host ports", () => {
    it("shows the host port on an endpoint line when present", () => {
      const out = captureServiceJob(
        makeJob({
          endpoints: [
            { url: "http://h:30010", containerPort: 8080, hostPort: 30010 },
          ],
        }),
      );
      expect(out).to.contain("container port 8080");
      expect(out).to.contain("host port 30010");
    });

    it("omits the host-port suffix when none is assigned", () => {
      const out = captureServiceJob(
        makeJob({
          endpoints: [{ url: "http://h", containerPort: 8080, hostPort: 0 }],
        }),
      );
      expect(out).to.contain("container port 8080");
      expect(out).to.not.contain("host port");
    });

    it("prints the requested host ports line when pins were requested", () => {
      const out = captureServiceJob(
        makeJob({ requestedHostPorts: { "8080": 30010 } }),
      );
      expect(out).to.contain("requested host ports");
      expect(out).to.contain("30010");
    });

    it("omits the requested host ports line when there are none", () => {
      const out = captureServiceJob(makeJob({ requestedHostPorts: {} }));
      expect(out).to.not.contain("requested host ports");
    });
  });
});
