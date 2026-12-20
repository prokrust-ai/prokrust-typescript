import specs from "./specs.json" with { type: "json" };
import assert from "node:assert/strict";
import { test } from "node:test";
import { Code, LicenseReportScope } from "@prokrust-ai/sdk";
import { inspectTraining } from "../examples/diagnostics.mjs";
import { mock } from "./https.mjs";

const namespace = "lab";
const resource = { namespace, name: "unit", uid: "uid" };
const run = { ...resource, kind: "TrainingRun" };
const workflowRef = { namespace, name: "flow", uid: "wf-1", kind: "Workflow" };
const snapshotRef = { ...resource, kind: "TableSnapshot" };
const manifestDigest = "sha256:" + "a".repeat(64);
const entry = { manifestDigest, file: { index: 2 } };
const reportJson = '{"rows":9007199254740993}';
const large = 9007199254740993n;
const token = "opaque/+==";
const other = { ...resource, namespace: "elsewhere" };

test("workspace setup creates and reads fixed names with fresh credentials", async (t) => {
  const singleton = { ...resource, name: "default" };
  let n = 0;
  const { client, check } = await mock(t, Array(6).fill([200, singleton]), {
    ksaToken: () => "ksa-" + ++n,
  });
  let index = 0;
  for (const [api, kind] of [
    [client.artifactStore, "ArtifactStore"],
    [client.ballistaCluster, "BallistaCluster"],
    [client.prokrustPolicy, "ProkrustPolicy"],
  ]) {
    const spec = specs[kind + "Spec"];
    assert.equal((await api.create(spec)).uid, resource.uid);
    assert.deepEqual(
      check(index++, "CatalogService/Create" + kind, "ksa-" + index),
      { namespace, name: "default", spec },
    );
    assert.equal((await api.get()).uid, resource.uid);
    assert.deepEqual(
      check(index++, "CatalogService/Get" + kind, "ksa-" + index),
      { namespace, name: "default" },
    );
  }
});

test("snapshot, build, study, endpoint, model and input routes and continuation tokens", async (t) => {
  const objects = [
    "TableSnapshot",
    "GraphSnapshot",
    "SnapshotBuild",
    "TrainingStudy",
    "InferenceEndpoint",
  ];
  const list = [
    [200, { nextPageToken: token }],
    [200, { resources: [resource] }],
  ];
  const { client, check } = await mock(t, [
    ...objects.flatMap(() => [[200, resource], [200, resource], ...list]),
    [200, resource],
    [200, { trainingRunUid: "producer", reportJson }],
    ...list,
    ...list,
    ...list,
    ...list,
  ]);
  let index = 0;
  const page = async (fn, path) => {
    const rows = await Array.fromAsync(fn({ pageSize: 1 }));
    assert.deepEqual(
      rows.map((x) => x.uid),
      [resource.uid],
    );
    assert.deepEqual(check(index++, path), { namespace, pageSize: 1 });
    assert.deepEqual(check(index++, path), {
      namespace,
      pageSize: 1,
      pageToken: token,
    });
  };
  const { name } = resource;
  for (const [api, kind, service, plural] of [
    [client.tableSnapshots, objects[0], "CatalogService", "TableSnapshots"],
    [client.graphSnapshots, objects[1], "CatalogService", "GraphSnapshots"],
    [client.snapshotBuilds, objects[2], "CatalogService", "SnapshotBuilds"],
    [client.trainingStudies, objects[3], "TrainingService", "TrainingStudies"],
    [
      client.inferenceEndpoints,
      objects[4],
      "PredictionService",
      "InferenceEndpoints",
    ],
  ]) {
    const spec = specs[kind + "Spec"];
    assert.equal((await api.create(name, spec)).uid, resource.uid);
    assert.deepEqual(check(index++, service + "/Create" + kind), {
      namespace,
      name,
      spec,
    });
    assert.equal((await api.get(name)).uid, resource.uid);
    assert.deepEqual(check(index++, service + "/Get" + kind), {
      namespace,
      name,
    });
    await page(api.list, service + "/List" + plural);
  }
  const model = await client.models.get(name);
  assert.deepEqual(check(index++, "TrainingService/GetModel"), {
    namespace,
    name,
  });
  const report = await client.models.report(model);
  assert.equal(report.trainingRunUid, "producer");
  assert.equal(report.reportJson, reportJson);
  assert.deepEqual(check(index++, "TrainingService/GetModelReport"), resource);
  await page(client.models.list, "TrainingService/ListModels");
  await page(
    client.listPredictionQueries,
    "CatalogService/ListPredictionQueries",
  );
  await page(
    client.listSnapshotPreparations,
    "CatalogService/ListSnapshotPreparations",
  );
  await page(client.graphs.list, "CatalogService/ListGraphs");
});

