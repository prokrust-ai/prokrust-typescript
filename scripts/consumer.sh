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
cp "$root/test/consumer.ts" smoke.ts
"$root/node_modules/.bin/tsc" --noEmit --module nodenext --target es2022 --strict smoke.ts
