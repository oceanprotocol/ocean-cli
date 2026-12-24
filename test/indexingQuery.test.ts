import { expect } from "chai";
import chalk from "chalk";
import {
  parseList,
  parseChainIds,
  parseTypes,
  parseCount,
  parseJsonObject,
  buildAssetsQuery,
  buildOrdersQuery,
  buildTagsQuery,
  buildOwnersQuery,
  buildStatsQuery,
  buildEscrowEventsQuery,
  buildAccessListsQuery,
  parseEventType,
  parseSingleChainId,
  bestDialAddress,
  pickBestIndexingProvider,
  parseBlockHeight,
  renderIndexingProviders,
  renderAssetsResult,
  renderOrdersResult,
  renderTagsResult,
  renderOwnersResult,
  renderStatsResult,
  renderEscrowEventsResult,
  renderAccessListsResult,
} from "../src/indexingQueryHelpers.js";
import type {
  FindIndexingProvidersResult,
  IndexingProviderMatch,
} from "@oceanprotocol/lib";

/**
 * Infra-free unit tests for the pure indexing-query helpers: the flag -> typed-request
 * builders and the renderers. No network, no libp2p, no config file — just the rules that
 * turn CLI flags into the request objects ocean.js sends a node (and back into text).
 */
describe("indexingQueryHelpers (pure)", function () {
  describe("scalar parsers", function () {
    it("parseList trims, drops empties, and treats undefined as []", function () {
      expect(parseList(undefined)).to.deep.equal([]);
      expect(parseList("")).to.deep.equal([]);
      expect(parseList(" a , b ,, c ")).to.deep.equal(["a", "b", "c"]);
    });

    it("parseChainIds accepts positive ints and rejects the rest", function () {
      expect(parseChainIds("1,8453")).to.deep.equal([1, 8453]);
      expect(() => parseChainIds("0")).to.throw(/positive integer/);
      expect(() => parseChainIds("-5")).to.throw(/positive integer/);
      expect(() => parseChainIds("abc")).to.throw(/positive integer/);
    });

    it("parseTypes accepts only dataset|algorithm (case-insensitive)", function () {
      expect(parseTypes("Dataset,ALGORITHM")).to.deep.equal([
        "dataset",
        "algorithm",
      ]);
      expect(() => parseTypes("service")).to.throw(/dataset.*algorithm/);
    });

    it("parseCount requires a positive integer or undefined", function () {
      expect(parseCount(undefined, "page")).to.equal(undefined);
      expect(parseCount("", "page")).to.equal(undefined);
      expect(parseCount("3", "size")).to.equal(3);
      expect(() => parseCount("0", "size")).to.throw(/--size/);
      expect(() => parseCount("x", "page")).to.throw(/--page/);
    });

    it("parseJsonObject requires a JSON object", function () {
      expect(parseJsonObject('{"a":1}', "query")).to.deep.equal({ a: 1 });
      expect(() => parseJsonObject("[1,2]", "query")).to.throw(/must be a JSON object/);
      expect(() => parseJsonObject("nope", "query")).to.throw(/not valid JSON/);
    });
  });

  describe("buildAssetsQuery", function () {
    it("maps convenience flags to a typed filter + sort + paging", function () {
      const q = buildAssetsQuery({
        chain: "8453,1",
        text: "ocean",
        owner: "0xabc",
        type: "dataset",
        tag: "ml,ai",
        sort: "created",
        sortOrder: "desc",
        page: "2",
        size: "50",
      });
      expect(q.filter).to.deep.equal({
        chainIds: [8453, 1],
        text: "ocean",
        owners: ["0xabc"],
        types: ["dataset"],
        tags: ["ml", "ai"],
      });
      expect(q.sort).to.deep.equal({ by: "created", order: "desc" });
      expect(q.page).to.equal(2);
      expect(q.size).to.equal(50);
    });

    it("omits filter entirely when no filter flags are set", function () {
      expect(buildAssetsQuery({})).to.deep.equal({});
    });

    it("rejects an unknown --sort key and a bad --sort-order", function () {
      expect(() => buildAssetsQuery({ sort: "bogus" })).to.throw(/Invalid --sort/);
      expect(() =>
        buildAssetsQuery({ sort: "created", sortOrder: "up" }),
      ).to.throw(/--sort-order/);
    });

    it("--query is a verbatim escape hatch that ignores convenience flags", function () {
      const q = buildAssetsQuery({
        chain: "1",
        query: '{"filter":{"text":"raw"},"size":5}',
      });
      expect(q).to.deep.equal({ filter: { text: "raw" }, size: 5 });
    });
  });

  describe("buildOrdersQuery", function () {
    it("requires exactly one account", function () {
      expect(() => buildOrdersQuery({})).to.throw(/needs an account/);
      expect(() =>
        buildOrdersQuery({ consumer: "0x1", payer: "0x2" }),
      ).to.throw(/only one of/);
    });

    it("builds a consumer filter with optional did/datatoken", function () {
      const q = buildOrdersQuery({
        consumer: "0xcafe",
        did: "did:op:1,did:op:2",
        datatoken: "0xdt",
        size: "10",
      });
      expect(q.filter).to.deep.equal({
        consumer: "0xcafe",
        dids: ["did:op:1", "did:op:2"],
        datatokenAddresses: ["0xdt"],
      });
      expect(q.size).to.equal(10);
    });
  });

  describe("buildTagsQuery / buildOwnersQuery", function () {
    it("maps --by and rejects an unknown value", function () {
      expect(buildTagsQuery({ by: "orders", size: "5" })).to.deep.equal({
        by: "orders",
        size: 5,
      });
      expect(() => buildOwnersQuery({ by: "nope" })).to.throw(/--by/);
    });

    it("builds owners filter from chain/type only", function () {
      const q = buildOwnersQuery({ chain: "8453", type: "algorithm" });
      expect(q.filter).to.deep.equal({
        chainIds: [8453],
        types: ["algorithm"],
      });
    });
  });

  describe("bestDialAddress", function () {
    const PEER = "16Uiu2HAmPeer";
    it("falls back to the bare peer id when no multiaddr was announced", function () {
      expect(bestDialAddress(PEER, undefined)).to.equal(PEER);
      expect(bestDialAddress(PEER, [])).to.equal(PEER);
    });

    it("prefers a dns tcp multiaddr and appends /p2p/<peerId>", function () {
      const addr = bestDialAddress(PEER, [
        { toString: () => "/dns4/node.example.com/ws/tcp/9001" },
        { toString: () => "/dns4/node.example.com/tcp/9000" },
      ]);
      expect(addr).to.equal("/dns4/node.example.com/tcp/9000/p2p/" + PEER);
    });

    it("uses an ip tcp multiaddr when no dns one exists, skipping ws/relay forms", function () {
      const addr = bestDialAddress(PEER, [
        { toString: () => "/ip4/1.2.3.4/tcp/9001/tls/sni/x.libp2p.direct/ws" },
        { toString: () => "/ip4/1.2.3.4/tcp/9000" },
      ]);
      expect(addr).to.equal("/ip4/1.2.3.4/tcp/9000/p2p/" + PEER);
    });

    it("does not double-append when the multiaddr already carries /p2p/", function () {
      const full = "/dns4/node.example.com/tcp/9000/p2p/" + PEER;
      expect(bestDialAddress(PEER, [{ toString: () => full }])).to.equal(full);
    });

    it("falls back to the peer id when only ws/relay addresses were announced", function () {
      expect(
        bestDialAddress(PEER, [
          { toString: () => "/dns4/node.example.com/tcp/9001/ws" },
        ]),
      ).to.equal(PEER);
    });
  });

  describe("buildStatsQuery", function () {
    it("maps chain/owner/type into a filter", function () {
      expect(
        buildStatsQuery({ chain: "1,8453", owner: "0xa", type: "dataset" }),
      ).to.deep.equal({
        filter: { chainIds: [1, 8453], owners: ["0xa"], types: ["dataset"] },
      });
    });
    it("is an empty request with no flags, and --query overrides", function () {
      expect(buildStatsQuery({})).to.deep.equal({});
      expect(buildStatsQuery({ chain: "1", query: '{"filter":{"owners":["0xz"]}}' })).to.deep.equal(
        { filter: { owners: ["0xz"] } },
      );
    });
  });

  describe("buildEscrowEventsQuery", function () {
    it("maps a single chain, validated event type, parties, sort and paging", function () {
      const q = buildEscrowEventsQuery({
        chain: "8453",
        eventType: "lock", // case-insensitive -> canonical "Lock"
        payer: "0xp",
        payee: "0xq",
        token: "0xt",
        reclaimable: true,
        sortOrder: "asc",
        page: "1",
        size: "20",
      });
      expect(q).to.deep.equal({
        filter: {
          chainId: 8453,
          eventType: "Lock",
          payer: "0xp",
          payee: "0xq",
          token: "0xt",
          reclaimable: true,
        },
        sort: { by: "block", order: "asc" },
        page: 1,
        size: 20,
      });
    });
    it("rejects a bad event type, chain, and sort-order", function () {
      expect(() => buildEscrowEventsQuery({ eventType: "nope" })).to.throw(/event-type/);
      expect(() => buildEscrowEventsQuery({ chain: "1,2" })).to.throw(/single positive integer/);
      expect(() =>
        buildEscrowEventsQuery({ sortOrder: "up" }),
      ).to.throw(/sort-order/);
    });
  });

  describe("buildAccessListsQuery", function () {
    it("maps chainIds/wallet/contract addresses and paging", function () {
      expect(
        buildAccessListsQuery({
          chain: "8453",
          wallet: "0xw",
          contract: "0xc1,0xc2",
          size: "5",
        }),
      ).to.deep.equal({
        filter: {
          chainIds: [8453],
          wallet: "0xw",
          contractAddresses: ["0xc1", "0xc2"],
        },
        size: 5,
      });
    });
  });

  describe("parseEventType / parseSingleChainId", function () {
    it("parseEventType is case-insensitive and canonicalizes", function () {
      expect(parseEventType("WITHDRAW")).to.equal("Withdraw");
      expect(parseEventType("locksponsored")).to.equal("LockSponsored");
      expect(() => parseEventType("Minted")).to.throw(/Auth, Lock/);
    });
    it("parseSingleChainId requires one positive integer", function () {
      expect(parseSingleChainId(" 137 ")).to.equal(137);
      expect(() => parseSingleChainId("0")).to.throw(/single positive integer/);
      expect(() => parseSingleChainId("x")).to.throw(/single positive integer/);
    });
  });

  describe("stats/escrow/accessLists renderers", function () {
    it("renderStatsResult summarizes per-chain counts", function () {
      const text = renderStatsResult({
        totalResults: 1,
        results: [{ chainId: 8453, count: 12, orders: 3 }],
      });
      expect(text).to.match(/chain 8453: 12 asset\(s\), 3 order\(s\)/);
    });
    it("renderEscrowEventsResult shows type/chain/block and tx", function () {
      const text = renderEscrowEventsResult({
        totalResults: 1,
        results: [
          { eventType: "Lock", chainId: 8453, block: 99, txHash: "0xdead", payer: "0xp", payee: "0xq", amount: "5" },
        ],
      });
      expect(text).to.contain("Lock");
      expect(text).to.contain("block 99");
      expect(text).to.contain("0xdead");
    });
    it("renderAccessListsResult shows contract, label and user count", function () {
      const text = renderAccessListsResult({
        totalResults: 1,
        results: [
          { contractAddress: "0xlist", name: "Allow", chainId: 1, users: [{ wallet: "0xa" }, { wallet: "0xb" }] },
        ],
      });
      expect(text).to.contain("0xlist");
      expect(text).to.contain("(Allow)");
      expect(text).to.contain("2 user(s)");
    });
    it("renderers report an empty result cleanly", function () {
      expect(renderStatsResult({ totalResults: 0, results: [] })).to.contain("No stats");
      expect(renderEscrowEventsResult({ totalResults: 0, results: [] })).to.contain(
        "No escrow events",
      );
      expect(renderAccessListsResult({ totalResults: 0, results: [] })).to.contain(
        "No access lists",
      );
    });
  });

  describe("pickBestIndexingProvider", function () {
    const match = (nodeId: string, block: string): IndexingProviderMatch => ({
      node: { nodeId, multiaddress: [] },
      indexer: { chainId: "8453", network: "base", block },
    });

    it("returns undefined for an empty list", function () {
      expect(pickBestIndexingProvider([])).to.equal(undefined);
    });

    it("picks the node with the highest last-indexed block", function () {
      const best = pickBestIndexingProvider([
        match("low", "100"),
        match("high", "900"),
        match("mid", "500"),
      ]);
      expect(best?.node.nodeId).to.equal("high");
    });

    it("compares block heights numerically, not lexicographically", function () {
      // "1000" < "9" as strings, but 1000 > 9 as numbers — must pick "1000".
      const best = pickBestIndexingProvider([match("a", "9"), match("b", "1000")]);
      expect(best?.node.nodeId).to.equal("b");
    });

    it("handles block heights beyond Number.MAX_SAFE_INTEGER (BigInt compare)", function () {
      const huge = "9007199254740993"; // 2^53 + 1
      const bigger = "9007199254740999";
      const best = pickBestIndexingProvider([match("a", huge), match("b", bigger)]);
      expect(best?.node.nodeId).to.equal("b");
    });

    it("keeps the first-seen node on a tie (stable, DHT order)", function () {
      const best = pickBestIndexingProvider([match("first", "500"), match("second", "500")]);
      expect(best?.node.nodeId).to.equal("first");
    });

    it("ranks a malformed/missing block below any real height", function () {
      const best = pickBestIndexingProvider([
        match("bad", "not-a-number"),
        match("good", "1"),
      ]);
      expect(best?.node.nodeId).to.equal("good");
      // All-malformed: still returns something (the first), never undefined.
      expect(
        pickBestIndexingProvider([match("x", ""), match("y", "nope")])?.node.nodeId,
      ).to.equal("x");
    });
  });

  describe("parseBlockHeight", function () {
    it("parses decimal strings and rejects the rest as -1n", function () {
      expect(parseBlockHeight("42")).to.equal(42n);
      expect(parseBlockHeight(42)).to.equal(42n);
      expect(parseBlockHeight("  7 ")).to.equal(7n);
      expect(parseBlockHeight("0x10")).to.equal(-1n);
      expect(parseBlockHeight("")).to.equal(-1n);
      expect(parseBlockHeight(undefined)).to.equal(-1n);
      expect(parseBlockHeight(null)).to.equal(-1n);
    });
  });

  describe("renderers", function () {
    it("renderIndexingProviders lists confirmed nodes and a setNode line", function () {
      const result: FindIndexingProvidersResult = {
        providers: [
          {
            node: { nodeId: "16Uiu2Peer", multiaddress: [] },
            indexer: { chainId: "8453", network: "base", block: "123" },
          },
        ],
        providerIds: ["16Uiu2Peer", "16Uiu2Other"],
      };
      const text = renderIndexingProviders(8453, result);
      expect(text).to.match(/Found 1 node\(s\) indexing chain 8453/);
      expect(text).to.match(/2 announced/);
      expect(text).to.contain("setNode 16Uiu2Peer");
      expect(text).to.contain("last-indexed block: 123");
    });

    it("renderIndexingProviders flags a partial result", function () {
      const result: FindIndexingProvidersResult = {
        providers: [],
        providerIds: ["16Uiu2Peer"],
        partial: true,
        error: "walk aborted",
      };
      const text = renderIndexingProviders(1, result);
      expect(text).to.match(/partial/i);
      expect(text).to.contain("walk aborted");
      expect(text).to.match(/No node confirmed/i);
    });

    it("renderAssetsResult summarizes the DDOs", function () {
      const text = renderAssetsResult({
        totalResults: 2,
        results: [
          { id: "did:op:a", metadata: { name: "Set A", type: "dataset" }, chainId: 1 },
        ],
      });
      expect(text).to.match(/Assets: 2 total, showing 1/);
      expect(text).to.contain("did:op:a");
      expect(text).to.contain("Set A");
    });
  });

  // These three renderers read fields off the ocean.js result records (OrderRecord / TagStats /
  // OwnerStats). A wrong field name renders silently empty, so assert the identifying figures
  // actually appear — OrderRecord has no `tx`, OwnerStats has no `count`.
  describe("orders / tags / owners renderers show the real record fields", function () {
    it("renderOrdersResult shows orderId and did (OrderRecord has no tx field)", function () {
      const text = renderOrdersResult({
        totalResults: 1,
        results: [
          {
            orderId: "ord-1",
            type: "startOrder",
            did: "did:op:x",
            consumer: "0xc",
            payer: "0xpayeraddress",
            timestamp: 1,
          },
        ],
      });
      expect(text).to.contain("ord-1");
      expect(text).to.contain("did:op:x");
      expect(text).to.contain("startOrder");
    });

    it("renderTagsResult shows both the asset count and the order count", function () {
      const text = renderTagsResult({
        totalResults: 1,
        results: [{ tag: "ml", count: 9, orders: 4 }],
      });
      expect(text).to.match(/ml\s+\(9 asset\(s\), 4 order\(s\)\)/);
    });

    it("renderOwnersResult shows assets and orders (OwnerStats has no count field)", function () {
      const text = renderOwnersResult({
        totalResults: 1,
        results: [{ owner: "0xowneraddress", assets: 7, orders: 2 }],
      });
      expect(text).to.contain("7 asset(s)");
      expect(text).to.contain("2 order(s)");
    });
  });

  // Every result field is node-authored and unvalidated; the human renderers must strip C0/C1
  // control bytes (incl. ESC 0x1b) so a hostile node cannot inject ANSI to rewrite the terminal.
  describe("renderers strip node-authored control bytes (ANSI-injection defense)", function () {
    const EVIL = "\u001b[2K\u001b[1A\u001b[31mSPOOF\u0007\u009b31m\u007f";
    // Any control char EXCEPT newline (\u000a), which the renderers legitimately use to join
    // lines. A surviving ESC/BEL/C1 here would be an injection hole.
    // eslint-disable-next-line no-control-regex
    const CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/;

    let prevLevel: number;
    before(function () {
      // Disable chalk colour so the only ESC that could appear is an un-stripped injection,
      // not the renderer's own styling.
      prevLevel = (chalk as unknown as { level: number }).level;
      (chalk as unknown as { level: number }).level = 0;
    });
    after(function () {
      (chalk as unknown as { level: number }).level = prevLevel;
    });

    it("strips controls from totalResults and every row field, across all renderers", function () {
      const cases: string[] = [
        renderAssetsResult({
          totalResults: EVIL as unknown as number,
          results: [{ id: EVIL, metadata: { name: EVIL, type: EVIL }, chainId: EVIL }],
        }),
        renderOrdersResult({
          totalResults: EVIL as unknown as number,
          results: [{ orderId: EVIL, type: EVIL, did: EVIL, payer: EVIL }],
        }),
        renderTagsResult({
          totalResults: EVIL as unknown as number,
          results: [{ tag: EVIL, count: EVIL, orders: EVIL }],
        }),
        renderOwnersResult({
          totalResults: EVIL as unknown as number,
          results: [{ owner: EVIL, assets: EVIL, orders: EVIL }],
        }),
        renderStatsResult({
          totalResults: EVIL as unknown as number,
          results: [{ chainId: EVIL, count: EVIL, orders: EVIL }],
        }),
        renderEscrowEventsResult({
          totalResults: EVIL as unknown as number,
          results: [
            {
              eventType: EVIL,
              chainId: EVIL,
              block: EVIL,
              payer: EVIL,
              payee: EVIL,
              amount: EVIL,
              txHash: EVIL,
            },
          ],
        }),
        renderAccessListsResult({
          totalResults: EVIL as unknown as number,
          results: [{ contractAddress: EVIL, name: EVIL, chainId: EVIL, users: [] }],
        }),
        renderIndexingProviders(8453, {
          providers: [
            {
              node: { nodeId: EVIL, multiaddress: [] },
              indexer: { chainId: EVIL, network: EVIL, block: EVIL },
            },
          ],
          providerIds: [EVIL],
          partial: true,
          error: EVIL,
        }),
      ];
      for (const text of cases) {
        expect(CONTROL.test(text), JSON.stringify(text)).to.equal(false);
      }
    });
  });

  // The node fully controls the `results` array; the renderers must not throw on a malformed
  // (non-array) value and must cap how many rows they print so a hostile node can't flood stdout.
  describe("renderers are defensive over malformed / oversized node results", function () {
    it("tolerate a non-array results value without throwing", function () {
      expect(() =>
        renderOrdersResult({ totalResults: 0, results: undefined as unknown as [] }),
      ).to.not.throw();
      expect(renderStatsResult({ totalResults: 5, results: "boom" as unknown as [] })).to.contain(
        "No stats",
      );
    });

    it("cap the rows rendered and note the remainder", function () {
      const many = Array.from({ length: 1500 }, (_, i) => ({
        chainId: i,
        count: 1,
        orders: 0,
      }));
      const text = renderStatsResult({ totalResults: 1500, results: many });
      expect(text).to.contain("500 more not shown");
      // Only the capped rows (plus header/footer) are printed, not all 1500.
      expect(text.split("\n").length).to.be.lessThan(1100);
    });
  });
});