test("snapshot counts, history, profile, conversion reports and bounded preview", async (t) => {
  const report = {
    reportDigest: manifestDigest,
    totalReports: 2,
    reportJson,
    truncated: true,
  };
  const { client, check } = await mock(t, [
    [200, { totalCount: 3, runningCount: 2, failedCount: 1 }],
    [200, { resources: [resource], nextPageToken: token }],
    [
      200,
      {
        snapshotRef,
        scope: "FullSnapshot",
        manifestDigest,
        rowCount: String(large),
        nullCount: "0",
        unavailableReason: "No event time",
      },
    ],
    [200, { manifestDigest, ...report }],
    [200, report],
    [200, { ...entry, hasMore: true, nextRowOffset: String(large + 1n) }],
  ]);
  const api = client.tableSnapshots;
  const counts = await api.history({ parentName: "table" });
  assert.equal(counts.failedCount, 1);
  assert.deepEqual(check(0, "CatalogService/ListSnapshotHistory"), {
    namespace,
    snapshotKind: "TableSnapshot",
    parentName: "table",
  });
  const opts = { orphanedOnly: true, pageSize: 1, pageToken: "before" };
  assert.equal(
    (await client.graphSnapshots.history(opts)).nextPageToken,
    token,
  );
  assert.deepEqual(check(1, "CatalogService/ListSnapshotHistory"), {
    namespace,
    snapshotKind: "GraphSnapshot",
    ...opts,
  });
  const profile = await api.profile(resource);
  assert.equal(profile.rowCount, large);
  assert.equal(profile.nullCount, 0n);
  assert.equal(profile.unavailableReason, "No event time");
  assert.deepEqual(
    check(2, "CatalogService/GetTableSnapshotProfile"),
    resource,
  );
  const published = await api.conversionReport(resource, {
    manifestDigest,
    reportIndex: 1,
  });
  assert.equal(published.reportJson, reportJson);
  assert.equal(published.truncated, true);
  assert.deepEqual(
    check(3, "CatalogService/GetTableSnapshotConversionReport"),
    { ...resource, manifestDigest, reportIndex: 1 },
  );
  assert.equal(
    (await api.conversionReport(resource, { manifestDigest: "" }))
      .manifestDigest,
    "",
  );
  assert.deepEqual(
    check(4, "CatalogService/GetTableSnapshotConversionReport"),
    resource,
  );
  const preview = await api.preview(resource, entry, {
    rowOffset: large,
    rowLimit: 3,
    maxBytes: 1024,
  });
  assert.equal(preview.nextRowOffset, large + 1n);
  assert.deepEqual(check(5, "CatalogService/PreviewTableSnapshot"), {
    ...resource,
    manifestDigest,
    fileIndex: 2,
    rowOffset: String(large),
    rowLimit: 3,
    maxBytes: 1024,
  });
});

