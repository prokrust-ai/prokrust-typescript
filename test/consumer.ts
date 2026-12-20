import {
  Client,
  connectors,
  readSpec,
  type TrainingRunSpec,
  type PredictionRunSpec,
  type TableSpec,
  LicenseReportScope,
  WatchEventType,
  type WatchEvent,
  type LogTarget,
  type DeletionReview,
  type DeleteResourceResponse,
} from "@prokrust-ai/sdk";
import type { Resource } from "@prokrust-ai/sdk/v1alpha1";
declare const client: Client;
const type = connectors.synthetic;
const connection = await client.connections.create(type, "fixture", {
  seed: 42,
  partitions: 2,
  rowsPerPartition: 64,
});
const table: TableSpec = {
  source: {
    connectionRef: { ...type, name: connection.name },
    selector: { schemaVersion: "v1", config: { dataset: "events" } },
  },
  columns: [
    {
      name: "event_id",
      physicalType: "Utf8",
      semanticType: "Id",
      feature: false,
    },
  ],
  primaryKey: "event_id",
  featureTimePolicy: "Static",
};
const current = await client.tables.create("events", table);
const copy = readSpec("TableSpec", current);
await client.lifecycle.updateTable(current, copy);
declare const train: TrainingRunSpec;
declare const predict: PredictionRunSpec;
await client.training.create("train", train);
await client.predictions.create("scores", predict);
// @ts-expect-error A training run requires a training spec.
await client.training.create("train", predict);
// @ts-expect-error The model enum cannot be misspelled.
train.model.family = "HeteroCountTimeV02";
// @ts-expect-error A table does not provide the required graph fields.
await client.lifecycle.updateGraph(current, copy);
// @ts-expect-error Missing required nested columns.
await client.tables.create("events", { source: table.source });
// @ts-expect-error Synthetic requires partition settings.
await client.connections.create(type, "bad", { seed: 42 });
// @ts-expect-error Connector configuration bytes are not accepted.
await client.connections.create(type, "bad", new Uint8Array());
await client.connections.inspect(type, connection, {
  schemaVersion: "v1",
  // @ts-expect-error A GCS selector cannot be used with Synthetic.
  config: { kind: "object", path: "data" },
});
const page = await client.connections.browse(type, connection, {
  pageSize: 10,
});
const dataset: "events" | undefined = page.entries[0].selector?.config.dataset;
const token: Uint8Array = page.nextPageToken;
const result = await client.connections.inspect(type, connection, {
  schemaVersion: "v1",
  config: { dataset: "events" },
});
const bytes: Uint8Array = result.responseJson;
const run: Resource = await client.training.get("model");
const ready: Resource = await client.training.wait(run);
const watch: AsyncIterable<WatchEvent> = client.training.watch(run, {
  timeoutMs: 60_000,
});
for await (const event of watch) {
  if (event.type === WatchEventType.DELETED) break;
  const uid: string = event.resource.uid;
}
const targets: LogTarget[] = await client.training.logTargets(run);
for await (const output of client.training.logs(run, targets[0], {
  tailLines: 50,
})) {
  const line: string = output.line;
}
const scores = await client.predictions.get("scores");
for await (const entry of client.predictions.files(scores)) {
  const file: Uint8Array = await client.predictions.download(scores, entry);
}
const model = await client.models.get("model");
const { attemptUid, revision } = await client.models.diagnostics.summary(model);
const data: string = (
  await client.models.diagnostics.export(model, {
    attemptUid,
    expectedRevision: revision,
  })
).jsonl;
const root = (await client.activities.list()).roots[0].resourceRef;
if (root) await client.activities.get(root);
const history = await client.tableSnapshots.history({
  parentName: "input",
  pageSize: 25,
});
const rows: bigint | undefined = (
  await client.tableSnapshots.profile(history.resources[0])
).rowCount;
const scope = LicenseReportScope.INSTALLATION;
const { snapshotId } = await client.licensing.status({ scope });
await client.licensing.workloads({ scope, expectedSnapshotId: snapshotId });
// @ts-expect-error A detailed query needs an exact attempt.
await client.training.diagnostics.events(run, { limit: 5 });
// @ts-expect-error Snapshot history has exactly one selection.
await client.graphSnapshots.history({ parentName: "g", orphanedOnly: true });
const api = client.lifecycle;
const updated = await api.setResourceTitle("TrainingRun", run, "");
const canceled: Resource = await api.cancelTrainingRun(updated);
const review: DeletionReview = await api.reviewDeletion(
  "PredictionQuery",
  await client.getPredictionQuery("q"),
);
const receipt: DeleteResourceResponse = await api.deletePredictionQueryCascade(
  review,
  "cleanup-01",
);
// @ts-expect-error Reviewed child inventories cannot be edited.
review.queryCascade!.children.pop();
// @ts-expect-error Only an explicit title can change or clear the annotation.
await api.setResourceTitle("Model", run);
// @ts-expect-error Destructive actions require a version from a read.
await api.deleteModel({ namespace: "lab", name: "m", uid: "model-uid" });

// Connector constants infer the corresponding spec and selector.
const github = await client.connections.create(connectors.github, "retail", {
  repository: "prokrust-ai/datasets",
  commit: "e78434217f72860a6c3c2ba698de0693d5b42c9a",
  files: [
    {
      path: "uci-retail/v1/customers.parquet",
      bytes: 68691,
      sha256:
        "67b73d2605c5737b04d4c9a78683004bfecd404265f89ac00ad5f82392a45201",
    },
  ],
});
await client.connections.inspect(connectors.github, github, {
  schemaVersion: "v1",
  config: { path: "uci-retail/v1/customers.parquet" },
});
await client.connections.inspect(connectors.github, github, {
  schemaVersion: "v1",
  // @ts-expect-error SQL table selectors cannot select a GitHub file.
  config: { kind: "table", schema: "retail", table: "customers" },
});
