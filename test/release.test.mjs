import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { test } from "node:test";

const first = "0.1.0-rc.1";
const initialDigest =
  "sha512-jMxibJnctxpxpUwoVwH9l6Ttd7UEgWgx0zFgfjWyrEavuY/0BVAuOx/UEC6/l5KGp9SU3DfNjeZxxs6hx4dG5g==";
const tarball = "second candidate bytes";
const integrity =
  "sha512-" + createHash("sha512").update(tarball).digest("base64");

function lookup(tag, tags = {}, versions = {}, time = {}) {
  const metadata = {
    name: "@prokrust-ai/sdk",
    "dist-tags": tags,
    versions,
    time,
  };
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
      tag === "v" + first ? initialDigest : integrity,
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

test("only the pinned initial latest is allowed until the first stable publication", () => {
  const second = "0.1.0-rc.2";
  const initial = { latest: first, next: first };
  const later = { latest: first, next: second };
  const versions = {
    "0.0.0-stage": {},
    [first]: { dist: { integrity: initialDigest } },
  };
  assert.equal(lookup("v" + first, initial, versions).stdout.trim(), "present");
  assert.equal(
    lookup("v" + second, initial, versions).stdout.trim(),
    "missing",
  );
  assert.notEqual(lookup("v" + second, initial, {}).status, 0);
  assert.notEqual(
    lookup("v" + second, initial, { [first]: { dist: { integrity } } }).status,
    0,
  );

  versions[second] = { dist: { integrity } };
  assert.equal(lookup("v" + second, later, versions).stdout.trim(), "present");
  assert.equal(lookup("v0.1.0", later, versions).stdout.trim(), "missing");
  assert.notEqual(lookup("v" + first, later, versions).status, 0);
  assert.notEqual(lookup("v0.0.9-rc.1", later, versions).status, 0);
  assert.notEqual(
    lookup("v0.1.0", { ...later, latest: second }, versions).status,
    0,
  );
  assert.notEqual(
    lookup("v0.2.0-rc.1", later, versions, { "0.1.0": "2026-12-31T00:00:00Z" })
      .status,
    0,
  );

  versions["0.1.0"] = { dist: { integrity } };
  assert.notEqual(lookup("v0.2.0-rc.1", later, versions).status, 0);
  const stable = { ...later, latest: "0.1.0" };
  assert.equal(lookup("v0.1.0", stable, versions).stdout.trim(), "present");
  assert.equal(
    lookup("v0.2.0-rc.1", stable, versions).stdout.trim(),
    "missing",
  );
});

test("recovery refuses stale versions, wrong channels and altered bytes", () => {
  const rc = "0.1.0-rc.2";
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
    globalThis.fetch = async (url) => {
      const reply = replies[Math.min(reads++, replies.length - 1)];
      if (url.endsWith(".tgz") && reply !== 404) return {status: 200, arrayBuffer: async () => Buffer.from(reply)};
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
      "v0.1.0-rc.2",
      integrity,
    ],
    { encoding: "utf8", timeout: 5000 },
  );
}

test("only post-upload verification waits for registry visibility", () => {
  const rc = "0.1.0-rc.2";
  const pending = { name: "@prokrust-ai/sdk", "dist-tags": {}, versions: {} };
  const published = {
    ...pending,
    "dist-tags": { next: rc },
    versions: {
      [rc]: {
        dist: {
          integrity,
          tarball:
            "https://registry.npmjs.org/@prokrust-ai/sdk/-/sdk-0.1.0-rc.2.tgz",
        },
      },
    },
  };
  const preflight = registry("lookup", [404]);
  assert.match(preflight.stderr, /First publication requires an owner/);
  const visible = registry("verify", [
    404,
    ...Array(8).fill(pending),
    published,
    404,
    published,
    tarball,
  ]);
  assert.equal(visible.status, 0, visible.stderr);
  assert.deepEqual(JSON.parse(visible.stdout), { now: 200000, reads: 13 });
  const altered = registry("verify", [published, "different bytes"]);
  assert.match(altered.stderr, /Published tarball checksum mismatch/);
  assert.deepEqual(JSON.parse(altered.stdout), { now: 0, reads: 2 });
  const timeout = registry("verify", [pending]);
  assert.match(timeout.stderr, /missing after 15 minutes/);
  assert.deepEqual(JSON.parse(timeout.stdout), { now: 900000, reads: 46 });
  for (const conflict of [
    { ...published, "dist-tags": { next: rc, latest: rc } },
    { ...published, "dist-tags": { next: "0.1.0-rc.3" } },
    { ...published, versions: { [rc]: { dist: { integrity: "wrong" } } } },
  ]) {
    const failed = registry("verify", [conflict, published]);
    assert.notEqual(failed.status, 0);
    assert.deepEqual(JSON.parse(failed.stdout), { now: 0, reads: 1 });
  }
});