test("activity pages retain planned nodes, inaccessible roots, and workflow pins", async (t) => {
  const { client, check } = await mock(t, [
    [
      200,
      {
        roots: [{ resourceRef: run }, { unavailableReason: "Forbidden" }],
        nextPageToken: token,
        revision: "008",
      },
    ],
    [200, { nodes: [{ id: "planned" }], incomplete: true }],
    [200, { workflowRef, phase: "Running" }],
    [200, { unavailableReason: "WorkflowUnavailable" }],
    [200, { workflowRef: { ...workflowRef, uid: "replacement" } }],
    [200, { nodes: [{ resourceRef: { ...run, ...other } }] }],
  ]);
  const api = client.activities;
  const filters = {
    kinds: ["TrainingRun"],
    states: ["Running"],
    pageSize: 2,
    pageToken: "start",
  };
  const page = await api.list(filters);
  assert.equal(page.revision, "008");
  assert.equal(page.roots[1].unavailableReason, "Forbidden");
  assert.deepEqual(check(0, "CatalogService/ListActivities"), {
    namespace,
    ...filters,
  });
  const root = page.roots[0].resourceRef;
  const graph = await api.get(root, { pageToken: token });
  assert.equal(graph.incomplete, true);
  assert.equal(graph.nodes[0].resourceRef, undefined);
  assert.deepEqual(check(1, "CatalogService/GetActivity"), {
    rootRef: run,
    pageToken: token,
  });
  assert.equal(
    (await api.execution(root, { workflowRef, pageSize: 1 })).phase,
    "Running",
  );
  assert.deepEqual(check(2, "CatalogService/GetActivityExecution"), {
    ownerRef: run,
    workflowRef,
    pageSize: 1,
  });
  assert.equal(
    (await api.execution(root)).unavailableReason,
    "WorkflowUnavailable",
  );
  await assert.rejects(api.execution(root, { workflowRef }), /identity/);
  await assert.rejects(api.get(root), /namespace/);
});

const attemptUid = "attempt-1";
const identity = { resourceUid: resource.uid, attemptUid };
const live = {
  ...identity,
  trainingRunUid: resource.uid,
  availability: "Live",
  stateToken: "opaque",
};
const query = { attemptUid, metricKeys: ["loss"], axis: "step", maxPoints: 4 };

test("run and model diagnostics preserve optional zero, cursors, resync and fixed export revision", async (t) => {
  const { client, check } = await mock(t, [
    [200, { ...live, notModified: true }],
    [
      200,
      { ...identity, cursor: token, hasMore: true, revision: String(large) },
    ],
    [200, { ...identity, resync: true }],
    [200, { ...identity, jsonl: reportJson + "\n", revision: String(large) }],
    [200, { ...live, trainingRunUid: "producer" }],
    [200, { ...identity, resync: true }],
    [
      200,
      {
        resourceUid: run.uid,
        trainingRunUid: run.uid,
        availability: "Pending",
      },
    ],
  ]);
  const api = client.training.diagnostics;
  const scope = { ...resource, resourceKind: "TrainingRun", attemptUid };
  const cached = await api.summary(resource, {
    attemptUid,
    ifRevision: 0n,
    ifStateToken: "opaque",
  });
  assert.equal(cached.notModified, true);
  assert.deepEqual(check(0, "TrainingService/GetTrainingDiagnosticsSummary"), {
    scope,
    ifRevision: "0",
    ifStateToken: "opaque",
  });
  const metrics = await api.metrics(resource, {
    ...query,
    from: 0n,
    to: large,
    cursor: "begin",
  });
  assert.equal(metrics.cursor, token);
  assert.equal(metrics.revision, large);
  assert.deepEqual(check(1, "TrainingService/GetTrainingMetricSeries"), {
    scope,
    metricKeys: ["loss"],
    axis: "step",
    from: "0",
    to: String(large),
    maxPoints: 4,
    cursor: "begin",
  });
  assert.equal(
    (await api.events(resource, { attemptUid, limit: 200, cursor: "old" }))
      .resync,
    true,
  );
  assert.deepEqual(check(2, "TrainingService/GetTrainingDiagnosticEvents"), {
    scope,
    limit: 200,
    cursor: "old",
  });
  assert.equal(
    (
      await api.export(resource, {
        attemptUid,
        expectedRevision: large,
        cursor: "saved",
      })
    ).jsonl,
    reportJson + "\n",
  );
  assert.deepEqual(check(3, "TrainingService/ExportTrainingDiagnostics"), {
    scope,
    cursor: "saved",
  });
  const model = client.models.diagnostics;
  assert.equal((await model.summary(resource)).trainingRunUid, "producer");
  assert.deepEqual(check(4, "TrainingService/GetTrainingDiagnosticsSummary"), {
    scope: { ...resource, resourceKind: "Model" },
  });
  assert.equal(
    (await model.export(resource, { attemptUid, expectedRevision: 2n })).resync,
    true,
  );
  assert.deepEqual(check(5, "TrainingService/ExportTrainingDiagnostics"), {
    scope: { ...scope, resourceKind: "Model" },
  });
  assert.equal((await api.summary(resource)).attemptUid, "");
});

