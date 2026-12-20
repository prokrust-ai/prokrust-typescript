import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const name = "@prokrust-ai/sdk";
const number = "(0|[1-9][0-9]{0,8})";
const tagPattern = new RegExp(
  `^v${number}\\.${number}\\.${number}(?:-rc\\.([1-9][0-9]{0,8}))?$`,
);

function parse(tag) {
  const match = tagPattern.exec(tag);
  assert.ok(match && match[0] === tag, "Expected vX.Y.Z or vX.Y.Z-rc.N");
  return match.slice(1).map((n) => (n ? Number(n) : Infinity));
}

function prepare(version) {
  const pkg = JSON.parse(readFileSync("package.json"));
  const lock = JSON.parse(readFileSync("package-lock.json"));
  for (const item of [pkg, lock, lock.packages[""]]) {
    assert.equal(item.name, name);
    assert.equal(item.version, pkg.version);
  }
  pkg.version = lock.version = lock.packages[""].version = version;
  writeFileSync("package.json", JSON.stringify(pkg, null, 2) + "\n");
  writeFileSync("package-lock.json", JSON.stringify(lock, null, 2) + "\n");
}

function inspect(version, archive) {
  const entries = execFileSync("tar", ["-tzf", archive], { encoding: "utf8" })
    .trimEnd()
    .split("\n");
  for (const entry of entries) {
    assert.match(
      entry,
      /^package\/(dist\/[a-zA-Z0-9_/-]+(\.d\.ts|\.js)|package\.json|README\.md|LICENSE|NOTICE|sdk\.lock\.json)$/,
    );
  }
  for (const file of [
    "README.md",
    "LICENSE",
    "NOTICE",
    "sdk.lock.json",
    "dist/index.js",
    "dist/index.d.ts",
    "dist/v1alpha1.js",
    "dist/v1alpha1.d.ts",
  ]) {
    assert.ok(entries.includes("package/" + file), "Missing " + file);
  }
  const pkg = JSON.parse(
    execFileSync("tar", ["-xOzf", archive, "package/package.json"]),
  );
  assert.equal(pkg.name, name);
  assert.equal(pkg.version, version);
  assert.deepEqual(pkg.publishConfig, { access: "public" });
  assert.equal(pkg.repository, "github:prokrust-ai/prokrust-typescript");
  console.log(
    "sha512-" +
      createHash("sha512").update(readFileSync(archive)).digest("base64"),
  );
}

async function lookup(version, channel, integrity) {
  assert.match(integrity, /^sha512-[A-Za-z0-9+/]{86}==$/);
  const response = await fetch(
    "https://registry.npmjs.org/@prokrust-ai%2Fsdk",
    {
      signal: AbortSignal.timeout(30000),
      redirect: "error",
    },
  );
  assert.notEqual(
    response.status,
    404,
    "First publication requires an owner. See README.md.",
  );
  assert.equal(response.status, 200);
  const metadata = await response.json();
  assert.equal(metadata.name, name);
  const tags = metadata["dist-tags"];
  if (tags.latest)
    assert.equal(
      parse("v" + tags.latest)[3],
      Infinity,
      "latest points to a candidate",
    );
  if (metadata.versions[version]) {
    assert.equal(
      metadata.versions[version].dist.integrity,
      integrity,
      "Version checksum mismatch",
    );
    assert.equal(
      tags[channel],
      version,
      "Review existing channel before recovery",
    );
    console.log("present");
    return;
  }
  // Explicit npm --tag can otherwise move a channel backwards on a late rerun.
  for (const current of new Set([tags[channel], tags.latest].filter(Boolean))) {
    const next = parse("v" + version);
    const previous = parse("v" + current);
    const diff = next.findIndex((n, i) => n !== previous[i]);
    assert.ok(
      diff >= 0 && next[diff] > previous[diff],
      "Refusing a stale release",
    );
  }
  console.log("missing");
}

const [operation, tag, arg] = process.argv.slice(2);
const channel = parse(tag)[3] === Infinity ? "latest" : "next";
const version = tag.slice(1);
switch (operation) {
  case "prepare":
    prepare(version);
    console.log("version=" + version);
    console.log("channel=" + channel);
    break;
  case "inspect":
    inspect(version, arg);
    break;
  case "lookup":
    await lookup(version, channel, arg);
    break;
  default:
    throw new Error("Expected prepare, inspect or lookup");
}
