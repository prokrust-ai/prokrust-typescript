# Prokrust for Node.js

Use TypeScript or JavaScript to inspect a workspace, submit training and batch prediction runs and preview published rows. The SDK targets Node.js 22 or newer and uses ECMAScript modules. To install from a checkout, run `npm ci` and `npm pack`, then install the resulting tarball in your application.

Install the stable SDK from npm.

```sh
npm install @prokrust-ai/sdk@0.4.0
```

Use `npm install @prokrust-ai/sdk` to follow the latest stable release.
The `next` channel tracks release candidates and can be older than stable.

**Breaking change in 0.3.0.** Create, update and preview methods now require typed resource specs. Use the `connectors` constants with matching configuration objects and `readSpec` to edit a returned spec. These checks apply to JavaScript callers at runtime. See [0.2.0](https://github.com/prokrust-ai/prokrust-typescript/tree/v0.2.0) for the previous API.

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

## Create a connection and prepare inputs

The SDK pins [control-proto v0.6.0](https://github.com/prokrust-ai/control-proto/releases/tag/v0.6.0).

Reuse the client above with a KSA allowed to list providers and create
connections. Choose an enabled provider and one of its registered types.
This example reads the public UCI Online Retail customers file. Enable GitHub v1.1.1 and use a new name in your workspace.

```js
import { connectors } from "@prokrust-ai/sdk";

const { providers } = await client.listConnectorProviders();
const provider = providers.find(p => p.enabled && p.id === "prokrust.ai/github");
const form = provider?.connections.find(c => c.type?.kind === "GitHubConnection");
const type = connectors.github;
if (!provider || form?.type?.apiVersion !== type.apiVersion) throw new Error("GitHub is unavailable");
const connection = await client.connections.create(type, "uci-retail-github", {
  repository: "prokrust-ai/datasets",
  commit: "e78434217f72860a6c3c2ba698de0693d5b42c9a",
  files: [{
    path: "uci-retail/v1/customers.parquet",
    bytes: 68691,
    sha256: "67b73d2605c5737b04d4c9a78683004bfecd404265f89ac00ad5f82392a45201",
  }],
});
console.log(connection.name, connection.uid);
```

The `connectors` constants select the configuration and selector types for
`github`, `adls`, `databricks`, `postgres`, `redshift`, `snowflake`, `synthetic`,
`s3`, `gcs`, `bigquery`, `iceberg` and `paimon`. For example,
`connectors.github` selects `GitHubConnectionSpec` and `GitHubSelector`.
Use a Secret reference for private repositories. Keep credentials out of the spec. Additional providers require matching generated models.

All create, update and preview methods infer the resource spec type. For
separate variables, use `satisfies TableSpec` or an explicit type annotation.
JavaScript callers get the same local schema checks before authentication.
Server admission still handles cross-resource references and policy.

Use `connections.get(type, name)` or iterate `connections.list(type, { pageSize: 12 })`.
After the runtime and storage grants are ready, check capabilities before discovery.
Each request pins the returned connection UID. Discovery returns the connector
ProtoJSON as `responseJson` bytes. To continue a browse, pass the returned
`nextPageToken` bytes as `pageToken` with the same parent and page size. Each returned `entry.selector` can be
passed directly to `inspect` or used as the parent for child browsing when supported.

```js
if (provider.capabilities.includes("probe")) {
  const probe = await client.connections.probe(type, connection);
  const { usable } = JSON.parse(new TextDecoder().decode(probe.responseJson));
  if (!usable) throw new Error("Connection is unavailable");
}
if (provider.capabilities.includes("browse")) {
  const page = await client.connections.browse(type, connection, { pageSize: 10 });
  console.log(page.entries.map(entry => entry.displayName));
}
const selector = provider.selectors.find(s => s.defaultForNew);
if (provider.capabilities.includes("inspect") && selector?.schemaVersion === "v1") {
  await client.connections.inspect(type, connection, {
    schemaVersion: selector.schemaVersion, config: { path: "uci-retail/v1/customers.parquet" },
  });
}
```

For a separate test workflow, run [the Synthetic example](examples/prepare.mjs)
**instead of** the creation snippet in a fresh workspace. Run `npm ci`,
`npm run build` and `node examples/prepare.mjs` from this checkout. Set
the three environment variables above. The KSA needs provider discovery,
create and read access for the [example resources](examples/prepare.mjs)
and permission to preview preparation. The operator may need to grant
storage access to the new connection.

The example creates a connection, two tables, a graph and a prediction query.
It previews and then starts snapshot preparation, which consumes cluster
resources. The 30-minute timeout stops local polling. Resources remain in
the workspace. Check recorded identities before retrying a failed creation.

## Train and preview

Use a ready query and snapshot preparation. Pick unused run names. TypeScript checks the model family, resource references and nested options.

```ts
import type { TrainingRunSpec, PredictionRunSpec } from "@prokrust-ai/sdk";

const graphSnapshotSource = { kind: "SnapshotPreparation", name: "event-data" } as const;
const resources = {
  requests: { cpu: "250m", memory: "512Mi", "ephemeral-storage": "512Mi" },
  limits: { cpu: "500m", memory: "2Gi", "ephemeral-storage": "2Gi" },
};
const training = {
  queryRef: { name: "predict-reading" },
  graphSnapshotSource, resources, seed: "42", cpuWorkers: 1, evaluationMode: "Full",
  split: { type: "HashRatio", train: 0.7, validation: 0.15, test: 0.15 },
  model: {
    family: "HeteroCountTimeV2", hiddenDimension: 4, layers: 1, fanout: [2],
    temporalStrategy: "Last", validationMetric: "Mae", dropout: 0,
    learningRate: 0.01, batchSize: 16, maxEpochs: 2, earlyStoppingPatience: 1,
  },
} satisfies TrainingRunSpec;
const run = await client.training.create("event-model", training);
const ready = await client.training.wait(run, { timeoutMs: 1800000 });
const report = await client.training.report(ready);
console.log(report.evaluationMode, report.reportDigest);

const prediction = {
  modelSource: { kind: "TrainingRun", name: ready.name },
  graphSnapshotSource, resources, population: "AllEligible",
  output: { format: "Parquet", partitionCount: 1 },
} satisfies PredictionRunSpec;
const scores = await client.predictions.create("event-scores", prediction);
const finished = await client.predictions.wait(scores);
for await (const entry of client.predictions.files(finished)) {
  const preview = await client.predictions.preview(finished, entry, { rowLimit: 5 });
  console.log(preview.totalRows.toString(), preview.columns.map((c) => c.name));
  break;
}
```

Use `getNamespaceSetup()`, `listConnectorProviders()`, `getPredictionQuery(name)` and `getSnapshotPreparation(name)` for discovery. Tables, training and predictions expose `get(name)` and asynchronous `list()`. Protobuf 64-bit values use `bigint`. Preserve `reportJson` when numeric precision matters.

Pass an AbortSignal as `signal` to stop a request or wait. Waits check the run UID and observed generation. A wait timeout stops polling and leaves the job running. On ambiguous submission errors, inspect the run by name before deciding whether to retry. Errors preserve the Connect code. A `RunError` includes the last resource.

## Watch resources, read logs and download files

| Client property | Watch | Log targets and logs | Files and download |
| --- | --- | --- | --- |
| `predictions`, `tableSnapshots` | Yes | Yes | Yes |
| `training`, `snapshotBuilds`, `graphSnapshots` | Yes | Yes | |
| `trainingStudies`, `inferenceEndpoints` | Yes | | |

Pass a resource from a prior read, or start a watch by name and use its
first snapshot as the identity for later operations. Each watch pins the UID
and rejects a replacement with the same name.

```js
import { WatchEventType } from "@prokrust-ai/sdk";

const run = await client.training.get("event-model");
for await (const { type, resource } of client.training.watch(run)) {
  console.log(WatchEventType[type], resource.status?.phase);
  if (type === WatchEventType.DELETED || resource.status?.phase === "Running") break;
}
```

Watches and logs are lazy async iterators. Break the loop to close a stream
or pass an AbortSignal to interrupt a pending read. Each iterator opens one request. To watch again
after clean closure, pass the last event's `resource` to `watch()` with the
same overall deadline signal. This pins the UID, rereads the KSA token and
starts with a fresh snapshot. Stop on deletion. Server errors, including
deadline errors, propagate.

Select a pod and container from the workload's log targets. Set `tailLines`
to 1–10000 for recent lines or 0 for the full log. Set `follow: true` to
wait for more lines. Logs never reconnect automatically.

```js
const [target] = await client.training.logTargets(run);
if (target) {
  for await (const { line } of client.training.logs(run, target, { tailLines: 50 })) {
    console.log(line);
  }
}
```

Use an entry from the same resource's `files()` listing. `download()` returns
a `Uint8Array` after verifying manifest and file metadata, offsets, length,
SHA-256 and successful stream completion. The limit is 16 MiB per file
with chunks up to 64 KiB. Choose a local output path yourself.

```js
import { writeFile } from "node:fs/promises";

const result = await client.predictions.get("event-scores");
for await (const entry of client.predictions.files(result)) {
  if (entry.file.index !== 0) continue;
  const bytes = await client.predictions.download(result, entry);
  await writeFile("scores.bin", bytes, { flag: "wx", mode: 0o600 });
  break;
}
```

The default timeout is 16 minutes for watches and logs and five minutes for
downloads. Override it with `timeoutMs` on the client or call. The server may
end streams earlier. The [prediction example](examples/observe.mjs) accepts
`watch RUN`, `logs RUN` or `download RUN INDEX PATH`. After building this checkout,
run `node examples/observe.mjs logs event-scores` with the environment above.

## Workspace resources and snapshots

Version `0.4.0` exposes all 121 operations implemented by Web API v0.41.0
against control-proto v0.6.0.
The 18 retired RPCs that return `Unimplemented` have no client helpers.

| Client group | Operations |
| --- | --- |
| `artifactStore`, `ballistaCluster`, `prokrustPolicy` | `get()` and `create(spec)` use the resource name `default` for each singleton |
| `tableSnapshots`, `graphSnapshots`, `snapshotBuilds`, `trainingStudies`, `inferenceEndpoints` | `get(name)`, `create(name, spec)`, `list({ pageSize })` and `watch` |
| `models` | `get(name)`, `list()`, `report(model)` and `diagnostics` |
| `graphs` | `list()` alongside `get` and `create` |

Resource lists are async iterables. This includes `client.listPredictionQueries()`
and `client.listSnapshotPreparations()`. Use the resource returned by a read
to pin its namespace, name and UID for subsequent operations. The model
report's `trainingRunUid` identifies the producing run.

For table or graph history, pass exactly one of `parentName` or
`orphanedOnly: true`. Omit `pageSize` for counts only. Use 1–100 to fetch
resources, then pass `nextPageToken` as `pageToken` with the same selection.

```js
const page = await client.tableSnapshots.history({
  parentName: "events",
  pageSize: 10,
});
const snapshot = page.resources.find((s) => s.status?.phase === "Succeeded");
if (snapshot) {
  const profile = await client.tableSnapshots.profile(snapshot);
  console.log(profile.rowCount, profile.unavailableReason);
  for await (const file of client.tableSnapshots.files(snapshot)) {
    const preview = await client.tableSnapshots.preview(snapshot, file, {
      rowLimit: 5,
    });
    console.log(preview.totalRows);
    break;
  }
}
```

Read a published conversion report with
`client.tableSnapshots.conversionReport(snapshot, { manifestDigest, reportIndex: 0 })`.
Take the digest from the file listing. Pass `manifestDigest: ""` explicitly
for failed build reports. Keep the original `reportJson` text for exact
numbers and check `truncated` before interpreting display arrays.

## Activity and training diagnostics

`client.activities.list({ kinds, states, pageSize, pageToken })` returns a
page of roots and an inventory revision. Pass a root's `resourceRef` to
`client.activities.get(ref)` to inspect nodes, edges and `incomplete`.
Planned or inaccessible nodes can lack a reference. For a TrainingRun,
PredictionRun or SnapshotBuild use `client.activities.execution(ref)` and
pin its `workflowRef` on later pages. Check `unavailableReason` before
using workflow details. All three methods return one page at a time.

Run `node examples/diagnostics.mjs TRAINING_RUN` for a read-only summary.
Both `client.training.diagnostics` and `client.models.diagnostics` support
the same calls, scoped to the corresponding resource kind.

```js
const model = await client.models.get("forecast");
const diagnostics = client.models.diagnostics;
const summary = await diagnostics.summary(model);
const { attemptUid, revision, stateToken } = summary;
if (attemptUid && ["Live", "Sealed", "Partial"].includes(summary.availability)) {
  const events = await diagnostics.events(model, { attemptUid, limit: 25 });
  console.log(events.events.length, events.resync);
  const refresh = await diagnostics.summary(model, {
    attemptUid,
    ifRevision: revision,
    ifStateToken: stateToken,
  });
  console.log(refresh.notModified ? summary.phase : refresh.phase);
}
```

Use `diagnostics.metrics(model, { attemptUid, metricKeys, axis, from: 0n })`
with 1–8 recorded series keys and an advertised axis (`epoch`, `step` or
`elapsed`). Use `bigint` for bounds and revisions. For JSON Lines call
`diagnostics.export(model, { attemptUid })` and pin its revision with
`expectedRevision` on subsequent calls. Keep the raw `jsonl` text.
While `hasMore` is true, pass the returned `cursor` with the same caller,
attempt and query. On `resync`, discard partial results and restart from
a fresh summary. Treat gaps, downsampling and unavailable telemetry as
distinct from zero values.

## License reporting

Choose the report scope explicitly. Pin workload pages to the
same collection as the status read. An aborted request means the report
changed during pagination. Refresh status and restart the listing.

```js
import { LicenseReportScope } from "@prokrust-ai/sdk";
const scope = LicenseReportScope.NAMESPACE;
const status = await client.licensing.status({ scope });
let pageToken = "";
let count = 0;
do {
  const page = await client.licensing.workloads({
    scope,
    expectedSnapshotId: status.snapshotId,
    pageToken,
  });
  count += page.workloads.length;
  pageToken = page.nextPageToken;
} while (pageToken);
console.log({ count, stale: status.stale, collected: status.collectionSuccess });
```

Installation reports require separate permission and explicit
`{ scope: LicenseReportScope.INSTALLATION }` on both calls. The administrator-only
`client.licensing.activation({ scope: LicenseReportScope.INSTALLATION })` reads readiness and any pending DNS
challenge. Keep the challenge private. None of these calls renews a license.

## Resource lifecycle

Call `client.lifecycle` methods with a current read or watch event
from the same workspace. For resources without
a get helper, supply `{ namespace, name, uid, resourceVersion }` from current
Kubernetes metadata. Keep the version as an opaque string.

| Operation | Methods |
| --- | --- |
| Replace the full spec | `updateTable`, `updateGraph`, `updatePredictionQuery`, `updateBallistaCluster`, `updateProkrustPolicy`, `updateInferenceEndpoint` |
| Change a title | `setResourceTitle(kind, resource, title)` |
| Request cancellation | `cancelSnapshotBuild`, `cancelSnapshotPreparation`, `cancelTableSnapshot`, `cancelGraphSnapshot`, `cancelTrainingRun`, `cancelTrainingStudy`, `cancelPredictionRun` |
| Request another attempt | `retrySnapshot`, `retrySnapshotPreparation` |
| Inspect deletion | `reviewDeletion(kind, resource)` |
| Delete catalog resources | `deleteTable`, `deleteGraph`, `deletePredictionQuery`, `deleteTableSnapshot`, `deleteGraphSnapshot`, `deleteSnapshotPreparation`, `deleteSnapshotBuild`, `deleteArtifactStore`, `deleteBallistaCluster`, `deleteProkrustPolicy` |
| Delete training or prediction resources | `deleteTrainingRun`, `deleteTrainingStudy`, `deleteModel`, `deletePredictionRun`, `deleteInferenceEndpoint` |
| Delete a registered connection | `deleteSourceConnection(type, resource)` using the provider's advertised type |
| Also delete reviewed children | `deletePredictionQueryCascade(review, requestId)`, `deleteTrainingStudyWithChildren(review, requestId)` |

### Updates and cancellation

Updates replace the complete spec. `readSpec` validates and returns a detached
copy. Unknown fields fail validation to prevent silent data loss.

```ts
import { readSpec } from "@prokrust-ai/sdk";

const current = await client.tables.get("events");
const spec = readSpec("TableSpec", current);
const reading = spec.columns.find(column => column.name === "reading");
if (!reading) throw new Error("Missing reading column");
reading.feature = true;
await client.lifecycle.updateTable(current, spec);
```

Titles take a single line of up to 120 characters.
An explicit empty string clears a title. The SDK never automatically retries a
write. On a conflict, reread the object and reconcile changes before submitting
again. If the UID changed, the original object was replaced.

```js
const api = client.lifecycle;
const table = await client.tables.get("events");
const renamed = await api.setResourceTitle("Table", table, "Event history");
// Use the returned version for the next change.
await api.setResourceTitle("Table", renamed, "");
```

Use `await api.cancelTrainingRun(run)` to request cancellation. Follow the
run until its controller reports a terminal state. Stopping a watch only
closes the local request. For a build, `cancelSnapshotBuild(build)` returns
both the resource and a `CancellationDisposition` of `REQUESTED`,
`ALREADY_TERMINAL` or `TOO_LATE`.

### Snapshot retries

`retrySnapshot("TableSnapshot", snapshot, { requestId })` returns a
SnapshotBuild for the pinned UID and request ID. GraphSnapshot works too.
Use 8–64 lowercase ASCII letters, digits or hyphens. Optional `resources`
and `placementTemplateRef: { name }` apply to that attempt.

For a failed preparation, copy the exact failed build references for the
selected steps. Check cleanup has finished. Supply the observed command sequence
plus one as a `bigint`. Preserve the original request or command ID, sequence,
references and settings for replay after an uncertain response. Start a
different intent with a new ID.

```js
// Use a unique persisted commandId for this intent.
await api.retrySnapshotPreparation(preparation, {
  commandId,
  sequence: BigInt(preparation.status.observedCommandSequence ?? 0) + 1n,
  failedBuildRefs: [preparation.status.tables.events.lastBuildRef],
  resourceOverrides: { events: { requests: { cpu: "2" } } },
});
```

### Review before deletion

Run `node examples/review.mjs predict-reading` after building. The
[example](examples/review.mjs) reads the query and its deletion review without
changing anything.

```js
const query = await client.getPredictionQuery("predict-reading");
const review = await client.lifecycle.reviewDeletion("PredictionQuery", query);
console.log(review.allowed, review.permissionsKnown, review.reason);
console.table(review.queryCascade?.children ?? []);
console.table(review.queryCascade?.blockers ?? []);
```

Check management, permissions, dependants, finalizers and retention before
choosing an action. Ordinary `deletePredictionQuery(review.resource)` requires
an empty query. Ordinary `deleteTrainingStudy(review.resource)` preserves
its runs. Web API v0.41.0 [blocks BallistaCluster and InferenceEndpoint
deletion](https://github.com/prokrust-ai/web-api/blob/v0.41.0/crates/web-api/src/deletion.rs#L632-L637)
until it can drain those workloads.

A [query cascade](https://github.com/prokrust-ai/web-api/blob/v0.41.0/README.md#delete-a-prediction-query)
can cancel active work and remove all reviewed runs, studies and models.
Its approval is independent of ordinary deletion. Study child removal
requires permission for both the study and its exact TrainingRun inventory.
Use the same client's immutable review only after inspecting every affected
object and explicitly choosing child deletion. Keep the same 8–64 character
request ID for the same intent. Changed inventory requires a new review.
A successful response with `deletionRequested` acknowledges the request.
Finalizers can delay removal.

## Development

Resource models come from the public `prokrust-crds` 0.43.0 chart and its
locked provider releases, plus GitHub 1.1.1 and the five standalone database, warehouse and lake providers at 1.0.0. [scripts/extract_models.py](scripts/extract_models.py)
verifies the chart and descriptor checksums and refreshes `scripts/models.json`
with Helm and PyYAML 6. Run `python3 -B scripts/generate_models.py` for
offline regeneration.

Use Node 24 LTS, Python 3.10+, npm, curl, jq, tar and OpenSSL. Run `npm ci`, then `scripts/check.sh` for code generation checks, TypeScript compilation, local HTTPS tests and a package dry run. Run `npm run generate` after updating [the schema pin](sdk.lock.json). The `@prokrust-ai/sdk/v1alpha1` export provides descriptors for all five control services. Eighteen legacy RPCs return unimplemented. Use the provider catalog for connections and source inspection, and the separate profile API for live table samples.

## Release channels

Open a pull request from this repository’s `main` to `pre-release` for a
candidate or to `release` for a stable version. Choose **Create a merge commit**.
The shared workflow checks the merge and tags its second parent, the reviewed
main commit. After the initial `v0.1.0-rc.1`, promotions follow the [shared version rules](https://github.com/prokrust-ai/github-workflows).

[Shared workflows v1.2.0](https://github.com/prokrust-ai/github-workflows/tree/v1.2.0)
verify the protected App tag and create the GitHub Release. The local
[publication workflow](.github/workflows/publish.yml) checks the release
channel and prepares the package from that exact commit. Its read-only
build and consumer jobs have no registry credentials.

### npm publication and verification

Candidates publish with `--tag next`. Stable releases use `--tag latest`.
On the first publication npm also assigned `latest` to `0.1.0-rc.1` and
[rejected removal of that tag](https://github.com/npm/cli/issues/8490).
Until a stable version appears in the registry or its publication history,
the workflow accepts that one candidate on `latest` only if its SHA-512
matches the [original package job](https://github.com/prokrust-ai/prokrust-typescript/actions/runs/50579125913).
Later candidates advance only `next`. The first stable publication replaces
the initial `latest` and ends this exception. No other candidate is allowed
on `latest`.

In the npm package settings, add a [trusted GitHub Actions publisher](https://docs.npmjs.com/trusted-publishers/)
for `prokrust-ai/prokrust-typescript`, workflow `publish.yml`, protected
environment `npm`. Subsequent runs publish the tested tarball using GitHub
OIDC and provenance on a GitHub-hosted runner. No npm token is needed.
If npm returns 404 for the package before upload, stop for an owner to
review the package and scope. Never republish an existing version.
An independent job waits up to 15 minutes for both registry metadata and
the tarball, checks the channel and SHA-512 of the downloaded bytes, then
tests JavaScript and strict TypeScript imports in a clean installation.
Checksum and channel conflicts fail immediately.

To verify a published version independently, run
[Verify npm release](.github/workflows/verify-npm.yml) from `main`.
Supply the GitHub release tag and the `sha512-...` value printed by the
original package job. The version must still be current on its channel.
Use this read-only check after a manual upload or a visibility timeout.
It never publishes or moves tags.
