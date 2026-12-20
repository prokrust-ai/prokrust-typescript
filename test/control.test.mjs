import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import tls from "node:tls";

import { Client, Code, ConnectError, RunError } from "@prokrust-ai/sdk";

const dir = mkdtempSync(join(tmpdir(), "prokrust-node-"));
const originalRoots = tls.getCACertificates();
let identity;

before(() => {
  const key = join(dir, "key.pem");
  const cert = execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-keyout",
      key,
      "-days",
      "1",
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  tls.setDefaultCACertificates([cert]);
  identity = { cert, key: readFileSync(key) };
});

after(() => {
  tls.setDefaultCACertificates(originalRoots);
  rmSync(dir, { recursive: true, force: true });
});

async function mock(t, replies, credentials = { ksaToken: () => "fake-ksa" }) {
  const calls = [];
  const server = createServer(identity, async (req, res) => {
    let data = "";
    req.setEncoding("utf8");
    for await (const chunk of req) data += chunk;
    const reply = replies[calls.length];
    calls.push({
      url: req.url,
      method: req.method,
      headers: req.headers,
      body: data,
    });
    if (reply === null) return; // Deliberately stall until the caller aborts.
    const [status, body] = reply ?? [
      500,
      { code: "internal", message: "Unexpected RPC" },
    ];
    res.writeHead(status, {
      "Content-Type": "application/json",
      "Set-Cookie": "ignored=true",
      ...(status === 302 ? { Location: "/auth/login" } : {}),
    });
    res.end(JSON.stringify(body));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
    assert.equal(calls.length, replies.length, "unexpected RPC count");
  });
  const options = {
    origin: "https://127.0.0.1:" + server.address().port,
    namespace: "lab",
    timeoutMs: 3000,
    ...credentials,
  };
  const client = new Client(options);
  const check = (i, method, token = "fake-ksa") => {
    const request = calls[i];
    assert.equal(request.url, "/prokrust.api.v1alpha1." + method);
    assert.equal(request.method, "POST");
    assert.equal(request.headers["connect-protocol-version"], "1");
    assert.equal(request.headers["content-type"], "application/json");
    assert.equal(request.headers.authorization, "Bearer " + token);
    assert.equal(request.headers.cookie, undefined);
    const body = JSON.parse(request.body);
    assert.equal(body.namespace, "lab");
    return body;
  };
  return { client, options, calls, check };
}

const run = { namespace: "lab", name: "event-model", uid: "u1" };
const scores = { namespace: "lab", name: "event-scores", uid: "u2" };
function state(ref, phase, observedGeneration = 2) {
  return { ...ref, generation: "2", status: { phase, observedGeneration } };
}

test("catalog uses HTTPS, a fresh projected KSA token per page and opaque cursors", async (t) => {
  const path = join(dir, "token");
  const { client, check } = await mock(
    t,
    [
      [200, { resources: [{ name: "a" }], nextPageToken: "abc/+=" }],
      [200, { resources: [{ name: "b", resourceVersion: "0007" }] }],
      [200, { name: "events" }],
      [200, { guidance: "ready" }],
      [200, { providers: [{ id: "provider", enabled: true }] }],
      [200, { name: "predict-reading" }],
      [200, { name: "event-data" }],
      [200, { resources: [run] }],
      [200, { resources: [scores] }],
    ],
    { ksaTokenFile: path },
  );
  await assert.rejects(client.tables.get("missing"));
  for (const token of [" ", "unexpected\nheader"]) {
    writeFileSync(path, token);
    await assert.rejects(client.tables.get("invalid"));
  }
  writeFileSync(path, "first\n");
  const pages = client.tables.list({ pageSize: 1 });
  assert.equal((await pages.next()).value.name, "a");
  writeFileSync(path, "second");
  assert.equal((await pages.next()).value.resourceVersion, "0007");
  assert.equal((await pages.next()).done, true);
  assert.equal(check(0, "CatalogService/ListTables", "first").pageSize, 1);
  assert.equal(
    check(1, "CatalogService/ListTables", "second").pageToken,
    "abc/+=",
  );
  assert.equal((await client.tables.get("events")).name, "events");
  check(2, "CatalogService/GetTable", "second");
  assert.equal((await client.getNamespaceSetup()).guidance, "ready");
  check(3, "CatalogService/GetNamespaceSetup", "second");
  assert.equal(
    (await client.listConnectorProviders()).providers[0].enabled,
    true,
  );
  check(4, "ProviderCatalogService/ListConnectorProviders", "second");
  await client.getPredictionQuery("predict-reading");
  assert.equal(
    check(5, "CatalogService/GetPredictionQuery", "second").name,
    "predict-reading",
  );
  await client.getSnapshotPreparation("event-data");
  check(6, "CatalogService/GetSnapshotPreparation", "second");
  assert.equal((await Array.fromAsync(client.training.list()))[0].uid, run.uid);
  check(7, "TrainingService/ListTrainingRuns", "second");
  assert.equal(
    (await Array.fromAsync(client.predictions.list()))[0].uid,
    scores.uid,
  );
  check(8, "PredictionService/ListPredictionRuns", "second");
});

