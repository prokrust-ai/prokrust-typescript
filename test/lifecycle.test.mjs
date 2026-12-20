import specs from "./specs.json" with { type: "json" };
import assert from "node:assert/strict";
import { test } from "node:test";
import { CancellationDisposition, Code, ConnectError } from "@prokrust-ai/sdk";
import { mock } from "./https.mjs";

const identity = { namespace: "lab", name: "events", uid: "u1" };
const owner = { ...identity, resourceVersion: "0009/opaque+=" };
const refreshed = { ...owner, resourceVersion: "new" };
const connectionType = {
  apiVersion: "sources.example/v1",
  kind: "CustomConnection",
};
const child = { kind: "TrainingRun", name: "model", uid: "trial-01" };
const model = { kind: "Model", name: "model", uid: "model-01" };
const approved = { allowed: true, permissionsKnown: true };
const cascade = { ...approved, children: [model, child], activeCount: 1 };
const queryReview = {
  resource: refreshed,
  allowed: false,
  permissionsKnown: true,
  reason: "Use a cascade",
  dependants: [model, child],
  queryCascade: cascade,
  finalizers: ["cleanup"],
  retentionNotice: "Retains artifacts",
};
const studyReview = {
  resource: refreshed,
  ...approved,
  studyChildren: { ...approved, children: [child] },
};
const ack = { resource: refreshed, deletionRequested: true };
const requestId = "retry-001";
const attempt = { name: "attempt-1", uid: "build-1", ordinal: 1 };
const retry = {
  commandId: "command-1",
  sequence: 2n,
  failedBuildRefs: [attempt],
  resourceOverrides: { $graph: { requests: { cpu: "1" } } },
};
const build = {
  ...refreshed,
  name: "build",
  uid: "new-build",
  spec: {
    request: {
      requestId,
      snapshotRef: { kind: "TableSnapshot", name: "events", uid: "u1" },
    },
  },
};

test("six updates and seven cancellations use the current version and a fresh KSA on each call", async (t) => {
  const methods = [
    ["Catalog", "UpdateTable"],
    ["Catalog", "UpdateGraph"],
    ["Catalog", "UpdatePredictionQuery"],
    ["Catalog", "UpdateBallistaCluster"],
    ["Catalog", "UpdateProkrustPolicy"],
    ["Prediction", "UpdateInferenceEndpoint"],
    ["Catalog", "CancelTableSnapshot"],
    ["Catalog", "CancelGraphSnapshot"],
    ["Catalog", "CancelSnapshotPreparation"],
    ["Training", "CancelTrainingRun"],
    ["Training", "CancelTrainingStudy"],
    ["Prediction", "CancelPredictionRun"],
    ["Catalog", "CancelSnapshotBuild"],
  ];
  let token = 0;
  const { client, check } = await mock(
    t,
    methods.map(([, method]) => [
      200,
      method === "CancelSnapshotBuild"
        ? {
            resource: refreshed,
            disposition: "CANCELLATION_DISPOSITION_TOO_LATE",
          }
        : refreshed,
    ]),
    { ksaToken: () => "rotated-" + ++token },
  );
  for (const [i, [service, method]] of methods.entries()) {
    const update = method.startsWith("Update");
    const spec = specs[method.slice(6) + "Spec"];
    const call = client.lifecycle[method[0].toLowerCase() + method.slice(1)];
    const result = await call(
      { ...owner, spec: { old: true }, labels: { skip: "it" } },
      ...(update ? [spec] : []),
    );
    if (method === "CancelSnapshotBuild")
      assert.equal(result.disposition, CancellationDisposition.TOO_LATE);
    assert.equal((result.resource ?? result).resourceVersion, "new");
    assert.deepEqual(
      check(i, service + "Service/" + method, "rotated-" + (i + 1)),
      update ? { ...owner, spec } : owner,
    );
  }
});

test("title explicitly sets, trims or clears the optional ProtoJSON field", async (t) => {
  const { client, check } = await mock(t, [
    [200, refreshed],
    [200, refreshed],
  ]);
  for (const [i, title] of ["  Events 日  ", ""].entries()) {
    await client.lifecycle.setResourceTitle("Graph", owner, title);
    assert.deepEqual(check(i, "CatalogService/SetResourceTitle"), {
      ...owner,
      kind: "Graph",
      title: title.trim(),
    });
  }
});

