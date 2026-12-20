#!/usr/bin/env bash
set -euo pipefail
root=$PWD
consumer=$(mktemp -d)
cd "$consumer"
echo '{"private":true,"type":"module"}' > package.json
npm install --ignore-scripts --no-audit --no-fund "${1:?tarball or exact registry spec}"
node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { Client } from '@prokrust-ai/sdk';
import { CatalogService } from '@prokrust-ai/sdk/v1alpha1';
const c = new Client({origin:"https://example.org",namespace:"lab",ksaToken:()=>"mock"});
assert.equal(CatalogService.typeName, "prokrust.api.v1alpha1.CatalogService");
assert.equal(typeof c.models.diagnostics.export, "function");
assert.equal(typeof c.activities.execution, "function");
assert.equal(typeof c.tableSnapshots.history, "function");
assert.equal(typeof c.licensing.workloads, "function");
assert.equal(typeof c.lifecycle.updatePredictionQuery, "function");
assert.equal(typeof c.lifecycle.deleteSourceConnection, "function");
assert.equal(typeof c.lifecycle.deleteTrainingStudyWithChildren, "function");
assert.equal(typeof c.predictions.wait, "function");
assert.equal(typeof c.trainingStudies.watch, "function");
assert.equal(typeof c.graphSnapshots.logs, "function");
assert.equal(typeof c.tableSnapshots.download, "function");
assert.equal(typeof c.connections.inspect, "function");
assert.equal(typeof c.previewSnapshotPreparation, "function");
JS
cat > smoke.ts <<'TS'
import { Client, LicenseReportScope, WatchEventType, type WatchEvent, type LogTarget, type DeletionReview, type DeleteResourceResponse } from "@prokrust-ai/sdk";
import type { Resource } from "@prokrust-ai/sdk/v1alpha1";
declare const client: Client;
const providers = await client.listConnectorProviders();
const type = providers.providers[0].connections[0].type!;
const connection = await client.connections.create(type, "fixture", {seed: 42});
const page = await client.connections.browse(type, connection, {pageSize: 10});
const token: Uint8Array = page.nextPageToken;
const result = await client.connections.inspect(type, connection, {
  schemaVersion: "v1", config: {dataset: "events"},
});
const bytes: Uint8Array = result.responseJson;
const run: Resource = await client.training.get("model");
const ready: Resource = await client.training.wait(run);
const watch: AsyncIterable<WatchEvent> = client.training.watch(run, { timeoutMs: 60_000 });
for await (const event of watch) {
  if (event.type === WatchEventType.DELETED) break;
  const uid: string = event.resource.uid;
}
const targets: LogTarget[] = await client.training.logTargets(run);
for await (const output of client.training.logs(run, targets[0], { tailLines: 50 })) {
  const line: string = output.line;
}
const scores = await client.predictions.get("scores");
for await (const entry of client.predictions.files(scores)) {
  const file: Uint8Array = await client.predictions.download(scores, entry);
}
const model = await client.models.get("model");
const { attemptUid, revision } = await client.models.diagnostics.summary(model);
const data: string = (await client.models.diagnostics.export(model, { attemptUid, expectedRevision: revision })).jsonl;
const root = (await client.activities.list()).roots[0].resourceRef;
if (root) await client.activities.get(root);
const history = await client.tableSnapshots.history({ parentName: "input", pageSize: 25 });
const rows: bigint | undefined = (await client.tableSnapshots.profile(history.resources[0])).rowCount;
const scope = LicenseReportScope.INSTALLATION;
const { snapshotId } = await client.licensing.status({ scope });
await client.licensing.workloads({ scope, expectedSnapshotId: snapshotId });
// @ts-expect-error A detailed query needs an exact attempt.
await client.training.diagnostics.events(run, { limit: 5 });
// @ts-expect-error Snapshot history has exactly one selection.
await client.graphSnapshots.history({parentName: "g", orphanedOnly: true});
const api = client.lifecycle;
const updated = await api.setResourceTitle("TrainingRun", run, "");
const canceled: Resource = await api.cancelTrainingRun(updated);
const review: DeletionReview = await api.reviewDeletion("PredictionQuery", await client.getPredictionQuery("q"));
const receipt: DeleteResourceResponse = await api.deletePredictionQueryCascade(review, "cleanup-01");
// @ts-expect-error Reviewed child inventories cannot be edited.
review.queryCascade!.children.pop();
// @ts-expect-error Only an explicit title can change or clear the annotation.
await api.setResourceTitle("Model", run);
// @ts-expect-error Destructive actions require a version from a read.
await api.deleteModel({ namespace: "lab", name: "m", uid: "model-uid" });
TS
"$root/node_modules/.bin/tsc" --noEmit --module nodenext --target es2022 --strict smoke.ts
