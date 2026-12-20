import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { Code, ConnectError, WatchEventType } from "@prokrust-ai/sdk";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { savePrediction } from "../examples/observe.mjs";
import { dir, mock } from "./https.mjs";

const resource = { namespace: "lab", name: "run", uid: "u1" };
const snapshot = { type: "WATCH_EVENT_TYPE_SNAPSHOT", resource };
const changed = {
  type: "WATCH_EVENT_TYPE_MODIFIED",
  resource: { ...resource, resourceVersion: "7" },
};
const deleted = { type: "WATCH_EVENT_TYPE_DELETED", resource };
const target = { podName: "worker-1", container: "main" };
const line = { ...target, line: "starting 日" };
const failure = { error: { code: "unavailable", message: "lost" } };
const unavailable = (e) =>
  e instanceof ConnectError && e.code === Code.Unavailable;

function frame(item, flag = 0) {
  const payload = Buffer.from(JSON.stringify(item));
  const header = Buffer.alloc(5);
  header[0] = flag;
  header.writeUInt32BE(payload.length, 1);
  return Buffer.concat([header, payload]);
}

function stream(messages, end = {}) {
  return (res) => {
    res.writeHead(200, { "Content-Type": "application/connect+json" });
    const bytes = Buffer.concat([
      ...messages.map((m) => frame(m)),
      ...(end === null ? [] : [frame(end, 2)]),
    ]);
    res.write(bytes.subarray(0, 3));
    setImmediate(() => res.end(bytes.subarray(3)));
  };
}

test("all seven watches and five log services use the selected owner and target", async (t) => {
  const services = [
    ["snapshotBuilds", "CatalogService", "SnapshotBuild", true],
    ["tableSnapshots", "CatalogService", "TableSnapshot", true],
    ["graphSnapshots", "CatalogService", "GraphSnapshot", true],
    ["training", "TrainingService", "TrainingRun", true],
    ["trainingStudies", "TrainingService", "TrainingStudy", false],
    ["predictions", "PredictionService", "PredictionRun", true],
    ["inferenceEndpoints", "PredictionService", "InferenceEndpoint", false],
  ];
  const replies = services.flatMap(([, , , logs]) => [
    stream([snapshot, changed, deleted]),
    ...(logs
      ? [
          [200, { targets: [{ ...target, phase: "Running" }] }],
          stream([line, { ...target, line: "" }]),
        ]
      : []),
  ]);
  const { client, check } = await mock(t, replies);
  let i = 0;
  for (const [key, service, kind, logs] of services) {
    const api = client[key];
    const events = await Array.fromAsync(api.watch(resource));
    assert.deepEqual(
      events.map((e) => e.type),
      [
        WatchEventType.SNAPSHOT,
        WatchEventType.MODIFIED,
        WatchEventType.DELETED,
      ],
    );
    assert.equal(events[1].resource.resourceVersion, "7");
    assert.deepEqual(check(i++, service + "/Watch" + kind), resource);
    if (!logs) continue;
    const [pod] = await api.logTargets(resource);
    assert.equal(pod.phase, "Running");
    assert.deepEqual(
      check(i++, service + "/List" + kind + "LogTargets"),
      resource,
    );
    const lines = await Array.fromAsync(
      api.logs(resource, pod, { tailLines: 10000, follow: true }),
    );
    assert.deepEqual(
      lines.map((l) => l.line),
      [line.line, ""],
    );
    assert.deepEqual(check(i++, service + "/Stream" + kind + "Logs"), {
      ...resource,
      ...target,
      tailLines: "10000",
      follow: true,
    });
  }
});

test("a caller reopening a watch pins the original UID, reloads the KSA and stops on deletion", async (t) => {
  let i = 0;
  const { client, check } = await mock(
    t,
    [stream([snapshot]), stream([snapshot, deleted])],
    { ksaToken: () => "tok-" + ++i },
  );
  const events = client.training.watch("run");
  assert.equal(i, 0);
  const first = await events.next();
  assert.equal((await events.next()).done, true);
  const next = client.training.watch(first.value.resource);
  assert.deepEqual(
    (await Array.fromAsync(next)).map((e) => e.type),
    [WatchEventType.SNAPSHOT, WatchEventType.DELETED],
  );
  assert.deepEqual(check(0, "TrainingService/WatchTrainingRun", "tok-1"), {
    namespace: "lab",
    name: "run",
  });
  assert.deepEqual(
    check(1, "TrainingService/WatchTrainingRun", "tok-2"),
    resource,
  );
});

test("a watch by name rejects replacements even when the caller mutates its snapshot", async (t) => {
  const { client } = await mock(t, [
    stream([snapshot, { ...changed, resource: { ...resource, uid: "u2" } }]),
  ]);
  const watch = client.tableSnapshots.watch("run");
  const first = await watch.next();
  first.value.resource.uid = "u2";
  await assert.rejects(watch.next(), /identity/);
});