test("training and prediction use the same run identity and current status", async (t) => {
  const reportJson = '{"seed":18446744073709551615}';
  const manifestDigest = "sha256:fixture";
  let seq = 0;
  const { client, check } = await mock(
    t,
    [
      [200, state(run, "Pending")],
      [200, state(run, "Succeeded", 1)],
      [200, state(run, "Succeeded")],
      [200, { trainingRunUid: run.uid, reportJson }],
      [200, state(scores, "Running")],
      [200, state(scores, "Succeeded")],
      [
        200,
        {
          manifestDigest,
          files: [{ sizeBytes: "18446744073709551615" }],
          hasMore: true,
          nextOffset: 1,
        },
      ],
      [200, { manifestDigest, files: [{ index: 1 }] }],
      [
        200,
        {
          manifestDigest,
          file: {},
          columns: [{ name: "entity_key" }, { name: "prediction" }],
          rows: [{}, {}, {}, {}, {}],
          totalRows: "128",
          nextRowOffset: "5",
          hasMore: true,
        },
      ],
    ],
    { ksaToken: async () => "short-" + ++seq },
  );
  const spec = {
    seed: "42",
    future: { nested: [null, false, Number.MAX_SAFE_INTEGER] },
  };
  const train = await client.training.create(run.name, spec);
  assert.deepEqual(
    check(0, "TrainingService/CreateTrainingRun", "short-1").spec,
    spec,
  );
  const done = await client.training.wait(train, {
    intervalMs: 1,
    timeoutMs: 3000,
  });
  check(1, "TrainingService/GetTrainingRun", "short-2");
  check(2, "TrainingService/GetTrainingRun", "short-3");
  assert.equal((await client.training.report(done)).reportJson, reportJson);
  assert.equal(
    check(3, "TrainingService/GetTrainingRunReport", "short-4").uid,
    run.uid,
  );
  const job = await client.predictions.create(scores.name, {
    population: "AllEligible",
  });
  check(4, "PredictionService/CreatePredictionRun", "short-5");
  const ready = await client.predictions.wait(job, { timeoutMs: 3000 });
  check(5, "PredictionService/GetPredictionRun", "short-6");
  const files = await Array.fromAsync(
    client.predictions.files(ready, { pageSize: 1 }),
  );
  assert.equal(
    check(6, "PredictionService/ListPredictionRunFiles", "short-7").uid,
    scores.uid,
  );
  assert.equal(
    check(7, "PredictionService/ListPredictionRunFiles", "short-8").offset,
    1,
  );
  assert.equal(files[0].file.index, 0);
  assert.equal(files[0].file.sizeBytes, 18446744073709551615n);
  const preview = await client.predictions.preview(ready, files[0]);
  const request = check(8, "PredictionService/PreviewPredictionRun", "short-9");
  assert.equal(request.uid, scores.uid);
  assert.equal(request.manifestDigest, manifestDigest);
  assert.equal(request.fileIndex ?? 0, 0);
  assert.equal(request.rowLimit, 5);
  assert.equal(preview.rows.length, 5);
  assert.equal(preview.totalRows, 128n);
  assert.equal(preview.nextRowOffset, 5n);
  assert.deepEqual(
    preview.columns.map((c) => c.name),
    ["entity_key", "prediction"],
  );
});

