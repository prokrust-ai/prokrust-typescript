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

[Shared workflows v1.2.0](https://github.com/prokrust-ai/github-workflows/tree/v1.2.0)
verify the protected App tag and create the GitHub Release. The local
[publication workflow](.github/workflows/publish.yml) checks the release
channel and prepares the package from that exact commit. Its read-only
build and consumer jobs have no registry credentials.

### First npm publication

Confirm ownership of the `@prokrust-ai` scope and public publishing access.
The first run stops at registry lookup after uploading the checked tarball
as a workflow artifact. Download the artifact for the verified release,
unzip it and compare its SHA-512 integrity with the package job. Use the
owner's local npm login with 2FA for this first upload.

```sh
file=prokrust-ai-sdk-0.1.0-rc.1.tgz
printf 'sha512-'
openssl dgst -sha512 -binary "$file" | openssl base64 -A
echo
npm publish "./$file" --ignore-scripts --access public --tag next
```

Use `next` for a release candidate. For a first stable release, use the
matching stable tarball and `--tag latest`. Verify the channels with
`npm view @prokrust-ai/sdk dist-tags`. On the first publication npm also
assigned `latest` to the candidate despite `--tag next`. If that happens,
have the package owner remove the unintended `latest` tag and verify
`next` before retrying. The workflow rejects a candidate on `latest`
and never changes existing tags during verification.

In the npm package settings, add a [trusted GitHub Actions publisher](https://docs.npmjs.com/trusted-publishers/)
for `prokrust-ai/prokrust-typescript`, workflow `publish.yml`, protected
environment `npm`. Subsequent runs publish the tested tarball using GitHub
OIDC and provenance on a GitHub-hosted runner. No npm token is needed.
An independent job waits up to 15 minutes for npm to list the version,
checks its integrity and channel, then tests JavaScript and strict TypeScript
imports. A checksum or channel conflict fails immediately. If publication
succeeded but visibility timed out, rerun only the failed verification job.

After a manual first upload, wait for npm to show the version on the
expected channel before rerunning **all jobs** for the original tag.
Matching bytes and channel skip upload. Stop on an unexpected checksum,
a newer release on the channel or an incorrect dist-tag. Review the registry
before any corrective action. Never overwrite a version or move a Git tag.