test("retrying a snapshot targets a UID and returns the build for that exact intent", async (t) => {
  const { client, check } = await mock(t, [
    [200, build],
    [
      200,
      {
        ...build,
        spec: {
          request: {
            requestId,
            snapshotRef: { kind: "GraphSnapshot", name: "events", uid: "u1" },
          },
        },
      },
    ],
    [200, { ...build, spec: {} }],
    [200, build],
  ]);
  const api = client.lifecycle;
  const options = {
    requestId,
    resources: { limits: { cpu: "1" } },
    placementTemplateRef: { name: "standard-cpu" },
  };
  const result = await api.retrySnapshot("TableSnapshot", owner, options);
  assert.equal(result.uid, "new-build");
  assert.deepEqual(check(0, "CatalogService/RetrySnapshot"), {
    ...identity,
    kind: "TableSnapshot",
    ...options,
  });
  await api.retrySnapshot("GraphSnapshot", owner, { requestId });
  assert.deepEqual(check(1, "CatalogService/RetrySnapshot"), {
    ...identity,
    kind: "GraphSnapshot",
    requestId,
  });
  await assert.rejects(
    api.retrySnapshot("TableSnapshot", owner, options),
    /identity/,
  );
  await assert.rejects(
    api.retrySnapshot("TableSnapshot", owner, { requestId: "different" }),
    /identity/,
  );
});

test("preparation retry preserves exact failed attempts, overrides and command sequence on caller replay", async (t) => {
  const { client, check } = await mock(t, [
    [503, { code: "unavailable", message: "lost response" }],
    [200, refreshed],
  ]);
  const call = () => client.lifecycle.retrySnapshotPreparation(owner, retry);
  await assert.rejects(call(), { code: Code.Unavailable });
  assert.equal((await call()).uid, owner.uid);
  for (const i of [0, 1])
    assert.deepEqual(check(i, "CatalogService/RetrySnapshotPreparation"), {
      ...owner,
      ...retry,
      sequence: "2",
    });
});

test("ordinary deletion across all 15 kinds sends identity only and never opts in to child deletion", async (t) => {
  const methods = [
    ...[
      "Table",
      "Graph",
      "TableSnapshot",
      "GraphSnapshot",
      "SnapshotBuild",
      "SnapshotPreparation",
      "ProkrustPolicy",
      "BallistaCluster",
      "ArtifactStore",
      "PredictionQuery",
    ].map((kind) => ["Catalog", kind]),
    ...["TrainingStudy", "TrainingRun", "Model"].map((kind) => [
      "Training",
      kind,
    ]),
    ["Prediction", "PredictionRun"],
    ["Prediction", "InferenceEndpoint"],
  ];
  const { client, check } = await mock(
    t,
    methods.map(() => [200, ack]),
  );
  for (const [i, [service, kind]] of methods.entries()) {
    const result = await client.lifecycle["delete" + kind](
      {
        ...owner,
        queryCascade: cascade,
        studyChildren: studyReview.studyChildren,
      },
      { queryCascade: cascade },
    );
    assert.equal(result.deletionRequested, true);
    assert.deepEqual(check(i, service + "Service/Delete" + kind), owner);
  }
});

test("provider deletion includes the advertised type and accepts acknowledgement without a resource", async (t) => {
  const { client, check } = await mock(t, [
    [200, { deletionRequested: true }],
    [200, {}],
  ]);
  const result = await client.lifecycle.deleteSourceConnection(
    connectionType,
    owner,
  );
  assert.equal(result.deletionRequested, true);
  assert.deepEqual(check(0, "ProviderCatalogService/DeleteSourceConnection"), {
    ...owner,
    type: connectionType,
  });
  await assert.rejects(
    client.lifecycle.deleteSourceConnection(connectionType, owner),
    /acknowledged/,
  );
});