test("authorization errors preserve codes and never trigger login or replay", async (t) => {
  const { client, check } = await mock(t, [
    [401, { code: "unauthenticated", message: "Expired" }],
    [403, { code: "permission_denied", message: "Denied" }],
    [302, {}],
    null,
  ]);
  for (const code of [Code.Unauthenticated, Code.PermissionDenied]) {
    await assert.rejects(
      client.tables.get("events"),
      (e) =>
        e instanceof ConnectError &&
        e.code === code &&
        !e.message.includes("fake-ksa"),
    );
  }
  await assert.rejects(client.tables.get("events"));
  await assert.rejects(
    client.training.create(run.name, {}, { timeoutMs: 150 }),
    (e) => e instanceof ConnectError && e.code === Code.DeadlineExceeded,
  );
  check(3, "TrainingService/CreateTrainingRun");
});

test("wait rejects replacement, deletion, failures and caller cancellation", async (t) => {
  const { client } = await mock(t, [
    [200, state({ ...run, uid: "other" }, "Succeeded")],
    [
      200,
      { ...state(run, "Succeeded"), deletionTimestamp: "2026-01-01T00:00:00Z" },
    ],
    [200, state(run, "Failed")],
    [200, state(run, "Cancelled")],
  ]);
  for (let i = 0; i < 4; i++) {
    await assert.rejects(
      client.training.wait(run, { timeoutMs: 1000 }),
      RunError,
    );
  }
  await assert.rejects(
    client.training.wait(run, { signal: AbortSignal.abort() }),
    { name: "AbortError" },
  );
});

test("nonadvancing pages and mismatched artifacts fail closed", async (t) => {
  const { client } = await mock(t, [
    [200, { nextPageToken: "same" }],
    [200, { nextPageToken: "same" }],
    [200, { trainingRunUid: "another" }],
    [200, { manifestDigest: "a", hasMore: true }],
    [200, { manifestDigest: "a", hasMore: true, nextOffset: 1 }],
    [200, { manifestDigest: "b" }],
    [200, { manifestDigest: "a", file: { index: 1 } }],
  ]);
  await assert.rejects(Array.fromAsync(client.tables.list()), /page token/i);
  await assert.rejects(client.training.report(run), /UID/);
  await assert.rejects(
    Array.fromAsync(client.predictions.files(scores)),
    /offset/i,
  );
  await assert.rejects(
    Array.fromAsync(client.predictions.files(scores)),
    /manifest/i,
  );
  await assert.rejects(
    client.predictions.preview(scores, {
      manifestDigest: "a",
      file: { index: 0 },
    }),
    /identity/i,
  );
});

test("bad origins, credentials and unsafe spec numbers fail before a request", async (t) => {
  const { client, options } = await mock(t, []);
  for (const origin of [
    "http://example.org",
    "https://user@host",
    "https://host/path",
    "https://host?query",
  ]) {
    assert.throws(() => new Client({ ...options, origin }), TypeError);
  }
  assert.throws(
    () => new Client({ ...options, ksaToken: undefined }),
    TypeError,
  );
  assert.throws(
    () => new Client({ ...options, ksaTokenFile: "file" }),
    TypeError,
  );
  for (const n of [Number.MAX_SAFE_INTEGER + 1, -Infinity, NaN]) {
    await assert.rejects(
      async () => client.training.create(run.name, { nested: [n] }),
      RangeError,
    );
  }
  await assert.rejects(client.training.report({ ...run, namespace: "other" }));
});

test("creation verifies the response UID, namespace and name", async (t) => {
  const { client } = await mock(t, [
    [200, { ...run, uid: "" }],
    [200, { ...scores, namespace: "other" }],
    [200, { ...scores, name: "wrong" }],
  ]);
  await assert.rejects(client.training.create(run.name, {}), RunError);
  await assert.rejects(client.predictions.create(scores.name, {}), RunError);
  await assert.rejects(client.predictions.create(scores.name, {}), RunError);
});