test("diagnostics example requests events only for a recorded attempt", async (t) => {
  const { client, check } = await mock(t, [
    [200, resource],
    [200, live],
    [200, { ...identity, events: [{}] }],
    [200, resource],
    [200, { ...live, availability: "NotRecorded" }],
  ]);
  assert.equal((await inspectTraining(client, resource.name)).eventsOnPage, 1);
  assert.equal(
    check(2, "TrainingService/GetTrainingDiagnosticEvents").scope.attemptUid,
    attemptUid,
  );
  assert.equal(
    (await inspectTraining(client, resource.name)).eventsOnPage,
    undefined,
  );
});

const frame = {
  scope: "LICENSE_REPORT_SCOPE_NAMESPACE",
  namespace,
  snapshotId: "s-1",
  stale: true,
};
const installation = {
  scope: "LICENSE_REPORT_SCOPE_INSTALLATION",
  snapshotId: "s-2",
};

test("licensing retains report metadata and requires explicit installation scope", async (t) => {
  const { client, check } = await mock(t, [
    [200, { status: frame }],
    [200, { ...frame, nextPageToken: token }],
    [200, { status: installation }],
    [200, { ...installation, workloads: [other] }],
    [200, { uid: "activation", resourceVersion: "009", ready: true }],
    [409, { code: "aborted", message: "report changed" }],
  ]);
  const api = client.licensing;
  const status = await api.status({ scope: LicenseReportScope.NAMESPACE });
  assert.equal(status.scope, LicenseReportScope.NAMESPACE);
  assert.deepEqual(check(0, "LicensingService/GetLicenseStatus"), {
    scope: frame.scope,
    namespace,
  });
  const opts = {
    scope: LicenseReportScope.NAMESPACE,
    pageSize: 1,
    expectedSnapshotId: status.snapshotId,
  };
  const page = await api.workloads(opts);
  assert.equal(page.stale, true);
  assert.equal(page.nextPageToken, token);
  assert.deepEqual(check(1, "LicensingService/ListLicenseWorkloads"), {
    ...opts,
    scope: frame.scope,
    namespace,
  });
  const scope = LicenseReportScope.INSTALLATION;
  assert.equal((await api.status({ scope })).snapshotId, "s-2");
  assert.deepEqual(check(2, "LicensingService/GetLicenseStatus"), {
    scope: installation.scope,
  });
  assert.equal(
    (await api.workloads({ scope })).workloads[0].namespace,
    other.namespace,
  );
  assert.deepEqual(check(3, "LicensingService/ListLicenseWorkloads"), {
    scope: installation.scope,
  });
  assert.equal((await api.activation({ scope })).ready, true);
  assert.deepEqual(check(4, "LicensingService/GetLicenseActivation"), {});
  await assert.rejects(
    api.workloads({ ...opts, pageToken: page.nextPageToken }),
    { code: Code.Aborted },
  );
});

test("malformed input never reaches the transport", async (t) => {
  const { client } = await mock(t, []);
  const api = client.training.diagnostics;
  const table = client.tableSnapshots;
  const failures = [
    client.artifactStore.create({ bad: NaN }),
    client.models.get(" "),
    Array.fromAsync(client.graphs.list({ pageSize: 501 })),
    client.activities.list({ pageSize: 201 }),
    client.activities.get({ ...run, uid: "" }),
    client.activities.execution(run, { workflowRef: run }),
    client.activities.execution(snapshotRef),
    table.history({}),
    table.history({ orphanedOnly: true, parentName: "p" }),
    table.history({ parentName: "p", pageSize: 101 }),
    table.profile(other),
    table.conversionReport(resource, {}),
    table.conversionReport(resource, { manifestDigest, reportIndex: -1 }),
    table.preview(resource, entry, { rowOffset: 1n << 64n }),
    table.preview(resource, entry, { maxBytes: 1048577 }),
    table.preview(resource, entry, { rowLimit: 101 }),
    api.summary(other),
    api.summary(resource, { ifRevision: -1n }),
    api.events(resource, { attemptUid, limit: 201 }),
    api.export(resource, {}),
    ...[
      { metricKeys: [] },
      { metricKeys: ["é".repeat(65)] },
      { maxPoints: 3 },
      { maxPoints: 2001 },
      { from: 1n, to: 0n },
      { axis: "time" },
      { from: 42 },
    ].map((overrides) => api.metrics(resource, { ...query, ...overrides })),
    client.licensing.status({ scope: 0 }),
    client.licensing.workloads({
      scope: LicenseReportScope.NAMESPACE,
      pageSize: 501,
    }),
    client.licensing.activation({ scope: LicenseReportScope.NAMESPACE }),
    api.summary(resource, { ifRevision: 0n, ifStateToken: "state" }),
    api.summary(resource, { attemptUid, ifRevision: 0n }),
    api.summary(resource, { attemptUid, ifStateToken: "state" }),
    api.events(resource, { attemptUid: "bad/uid" }),
    table.history({ parentName: "p", pageToken: "x" }),
  ];
  await Promise.all(failures.map((p) => assert.rejects(p)));
});

