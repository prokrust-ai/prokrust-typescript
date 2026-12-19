# Prokrust for Node.js

Use TypeScript or JavaScript to inspect a workspace, submit training and batch prediction runs and preview published rows. The SDK targets Node.js 22 or newer and uses ECMAScript modules. To install from a checkout, run `npm ci` and `npm pack`, then install the resulting tarball in your application.

## Read tables

Configure `PROKRUST_URL` with the installation HTTPS origin, `PROKRUST_NAMESPACE` with the workspace name and `PROKRUST_TOKEN_FILE` with the projected Kubernetes ServiceAccount (KSA) token file path. Grant the account permission to read tables in that workspace.

```js
import { Client } from "@prokrust-ai/sdk";

const client = new Client({
  origin: process.env.PROKRUST_URL,
  namespace: process.env.PROKRUST_NAMESPACE,
  ksaTokenFile: process.env.PROKRUST_TOKEN_FILE,
});

for await (const table of client.tables.list({ pageSize: 25 })) {
  console.log(table.name, table.uid);
}
```

The client reads the current KSA token on every request. Alternatively pass a `ksaToken` function that returns a raw KSA token or a promise for one. Keep this client on the server. It has no browser login, SSO or session cookie support.

## Train and preview

Prepare the TrainingRun and PredictionRun spec objects as JSON. Use an existing query and snapshot preparation. The prediction spec must refer to the training run created here. Pick unused run names.

```js
import { readFile } from "node:fs/promises";

const spec = async (file) => JSON.parse(await readFile(file, "utf8"));
const run = await client.training.create("event-model", await spec("training.json"));
const ready = await client.training.wait(run, { timeoutMs: 1800000 });
const report = await client.training.report(ready);
console.log(report.evaluationMode, report.reportDigest);

const scores = await client.predictions.create("event-scores", await spec("prediction.json"));
const finished = await client.predictions.wait(scores);
for await (const entry of client.predictions.files(finished)) {
  const preview = await client.predictions.preview(finished, entry, { rowLimit: 5 });
  console.log(preview.totalRows.toString(), preview.columns.map((c) => c.name));
  break;
}
```

Use `getNamespaceSetup()`, `listConnectorProviders()`, `getPredictionQuery(name)` and `getSnapshotPreparation(name)` for discovery. Tables, training and predictions expose `get(name)` and asynchronous `list()`. Protobuf 64-bit values use `bigint`. Preserve `reportJson` when numeric precision matters.

Pass an AbortSignal as `signal` to stop a request or wait. Waits check the run UID and observed generation. A wait timeout stops polling and leaves the job running. On ambiguous submission errors, inspect the run by name before deciding whether to retry. Errors preserve the Connect code. A `RunError` includes the last resource.

## Development

Use Node 24 LTS, npm, curl, jq, tar and OpenSSL. Run `npm ci`, then `scripts/check.sh` for code generation checks, TypeScript compilation, local HTTPS tests and a package dry run. Run `npm run generate` after updating [the schema pin](sdk.lock.json). The `@prokrust-ai/sdk/v1alpha1` export provides descriptors for all five control services. Eighteen legacy RPCs return unimplemented. Use the provider catalog for connections and source inspection, and the separate profile API for live table samples.

## Release channels

Open a pull request from this repository’s `main` to `pre-release` for a
candidate or to `release` for a stable version. Choose **Create a merge commit**.
The shared workflow checks the merge and tags its second parent, the reviewed
main commit. The first version is `v0.1.0-rc.1` or `v0.1.0`. Subsequent
promotions follow the [shared version rules](https://github.com/prokrust-ai/github-workflows).

The initial workflow pin tracks [control SDK support](https://github.com/prokrust-ai/github-workflows/pull/12).
Before the first promotion, switch to the reviewed release of those workflows
and complete release App and identity federation enrollment.
The tag workflow creates a GitHub Release. Registry publication is separate.
