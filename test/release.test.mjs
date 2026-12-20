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

function registry(operation, replies) {
  const mock = `
    const replies = ${JSON.stringify(replies)};
    let now = 0, reads = 0;
    Date.now = () => now;
    globalThis.setTimeout = (resolve, delay) => { now += delay; resolve(); };
    globalThis.fetch = async () => {
      const reply = replies[Math.min(reads++, replies.length - 1)];
      return reply === 404 ? {status: 404} : {status: 200, json: async () => reply};
    };
    try { await import("./scripts/release.mjs"); }
    finally { console.log(JSON.stringify({now, reads})); }
  `;
  return spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      mock,
      "release.mjs",
      operation,
      "v0.1.0-rc.1",
      integrity,
    ],
    { encoding: "utf8", timeout: 5000 },
  );
}

test("only post-upload verification waits for registry visibility", () => {
  const rc = "0.1.0-rc.1";
  const pending = { name: "@prokrust-ai/sdk", "dist-tags": {}, versions: {} };
  const published = {
    ...pending,
    "dist-tags": { next: rc },
    versions: { [rc]: { dist: { integrity } } },
  };
  const preflight = registry("lookup", [404]);
  assert.match(preflight.stderr, /First publication requires an owner/);
  const visible = registry("verify", [
    404,
    ...Array(8).fill(pending),
    published,
  ]);
  assert.equal(visible.status, 0, visible.stderr);
  assert.deepEqual(JSON.parse(visible.stdout), { now: 180000, reads: 10 });
  const timeout = registry("verify", [pending]);
  assert.match(timeout.stderr, /missing after 15 minutes/);
  assert.deepEqual(JSON.parse(timeout.stdout), { now: 900000, reads: 46 });
  for (const conflict of [
    { ...published, "dist-tags": { next: rc, latest: rc } },
    { ...published, "dist-tags": { next: "0.1.0-rc.2" } },
    { ...published, versions: { [rc]: { dist: { integrity: "wrong" } } } },
  ]) {
    const failed = registry("verify", [conflict, published]);
    assert.notEqual(failed.status, 0);
    assert.deepEqual(JSON.parse(failed.stdout), { now: 0, reads: 1 });
  }
});