test("rejects replaced owners, events out of order and wrong log targets", async (t) => {
  const bad = [
    [],
    [changed],
    [snapshot, snapshot],
    [snapshot, deleted, changed],
    [snapshot, { type: 0, resource }],
    [{ type: 1 }],
    ...[
      { namespace: "other" },
      { uid: "" },
      { uid: "u2" },
      { name: "other" },
    ].map((v) => [snapshot, { ...changed, resource: { ...resource, ...v } }]),
  ];
  const { client } = await mock(t, [
    ...bad.map((ms) => stream(ms)),
    [200, { targets: [{ podName: "pod" }] }],
    stream([line, { ...line, container: "other" }]),
    stream([{ ...line, podName: "other" }]),
  ]);
  for (const ms of bad)
    await assert.rejects(
      Array.fromAsync(client.training.watch(resource)),
      /snapshot|sequence|identity/,
    );
  await assert.rejects(client.training.logTargets(resource), /container/);
  for (let i = 0; i < 2; i++)
    await assert.rejects(
      Array.fromAsync(client.training.logs(resource, target)),
      /target/,
    );
});

test("late failures and incomplete streams surface without replay", async (t) => {
  const { client } = await mock(t, [
    stream([snapshot], failure),
    stream([line], failure),
    stream([line], null),
  ]);
  const watch = client.training.watch("run");
  assert.equal((await watch.next()).value.type, WatchEventType.SNAPSHOT);
  await assert.rejects(watch.next(), unavailable);
  const logs = client.training.logs(resource, target);
  assert.equal((await logs.next()).value.line, line.line);
  await assert.rejects(logs.next(), unavailable);
  await assert.rejects(
    Array.fromAsync(client.training.logs(resource, target)),
    /EndStream/,
  );
});

test(
  "deliver data while open and close the request on break, abort and timeout",
  { timeout: 6000 },
  async (t) => {
    function open(item) {
      const { promise, resolve } = Promise.withResolvers();
      return {
        closed: promise,
        reply: (res) => {
          res.on("close", resolve);
          res.writeHead(200, { "Content-Type": "application/connect+json" });
          res.write(frame(item));
        },
      };
    }
    const watch = open(snapshot),
      log = open(line),
      stalled = open(line);
    const { client } = await mock(t, [watch.reply, log.reply, stalled.reply]);
    for await (const event of client.training.watch("run")) {
      assert.equal(event.type, WatchEventType.SNAPSHOT);
      break;
    }
    await watch.closed;
    const stop = new AbortController();
    const logs = client.training.logs(resource, target, {
      signal: stop.signal,
    });
    assert.equal((await logs.next()).value.line, line.line);
    const pending = logs.next();
    stop.abort();
    await assert.rejects(
      pending,
      (e) => e.code === Code.Canceled || e.name === "AbortError",
    );
    await log.closed;
    await assert.rejects(
      Array.fromAsync(
        client.training.logs(resource, target, { timeoutMs: 250 }),
      ),
      { code: Code.DeadlineExceeded },
    );
    await stalled.closed;
  },
);

const sha = (data) =>
  "sha256:" + createHash("sha256").update(data).digest("hex");
const manifestDigest = sha("publication");
function publication(bytes) {
  const file = {
    index: 2,
    filename: "out.csv",
    mediaType: "text/csv",
    sizeBytes: String(bytes.length),
    digest: sha(bytes),
  };
  const listing = [200, { manifestDigest, files: [file] }];
  const chunk = (start = 0, end = bytes.length) => ({
    manifestDigest,
    file,
    offset: String(start),
    data: bytes.subarray(start, end).toString("base64"),
  });
  return { file, listing, chunk };
}
test("table and prediction downloads pin manifest and index, including empty files", async (t) => {
  const data = Buffer.alloc(65539, 0xfa);
  const full = publication(data);
  const empty = publication(Buffer.alloc(0));
  const { client, check } = await mock(t, [
    [200, { manifestDigest, hasMore: true, nextOffset: 2 }],
    full.listing,
    stream([full.chunk(0, 65536), full.chunk(65536)]),
    empty.listing,
    stream([empty.chunk()]),
  ]);
  const [entry] = await Array.fromAsync(
    client.tableSnapshots.files(resource, { pageSize: 2 }),
  );
  assert.deepEqual(check(0, "CatalogService/ListTableSnapshotFiles"), {
    ...resource,
    pageSize: 2,
  });
  assert.equal(check(1, "CatalogService/ListTableSnapshotFiles").offset, 2);
  assert.deepEqual(
    await client.tableSnapshots.download(resource, entry),
    new Uint8Array(data),
  );
  const expected = { ...resource, manifestDigest, fileIndex: 2 };
  assert.deepEqual(
    check(2, "CatalogService/DownloadTableSnapshotFile"),
    expected,
  );
  const [zero] = await Array.fromAsync(client.predictions.files(resource));
  assert.equal((await client.predictions.download(resource, zero)).length, 0);
  assert.deepEqual(
    check(4, "PredictionService/DownloadPredictionRunFile"),
    expected,
  );
});