test("row cursors preserve uint64 offsets and must advance", async (t) => {
  const rowOffset = 9007199254740993n;
  const { client, check } = await mock(t, [
    [
      200,
      {
        manifestDigest: "digest",
        file: {},
        hasMore: true,
        nextRowOffset: rowOffset.toString(),
      },
    ],
  ]);
  const entry = { manifestDigest: "digest", file: { index: 0 } };
  await assert.rejects(
    client.predictions.preview(scores, entry, { rowOffset }),
    /offset/i,
  );
  assert.equal(
    check(0, "PredictionService/PreviewPredictionRun").rowOffset,
    rowOffset.toString(),
  );
});

test("token callback failures do not expose the underlying exception", async (t) => {
  const { client } = await mock(t, [], {
    ksaToken() {
      throw new Error("sensitive callback detail");
    },
  });
  await assert.rejects(
    client.tables.get("events"),
    (e) => !String(e).includes("sensitive callback detail"),
  );
});

const connectionType = {
  apiVersion: "sources.example/v2",
  kind: "ExternalConnection",
};
const connection = { namespace: "lab", name: "external", uid: "source-uid" };
const base64 = (data) => Buffer.from(data).toString("base64");

test("source connections keep JSON bytes and opaque cursors with fresh KSA credentials", async (t) => {
  let seq = 0;
  const raw = Buffer.from('{"seed":18446744073709551615,"label":"日"}');
  const next = { ...connection, name: "other", uid: "source-2" };
  const { client, check } = await mock(
    t,
    [
      [200, connection],
      [200, connection],
      [200, { connections: [connection], continueToken: "opaque+/=" }],
      [200, { connections: [next] }],
      [200, { responseJson: base64('{"usable":true}') }],
      [
        200,
        {
          responseJson: base64(
            JSON.stringify({
              entries: [
                {
                  displayName: "Events",
                  selectable: true,
                  canBrowseChildren: false,
                  selector: { schemaVersion: "v3", canonicalJson: base64(raw) },
                },
              ],
              nextPageToken: "/wA=",
            }),
          ),
        },
      ],
      [200, { responseJson: base64("{}") }],
      [
        200,
        {
          responseJson: base64(
            '{"metadata":{"estimatedRows":"18446744073709551615"}}',
          ),
        },
      ],
    ],
    { ksaToken: () => "token-" + ++seq },
  );
  const api = client.connections;
  const created = await api.create(connectionType, connection.name, raw);
  const current = await api.get(connectionType, created.name);
  assert.equal(created.uid, current.uid);
  assert.deepEqual(
    (await Array.fromAsync(api.list(connectionType, { pageSize: 1 }))).map(
      (x) => x.uid,
    ),
    [connection.uid, next.uid],
  );
  const source = { schemaVersion: "v3", config: { dataset: "events" } };
  const probe = await api.probe(connectionType, current);
  assert.equal(new TextDecoder().decode(probe.responseJson), '{"usable":true}');
  const first = await api.browse(connectionType, current, {
    pageSize: 77,
    parent: source,
  });
  assert.deepEqual([...first.nextPageToken], [255, 0]);
  const last = await api.browse(connectionType, current, {
    parent: source,
    pageToken: first.nextPageToken,
    pageSize: 77,
  });
  assert.equal(last.nextPageToken.length, 0);
  assert.equal(first.entries[0].canBrowseChildren, false);
  assert.equal(first.entries[0].selectable, true);
  const inspected = await api.inspect(
    connectionType,
    current,
    first.entries[0].selector,
  );
  assert.equal(
    new TextDecoder().decode(inspected.responseJson),
    '{"metadata":{"estimatedRows":"18446744073709551615"}}',
  );
  const rpc = (n, method) =>
    check(n, "ProviderCatalogService/" + method, "token-" + (n + 1));
  const ref = { type: connectionType, name: connection.name };
  assert.deepEqual(rpc(0, "CreateSourceConnection"), {
    ...ref,
    namespace: "lab",
    specJson: base64(raw),
  });
  assert.deepEqual(rpc(1, "GetSourceConnection"), { ...ref, namespace: "lab" });
  assert.deepEqual(rpc(2, "ListSourceConnections"), {
    namespace: "lab",
    type: connectionType,
    pageSize: 1,
  });
  assert.equal(rpc(3, "ListSourceConnections").continueToken, "opaque+/=");
  const id = { ...ref, uid: connection.uid };
  assert.deepEqual(rpc(4, "ProbeSourceConnection").connection, id);
  const browse = {
    namespace: "lab",
    connection: id,
    pageSize: 77,
    parent: {
      schemaVersion: "v3",
      configJson: base64(JSON.stringify(source.config)),
    },
  };
  assert.deepEqual(rpc(5, "BrowseConnectorSources"), browse);
  assert.deepEqual(rpc(6, "BrowseConnectorSources"), {
    ...browse,
    pageToken: "/wA=",
  });
  assert.deepEqual(rpc(7, "InspectConnectorSource"), {
    namespace: "lab",
    connection: id,
    selector: { schemaVersion: "v3", configJson: base64(raw) },
  });
});

