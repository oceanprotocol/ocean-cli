import { expect } from "chai";
import { parseBucketMounts } from "../src/commands.js";
import { out } from "../src/output.js";

// Offline unit tests for the user-mounted persistent-storage bucket spec parser (ocean-node #1679).
// `--bucket` specs are `bucketId` or `bucketId:ro` / `bucketId:rw` (default ro), repeatable
// (commander collects them into a string[]) and may also be comma-separated in one value.
// parseBucketMounts calls out.fail on a bad spec and returns null so the command aborts.

describe("parseBucketMounts (user-mounted buckets)", () => {
  let fails: Array<{ code: string; message: string }>;
  let outFail: any;

  beforeEach(() => {
    fails = [];
    outFail = out.fail;
    out.fail = ((code: string, message: string) => {
      fails.push({ code, message });
    }) as any;
  });

  afterEach(() => {
    out.fail = outFail;
  });

  it("returns undefined when nothing is given", () => {
    expect(parseBucketMounts(undefined)).to.equal(undefined);
    expect(parseBucketMounts([])).to.equal(undefined);
    expect(parseBucketMounts([" "])).to.equal(undefined);
  });

  it("defaults the mode to ro (omitted mode)", () => {
    expect(parseBucketMounts(["b1"])).to.deep.equal([{ bucketId: "b1" }]);
  });

  it("parses explicit ro / rw", () => {
    expect(parseBucketMounts(["b1:ro", "b2:rw"])).to.deep.equal([
      { bucketId: "b1", mode: "ro" },
      { bucketId: "b2", mode: "rw" },
    ]);
  });

  it("flattens a comma-separated single value", () => {
    expect(parseBucketMounts(["b1,b2:rw"])).to.deep.equal([
      { bucketId: "b1" },
      { bucketId: "b2", mode: "rw" },
    ]);
  });

  it("rejects an invalid mode (and reports it, returning null)", () => {
    expect(parseBucketMounts(["b1:rx"])).to.equal(null);
    expect(fails[0].code).to.equal("INVALID_ARGUMENT");
    expect(fails[0].message).to.contain("rx");
  });

  it("rejects a malformed spec with an extra colon", () => {
    expect(parseBucketMounts(["b1:rw:oops"])).to.equal(null);
    expect(fails[0].code).to.equal("INVALID_ARGUMENT");
  });

  it("rejects a spec with an empty bucketId", () => {
    expect(parseBucketMounts([":rw"])).to.equal(null);
    expect(fails[0].code).to.equal("INVALID_ARGUMENT");
  });
});
