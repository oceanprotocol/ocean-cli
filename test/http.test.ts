import { expect } from "chai";
import { ProviderInstance } from "@oceanprotocol/lib";

// Node status is fetched through ocean.js `getNodeStatus` (which uses the STATUS
// command over `POST /directCommand`), not a raw `fetch` to the root endpoint, so
// this is immune to the ocean-node #1622 root-endpoint rename (`nodeId`/
// `providerAddress`/`nodePublicKey`/`software` are gone; the status object exposes
// `id`/`address`/`publicKey`). Every test here hits the node's HTTP API directly
// (hardcoded 127.0.0.1:8001), so it belongs to the HTTP transport leg only. In the
// P2P leg CI sets NODE_URL to the node's peer id; we skip there, since re-running an
// HTTP smoke check over the P2P leg adds no coverage — the P2P transport itself is
// exercised by the CLI-driven system-test flows (which dial the node by peer id).
const NODE_HTTP = "http://127.0.0.1:8001";

// HTTP leg = NODE_URL is an http(s) URL (CI's http leg) or unset (local default).
// A bare peer id / multiaddr means the P2P leg, where this file is skipped.
const IS_HTTP_LEG =
  !process.env.NODE_URL || /^https?:\/\//i.test(process.env.NODE_URL);

describe("Ocean Node status (via getNodeStatus)", function () {
  this.timeout(30_000);

  before(function () {
    if (!IS_HTTP_LEG) this.skip();
  });

  it("should return the full node status object", async () => {
    // `publicKey`/`supportedStorage`/`uptime`/`platform`/`codeHash` are only
    // in the *detailed* status; lib v11 folded the old `getNodeDetailedStatus`
    // into `getNodeStatus(uri, signal, detailed=true)`, so request it with the
    // 3rd arg or the 2-arg brief reply omits those fields.
    const status = await ProviderInstance.getNodeStatus(
      NODE_HTTP,
      AbortSignal.timeout(15_000),
      true,
    );

    expect(status, `node ${NODE_HTTP} should be reachable`).to.not.be.null;
    expect(status).to.have.property("id");
    expect(status).to.have.property("publicKey");
    expect(status).to.have.property("address");
    expect(status).to.have.property("version");
    expect(status).to.have.property("http");
    expect(status).to.have.property("p2p");
    expect(status).to.have.property("provider");
    expect(status).to.have.property("indexer");
    expect(status).to.have.property("supportedStorage");
    expect(status).to.have.property("uptime");
    expect(status).to.have.property("platform");
    expect(status).to.have.property("codeHash");
    expect(status).to.have.property("allowedAdmins");

    // Check if version is "0.0.1" or greater
    const [major, minor, patch] = status.version.split(".").map(Number);
    expect(major).to.be.at.least(0);
    if (major === 0) {
      expect(minor).to.be.at.least(0);
      if (minor === 0) {
        expect(patch).to.be.at.least(1);
      }
    }
  });
});

describe("getP2PPeers Endpoint", function () {
  before(function () {
    if (!IS_HTTP_LEG) this.skip();
  });

  it("should return correct status", async () => {
    const response = await fetch("http://localhost:8001/getP2PPeers");
    const responseBody = await response.json();

    expect(response.status).to.equal(200);
    expect(responseBody).to.be.an("array");
  });
});

describe("Direct Command Endpoint", function () {
  before(function () {
    if (!IS_HTTP_LEG) this.skip();
  });

  it("should return correct status", async () => {
    const response = await fetch("http://localhost:8001/logs", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
    });

    expect(response.status).to.equal(400);
  });
});