test("connection inputs fail before sending malformed JSON, selectors or references", async (t) => {
  const { client } = await mock(t, []);
  const api = client.connections;
  for (const spec of [
    null,
    [],
    new Date(),
    { bad: NaN },
    { n: 2 ** 54 },
    Buffer.from("[1]"),
    Buffer.from([255]),
    Buffer.from('{"credential":"redacted"'),
  ]) {
    await assert.rejects(
      api.create(connectionType, "fixture", spec),
      (e) => !e.message.includes("redacted"),
    );
  }
  await assert.rejects(
    api.get({ apiVersion: "", kind: "K" }, "test"),
    /API version/,
  );
  await assert.rejects(
    api.probe(connectionType, { ...connection, uid: "" }),
    /UID/,
  );
  await assert.rejects(
    api.browse(connectionType, { ...connection, namespace: "other" }),
    /namespace/,
  );
  await assert.rejects(
    api.inspect(connectionType, connection, { schemaVersion: "", config: {} }),
    /schema version/,
  );
  await assert.rejects(
    api.browse(connectionType, connection, { pageSize: 1001 }),
    RangeError,
  );
  await assert.rejects(
    api.browse(connectionType, connection, { pageToken: "bad" }),
    /bytes/,
  );
  await assert.rejects(
    Array.fromAsync(api.list(connectionType, { pageSize: 13 })),
    RangeError,
  );
  await assert.rejects(
    client.tables.create("bad", { value: Number.POSITIVE_INFINITY }),
    RangeError,
  );
  await assert.rejects(client.createSnapshotPreparation("", {}), /name/);
  await assert.rejects(
    api.create(connectionType, "large", { v: "x".repeat(256 * 1024) }),
    RangeError,
  );
  await assert.rejects(
    api.browse(connectionType, connection, {
      pageToken: new Uint8Array(65537),
    }),
    RangeError,
  );
  await assert.rejects(
    api.inspect(connectionType, connection, {
      schemaVersion: "v1",
      config: { v: "x".repeat(65536) },
    }),
    RangeError,
  );
});

test("rejects a repeated connection cursor, malformed browse response and mismatched resource identity", async (t) => {
  const { client } = await mock(t, [
    [200, { continueToken: "again" }],
    [200, { continueToken: "again" }],
    [200, { responseJson: base64('{"nextPageToken":4}') }],
    [200, { ...connection, uid: "" }],
    [200, { ...connection, namespace: "other" }],
    [200, { ...connection, name: "wrong" }],
    [200, { name: "preview", namespace: "other" }],
    [200, { name: "preview", namespace: "lab" }],
  ]);
  const api = client.connections;
  await assert.rejects(Array.fromAsync(api.list(connectionType)), /Repeated/);
  await assert.rejects(api.browse(connectionType, connection), /page token/);
  await assert.rejects(
    api.create(connectionType, connection.name, {}),
    /identity/,
  );
  await assert.rejects(api.get(connectionType, connection.name), /identity/);
  await assert.rejects(client.graphs.get("graph"), /identity/);
  await assert.rejects(
    client.previewSnapshotPreparation("preview", {}),
    /identity/,
  );
  await assert.rejects(
    client.createSnapshotPreparation("preview", {}),
    /identity/,
  );
});

