import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const integrity = "sha512-" + Buffer.alloc(64).toString("base64");

function lookup(tag, tags = {}, versions = {}) {
  const metadata = { name: "@prokrust-ai/sdk", "dist-tags": tags, versions };
  const mock = `
    globalThis.fetch = async () => ({status: 200, json: async () => (${JSON.stringify(metadata)})});
    await import("./scripts/release.mjs");
  `;
  return spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      mock,
      "release.mjs",
      "lookup",
      tag,
      integrity,
    ],
    { encoding: "utf8" },
  );
}

test("release tags have canonical stable or RC versions", () => {
  for (const tag of [
    "0.1.0",
    "v01.0.0",
    "v1.0.0-rc.0",
    "v1.0.0-rc.01",
    "v1.0.0-rc",
    "v1.0.0+build",
    "v1.0.0\n",
  ]) {
    assert.notEqual(lookup(tag).status, 0);
  }
  assert.equal(lookup("v0.1.0-rc.1").stdout.trim(), "missing");
  assert.equal(
    lookup("v0.1.0", { next: "0.1.0-rc.1" }).stdout.trim(),
    "missing",
  );
});

test("recovery refuses stale versions, wrong channels and altered bytes", () => {
  const rc = "0.1.0-rc.1";
  const versions = {
    [rc]: { dist: { integrity } },
    "0.1.0": { dist: { integrity } },
  };
  assert.equal(
    lookup("v" + rc, { next: rc }, versions).stdout.trim(),
    "present",
  );
  assert.equal(
    lookup("v0.1.0", { latest: "0.1.0" }, versions).stdout.trim(),
    "present",
  );
  assert.notEqual(lookup("v" + rc, { latest: rc }, versions).status, 0);
  assert.notEqual(lookup("v" + rc, { latest: "0.1.0" }).status, 0);
  assert.notEqual(lookup("v0.1.1", { latest: "0.2.0" }).status, 0);
  versions[rc].dist.integrity = "wrong";
  assert.notEqual(lookup("v" + rc, { next: rc }, versions).status, 0);
});