test("never return bytes for invalid, incomplete or failed downloads", async (t) => {
  const { listing, file, chunk } = publication(Buffer.from("abc"));
  const empty = publication(Buffer.alloc(0));
  const large = publication(Buffer.alloc(65537));
  const bad = [
    stream([]),
    stream([chunk(0, 2)]),
    stream([chunk(0, 2), chunk(1)]),
    stream([chunk(0, 0)]),
    stream([chunk(), chunk()]),
    stream([{ ...chunk(), offset: "1" }]),
    stream([{ ...chunk(), manifestDigest: sha("other") }]),
    ...[
      { filename: "other" },
      { index: 3 },
      { digest: sha("other") },
      { mediaType: "other" },
      { sizeBytes: "42" },
    ].map((v) => stream([{ ...chunk(), file: { ...file, ...v } }])),
    stream([{ ...chunk(), data: "YWJk" }]),
    stream([chunk()], failure),
    stream([chunk()], null),
  ];
  const { client } = await mock(t, [
    listing,
    ...bad,
    empty.listing,
    stream([]),
    stream([empty.chunk(), empty.chunk()]),
    large.listing,
    stream([large.chunk()]),
  ]);
  const api = client.predictions;
  const [entry] = await Array.fromAsync(api.files(resource));
  for (const reply of bad)
    await assert.rejects(
      api.download(resource, entry),
      /Incomplete|offset|identity|checksum|unavailable|EndStream/i,
    );
  const [zero] = await Array.fromAsync(api.files(resource));
  await assert.rejects(api.download(resource, zero), /incomplete/i);
  await assert.rejects(api.download(resource, zero), /chunk/i);
  const [oversized] = await Array.fromAsync(api.files(resource));
  await assert.rejects(api.download(resource, oversized), /chunk/i);
});

test("reject invalid parameters and pre-aborted calls locally", async (t) => {
  const { client } = await mock(t, []);
  const api = client.predictions;
  await assert.rejects(api.watch(" ").next(), /name/);
  await assert.rejects(api.watch({ ...resource, uid: "" }).next(), /UID/);
  await assert.rejects(
    api.watch("run", { signal: AbortSignal.abort() }).next(),
    { name: "AbortError" },
  );
  await assert.rejects(
    api.watch(resource, { timeoutMs: -1 }).next(),
    RangeError,
  );
  await assert.rejects(
    api.logTargets({ ...resource, namespace: "other" }),
    /namespace/,
  );
  for (const tailLines of [-1, 0.25, 10001])
    await assert.rejects(
      api.logs(resource, target, { tailLines }).next(),
      RangeError,
    );
  await assert.rejects(
    api.files(resource, { pageSize: 101 }).next(),
    RangeError,
  );
  const file = { ...publication(Buffer.from("abc")).file, sizeBytes: 3n };
  for (const v of [
    { digest: "invalid" },
    { sizeBytes: 16777217n },
    { index: -1 },
  ])
    await assert.rejects(
      api.download(resource, { manifestDigest, file: { ...file, ...v } }),
      /SHA-256|size/,
    );
});

test("download example never writes unverified data or overwrites an existing file", async (t) => {
  const output = join(dir, "selected.csv");
  const data = Buffer.from("abc");
  const { listing, chunk } = publication(data);
  const { client } = await mock(t, [
    listing,
    stream([chunk()], failure),
    listing,
    stream([chunk()]),
    listing,
    stream([chunk()]),
  ]);
  const save = () => savePrediction(client.predictions, resource, 2, output);
  await assert.rejects(save(), unavailable);
  assert.equal(existsSync(output), false);
  await save();
  await assert.rejects(save(), { code: "EEXIST" });
  assert.deepEqual(readFileSync(output), data);
});

test("Connect errors keep safe messages and codes without exposing echoed KSA credentials", async (t) => {
  const sensitive = {
    code: "permission_denied",
    message: "denied Bearer fake-ksa",
  };
  const { client } = await mock(t, [
    [403, sensitive],
    stream([snapshot], { error: sensitive }),
    stream([line], {
      error: { code: "permission_denied", message: "log access denied" },
    }),
    stream([line], {
      error: { code: "permission_denied", message: "denied" },
      metadata: { "x-debug": ["fake-ksa"] },
    }),
    stream([line], {
      error: {
        code: "permission_denied",
        details: [
          {
            type: "example.Detail",
            value: Buffer.from("fake-ksa").toString("base64"),
          },
        ],
      },
    }),
  ]);
  const safe = (e) =>
    e instanceof ConnectError &&
    e.code === Code.PermissionDenied &&
    !e.message.includes("fake-ksa") &&
    !e.rawMessage.includes("fake-ksa") &&
    !Array.from(e.metadata.values()).some((v) => v.includes("fake-ksa")) &&
    e.details.length === 0 &&
    !e.cause;
  await assert.rejects(client.training.logTargets(resource), safe);
  await assert.rejects(Array.fromAsync(client.training.watch(resource)), safe);
  await assert.rejects(
    Array.fromAsync(client.training.logs(resource, target)),
    (e) => safe(e) && e.rawMessage === "log access denied",
  );
  for (let i = 0; i < 2; i++)
    await assert.rejects(
      Array.fromAsync(client.training.logs(resource, target)),
      safe,
    );
});