test("Synthetic example discovers the connection type and submits exactly the previewed intent", async (t) => {
  const { prepare } = await import("../examples/prepare.mjs");
  const type = {
    apiVersion: "sources.example/v3",
    kind: "SyntheticConnection",
  };
  const provider = {
    id: "prokrust.ai/synthetic",
    enabled: true,
    connections: [{ type }],
    selectors: [{ schemaVersion: "v1", defaultForNew: true }],
  };
  const obj = (name) => ({
    name,
    namespace: "lab",
    uid: name + "-uid",
    generation: "1",
  });
  const conditions = [
    "RuntimeReady",
    "ArtifactAccessReady",
    "AcceptingNewScans",
  ].map((type) => ({ type, status: "True", observedGeneration: 1 }));
  const pair = (name) => [
    [200, obj(name)],
    [200, { ...obj(name), status: { observedGeneration: 1, phase: "Ready" } }],
  ];
  const { client, check } = await mock(t, [
    [
      200,
      {
        providers: [{ ...provider, enabled: false, connections: [] }, provider],
      },
    ],
    [200, obj("fixture")],
    [200, { ...obj("fixture"), status: { observedGeneration: 1, conditions } }],
    ...pair("events"),
    ...pair("reference"),
    ...pair("event-graph"),
    ...pair("predict-reading"),
    [200, { namespace: "lab", name: "event-data", status: { advisory: true } }],
    ...pair("event-data"),
  ]);
  const result = await prepare(client, AbortSignal.timeout(4000));
  assert.equal(result.uid, "event-data-uid");
  const create = check(1, "ProviderCatalogService/CreateSourceConnection");
  assert.deepEqual(create.type, type);
  assert.deepEqual(JSON.parse(Buffer.from(create.specJson, "base64")), {
    seed: 42,
    partitions: 2,
    rowsPerPartition: 64,
  });
  const catalog = (n, method) => check(n, "CatalogService/" + method);
  for (const i of [3, 5]) {
    const { source } = catalog(i, "CreateTable").spec;
    assert.deepEqual(source.connectionRef, { ...type, name: "fixture" });
    assert.deepEqual(source.selector, {
      schemaVersion: "v1",
      config: { dataset: "events" },
    });
  }
  assert.equal(catalog(7, "CreateGraph").name, "event-graph");
  assert.equal(catalog(8, "GetGraph").name, "event-graph");
  assert.equal(
    catalog(9, "CreatePredictionQuery").spec.graphRef.name,
    "event-graph",
  );
  const preview = catalog(11, "PreviewSnapshotPreparation");
  assert.deepEqual(catalog(12, "CreateSnapshotPreparation"), preview);
  assert.equal(catalog(13, "GetSnapshotPreparation").name, result.name);
});

test("discovery rejects deleting connections, oversized continuations and stalled provider pages", async (t) => {
  const { client } = await mock(t, [
    [200, { continueToken: "日".repeat(1366) }],
    [200, { responseJson: base64('{"nextPageToken":"AP8="}') }],
  ]);
  const api = client.connections;
  const deleting = { ...connection, deletionTimestamp: "2026-01-01T00:00:00Z" };
  await assert.rejects(api.probe(connectionType, deleting), /deleted/);
  await assert.rejects(api.browse(connectionType, deleting), /deleted/);
  await assert.rejects(
    api.inspect(connectionType, deleting, { schemaVersion: "v1", config: {} }),
    /deleted/,
  );
  await assert.rejects(Array.fromAsync(api.list(connectionType)), /4096/);
  await assert.rejects(
    api.browse(connectionType, connection, {
      pageToken: Uint8Array.of(0, 255),
    }),
    /Repeated/,
  );
});
