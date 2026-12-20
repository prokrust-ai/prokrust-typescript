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
assert.equal(typeof c.predictions.wait, "function");
assert.equal(typeof c.connections.inspect, "function");
assert.equal(typeof c.previewSnapshotPreparation, "function");
JS
cat > smoke.ts <<'TS'
import { Client } from "@prokrust-ai/sdk";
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
TS
"$root/node_modules/.bin/tsc" --noEmit --module nodenext --target es2022 --strict smoke.ts