test("query cascade binds the reviewed version, complete immutable inventory and request ID to this client", async (t) => {
  const { client, check } = await mock(t, [
    [200, queryReview],
    [503, { code: "unavailable", message: "lost response" }],
    [200, ack],
  ]);
  const { client: other } = await mock(t, []);
  const api = client.lifecycle;
  const review = await api.reviewDeletion("PredictionQuery", owner);
  assert.deepEqual(check(0, "CatalogService/ReviewDeletion"), {
    ...identity,
    kind: "PredictionQuery",
  });
  assert.equal(review.allowed, false);
  assert.equal(review.retentionNotice, "Retains artifacts");
  assert.equal(review.queryCascade.activeCount, 1);
  assert.throws(() => review.queryCascade.children.pop(), TypeError);
  assert.throws(
    () => (review.queryCascade.children[0].uid = "other"),
    TypeError,
  );
  assert.throws(() => (review.resource.resourceVersion = "other"), TypeError);
  await assert.rejects(
    api.deleteTrainingStudyWithChildren(review, requestId),
    /review/i,
  );
  await assert.rejects(
    api.deletePredictionQueryCascade({ ...review }, requestId),
    /review/i,
  );
  await assert.rejects(
    other.lifecycle.deletePredictionQueryCascade(review, requestId),
    /review/i,
  );
  await assert.rejects(
    api.deletePredictionQueryCascade(review, "short"),
    RangeError,
  );
  await assert.rejects(
    api.deletePredictionQueryCascade(review, "x".repeat(65)),
    RangeError,
  );
  const submit = () => api.deletePredictionQueryCascade(review, requestId);
  await assert.rejects(
    submit(),
    (e) => e instanceof ConnectError && e.code === Code.Unavailable,
  );
  await assert.rejects(
    api.deletePredictionQueryCascade(review, "new-request"),
    /original request ID/,
  );
  await submit();
  for (const i of [1, 2])
    assert.deepEqual(check(i, "CatalogService/DeletePredictionQuery"), {
      ...refreshed,
      queryCascade: { requestId, children: [model, child] },
    });
});

test("study deletion requires explicit child removal and copies only reviewed TrainingRuns", async (t) => {
  const { client, check } = await mock(t, [
    [200, studyReview],
    [200, ack],
    [200, ack],
  ]);
  const api = client.lifecycle;
  const review = await api.reviewDeletion("TrainingStudy", owner);
  await api.deleteTrainingStudy(review.resource);
  await api.deleteTrainingStudyWithChildren(review, requestId);
  assert.deepEqual(check(1, "TrainingService/DeleteTrainingStudy"), refreshed);
  assert.deepEqual(check(2, "TrainingService/DeleteTrainingStudy"), {
    ...refreshed,
    studyChildren: { requestId, children: [child] },
  });
});

test("blocked, incomplete, mixed and ambiguous inventories fail before any delete", async (t) => {
  const invalidQueries = [
    { ...queryReview, permissionsKnown: false },
    { ...queryReview, managed: true },
    { ...queryReview, queryCascade: undefined },
    { ...queryReview, studyChildren: studyReview.studyChildren },
    ...[
      { allowed: false },
      { permissionsKnown: false },
      { blockers: [child] },
      { children: [] },
      { children: [child, child] },
      { children: [model, { ...model, uid: "new" }] },
      { children: [child, { ...model, uid: child.uid }] },
      { children: [{ ...model, kind: "InferenceEndpoint" }] },
      { children: [{ ...child, uid: "" }] },
      {
        children: Array.from({ length: 513 }, (_, i) => ({
          ...child,
          name: "t" + i,
          uid: "u" + i + "t",
        })),
      },
    ].map((v) => ({ ...queryReview, queryCascade: { ...cascade, ...v } })),
  ];
  const invalidStudies = [
    { ...studyReview, allowed: false },
    { ...studyReview, queryCascade: cascade },
    ...[
      { children: [] },
      { children: [model] },
      { permissionsKnown: false },
      { allowed: false },
      {
        children: Array.from({ length: 17 }, (_, i) => ({
          ...child,
          name: "r" + i,
          uid: "r" + i,
        })),
      },
    ].map((v) => ({
      ...studyReview,
      studyChildren: { ...studyReview.studyChildren, ...v },
    })),
  ];
  const { client } = await mock(
    t,
    [...invalidQueries, ...invalidStudies].map((body) => [200, body]),
  );
  const api = client.lifecycle;
  for (const _ of invalidQueries)
    await assert.rejects(
      api.deletePredictionQueryCascade(
        await api.reviewDeletion("PredictionQuery", owner),
        requestId,
      ),
      /review/i,
    );
  for (const _ of invalidStudies)
    await assert.rejects(
      api.deleteTrainingStudyWithChildren(
        await api.reviewDeletion("TrainingStudy", owner),
        requestId,
      ),
      /review/i,
    );
});