test("mismatched identities, stalled cursors and mixed snapshots fail closed", async (t) => {
  const { client } = await mock(t, [
    [200, other],
    [200, { resources: [other] }],
    [200, { snapshotRef: run }],
    [200, { manifestDigest: "other", reportDigest: "r", totalReports: 1 }],
    [200, { manifestDigest, reportDigest: "r", totalReports: 1 }],
    [200, { ...entry, hasMore: true }],
    [200, { ...live, resourceUid: "replacement" }],
    [200, { ...identity, attemptUid: "later" }],
    [200, { ...identity, hasMore: true, cursor: token }],
    [200, { ...identity, revision: "9" }],
    [200, { status: installation }],
    [200, { ...frame, workloads: [other] }],
    [200, frame],
    [200, { nextPageToken: token }],
  ]);
  const table = client.tableSnapshots,
    api = client.training.diagnostics;
  await assert.rejects(client.models.get(resource.name), /identity/);
  await assert.rejects(Array.fromAsync(client.graphs.list()), /identity/);
  await assert.rejects(table.profile(resource), /identity/);
  await assert.rejects(
    table.conversionReport(resource, { manifestDigest }),
    /identity/,
  );
  await assert.rejects(
    table.conversionReport(resource, { manifestDigest, reportIndex: 1 }),
    /identity/,
  );
  await assert.rejects(table.preview(resource, entry), /offset/);
  await assert.rejects(api.summary(resource), /identity/);
  await assert.rejects(api.metrics(resource, query), /identity/);
  await assert.rejects(
    api.events(resource, { attemptUid, cursor: token }),
    /cursor/,
  );
  await assert.rejects(
    api.export(resource, { attemptUid, expectedRevision: 8n }),
    /revision/,
  );
  await assert.rejects(
    client.licensing.status({ scope: LicenseReportScope.NAMESPACE }),
    /scope/,
  );
  await assert.rejects(
    client.licensing.workloads({ scope: LicenseReportScope.NAMESPACE }),
    /namespace/,
  );
  await assert.rejects(
    client.licensing.workloads({
      scope: LicenseReportScope.NAMESPACE,
      expectedSnapshotId: "s-2",
    }),
    /snapshot/,
  );
  await assert.rejects(
    client.activities.list({ pageToken: token }),
    /page token/,
  );
});

test("a model read pins the report and producing run independently", async (t) => {
  const model = {
    ...resource,
    spec: {
      trainingRunRef: { uid: "producer" },
      artifact: { digest: manifestDigest },
      trainingResultDigest: "report",
    },
  };
  const published = {
    trainingRunUid: "producer",
    manifestDigest,
    reportDigest: "report",
    reportJson,
  };
  const { client } = await mock(t, [
    [200, published],
    [200, { ...published, trainingRunUid: "replacement" }],
    [200, { ...published, manifestDigest: "other" }],
    [200, { ...published, reportDigest: "other" }],
    [200, { ...live, trainingRunUid: "replacement" }],
  ]);
  assert.equal((await client.models.report(model)).reportJson, reportJson);
  for (let i = 0; i < 3; i++)
    await assert.rejects(client.models.report(model), /provenance/);
  await assert.rejects(client.models.diagnostics.summary(model), /identity/);
});