test("rejects mismatched responses, absent acknowledgements and unknown build dispositions", async (t) => {
  const replaced = { ...refreshed, uid: "other" };
  const { client } = await mock(t, [
    [200, replaced],
    [200, replaced],
    [200, { resource: replaced }],
    [200, { ...ack, resource: replaced }],
    [200, { deletionRequested: true }],
    [200, { resource: owner }],
    [200, { resource: refreshed, disposition: 0 }],
    [200, { resource: replaced, disposition: 1 }],
  ]);
  const api = client.lifecycle;
  await assert.rejects(api.updateTable(owner, specs.TableSpec), /identity/);
  await assert.rejects(api.cancelTrainingRun(owner), /identity/);
  await assert.rejects(api.reviewDeletion("Table", owner), /identity/);
  await assert.rejects(api.deleteTable(owner), /identity/);
  await assert.rejects(api.deleteTable(owner), /identity/);
  await assert.rejects(api.deleteTable(owner), /acknowledged/);
  await assert.rejects(api.cancelSnapshotBuild(owner), /disposition/);
  await assert.rejects(api.cancelSnapshotBuild(owner), /identity/);
});

test("invalid lifecycle inputs never issue requests", async (t) => {
  const { client } = await mock(t, []);
  const api = client.lifecycle;
  for (const patch of [
    { namespace: "other" },
    { uid: "" },
    { name: " " },
    { resourceVersion: "" },
    { resourceVersion: 12 },
    { deletionTimestamp: "now" },
  ]) {
    await assert.rejects(api.cancelTrainingRun({ ...owner, ...patch }));
    await assert.rejects(api.deletePredictionQuery({ ...owner, ...patch }));
    await assert.rejects(api.updateGraph({ ...owner, ...patch }, {}));
  }
  for (const title of [undefined, null, 1, "a\nb", "x".repeat(121), "a\u2028b"])
    await assert.rejects(api.setResourceTitle("Table", owner, title));
  for (const spec of [
    undefined,
    [],
    { nested: { bad: 2 ** 53 } },
    { value: NaN },
  ])
    await assert.rejects(api.updateTable(owner, spec));
  await assert.rejects(api.setResourceTitle("SnapshotBuild", owner, "title"));
  await assert.rejects(api.reviewDeletion("Unsupported", owner));
  await assert.rejects(
    api.deleteSourceConnection({ ...connectionType, kind: " " }, owner),
  );
  for (const options of [
    { requestId: "UpperCase" },
    { requestId: "x" },
    { requestId, resources: [] },
    { requestId, placementTemplateRef: { name: "" } },
  ])
    await assert.rejects(api.retrySnapshot("TableSnapshot", owner, options));
  await assert.rejects(
    api.retrySnapshot("SnapshotBuild", owner, { requestId }),
  );
  for (const override of [
    { commandId: "x" },
    { sequence: 0n },
    { sequence: 1 },
    { sequence: 9007199254740992n },
    { failedBuildRefs: [] },
    { failedBuildRefs: [attempt, attempt] },
    { failedBuildRefs: Array(66).fill(attempt) },
    { failedBuildRefs: [{ ...attempt, ordinal: 0 }] },
    { failedBuildRefs: [{ ...attempt, ordinal: 2 ** 32 }] },
    { resourceOverrides: { bad: null } },
  ])
    await assert.rejects(
      api.retrySnapshotPreparation(owner, { ...retry, ...override }),
    );
});

test("conflicts and timeouts never trigger an automatic resubmit or a refresh", async (t) => {
  const { client } = await mock(t, [
    [409, { code: "aborted", message: "stale" }],
    null,
  ]);
  await assert.rejects(client.lifecycle.updateTable(owner, specs.TableSpec), {
    code: Code.Aborted,
  });
  await assert.rejects(
    client.lifecycle.deleteGraph(owner, { timeoutMs: 200 }),
    { code: Code.DeadlineExceeded },
  );
});

test("review example performs only a read and a deletion review", async (t) => {
  const { reviewQuery } = await import("../examples/review.mjs");
  const { client, check } = await mock(t, [
    [200, owner],
    [200, queryReview],
  ]);
  const review = await reviewQuery(client, "events");
  assert.equal(review.resource.resourceVersion, refreshed.resourceVersion);
  assert.equal(review.queryCascade.children.length, 2);
  assert.equal(check(0, "CatalogService/GetPredictionQuery").name, "events");
  assert.equal(check(1, "CatalogService/ReviewDeletion").uid, "u1");
});
