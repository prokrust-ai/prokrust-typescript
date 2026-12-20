import assert from "node:assert/strict";
import { test } from "node:test";
import { connectors, readSpec } from "@prokrust-ai/sdk";
import specs from "./specs.json" with { type: "json" };
import configs from "./connectors.json" with { type: "json" };
import { mock } from "./https.mjs";

test("spec readback is validated, detached and lossless", () => {
  for (const [name, spec] of Object.entries(specs)) {
    const copy = readSpec(name, { spec });
    assert.deepEqual(copy, spec);
    assert.notEqual(copy, spec);
  }
  const digest = "sha256:" + "a".repeat(64);
  const model = readSpec("ModelSpec", {
    spec: {
      artifact: {
        digest,
        mediaType: "application/octet-stream",
        sizeBytes: 1,
        uri: "s3://example/weights",
      },
      formatVersion: "v1",
      task: "Regression",
      trainingRunRef: { name: "model", uid: "source" },
      trainingInputDigest: digest,
      trainingResultDigest: digest,
      queryDigest: digest,
      graphSnapshotDigest: digest,
    },
  });
  assert.equal(model.trainingRunRef.uid, "source");
  const table = readSpec("TableSpec", { spec: specs.TableSpec });
  table.columns[0].feature = true;
  assert.equal(specs.TableSpec.columns[0].feature, false);
  assert.throws(
    () => readSpec("TableSpec", { spec: { ...table, unknown: 1 } }),
    /TableSpec/,
  );
  assert.throws(() => readSpec("GraphSpec", { spec: table }), /GraphSpec/);
});

test("schemas reject invalid fields, provider combinations and selector versions before authentication", async (t) => {
  let calls = 0;
  const { client } = await mock(t, [], {
    ksaToken: () => {
      calls++;
      return "unused";
    },
  });
  const train = structuredClone(specs.TrainingRunSpec);
  train.model.family = "unexpected-sensitive-value";
  await assert.rejects(
    client.training.create("train", train),
    (e) =>
      e.message.includes("/model/family") &&
      !e.message.includes("sensitive-value"),
  );
  await assert.rejects(
    client.training.create("train", { ...specs.TrainingRunSpec, seed: 42 }),
    /TrainingRunSpec/,
  );
  await assert.rejects(
    client.connections.create(
      connectors.synthetic,
      "x",
      configs.S3ConnectionSpec,
    ),
    /SyntheticConnectionSpec/,
  );
  await assert.rejects(
    client.connections.create(connectors.bigquery, "x", {
      ...configs.BigQueryConnectionSpec,
      credentialsSecretRef: { name: "ref" },
    }),
    /BigQueryConnectionSpec/,
  );
  await assert.rejects(
    client.connections.create(
      { ...connectors.s3, apiVersion: "unknown" },
      "x",
      configs.S3ConnectionSpec,
    ),
    /API version/,
  );
  for (const [type, patch] of [
    [connectors.github, { host: "git.example.org" }],
    [connectors.adls, { authMode: "federation" }],
    [connectors.databricks, { authMode: "oauthM2M" }],
    [connectors.postgres, { authMode: "other" }],
    [connectors.redshift, { authMode: "iam" }],
    [connectors.snowflake, { authMode: "token" }],
  ]) {
    await assert.rejects(
      client.connections.create(type, "bad", {
        ...configs[type.kind + "Spec"],
        ...patch,
      }),
      new RegExp(type.kind + "Spec"),
    );
  }
  for (const [type, config] of [
    [connectors.postgres, { kind: "table", schema: "retail" }],
    [
      connectors.snowflake,
      { kind: "schema", schema: "RETAIL", table: "ORDERS" },
    ],
    [connectors.github, { path: "../secret.csv" }],
    [connectors.databricks, configs.GitHubSelector],
  ]) {
    await assert.rejects(
      client.tables.create("bad", {
        ...specs.TableSpec,
        source: {
          connectionRef: { ...type, name: "retail" },
          selector: { schemaVersion: "v1", config },
        },
      }),
      /TableSpec/,
    );
  }
  const table = structuredClone(specs.TableSpec);
  table.source.selector.config = configs.GCSSelector;
  await assert.rejects(client.tables.create("table", table), /TableSpec/);
  table.source.selector = {
    schemaVersion: "v2",
    config: configs.SyntheticSelector,
  };
  await assert.rejects(client.tables.create("table", table), /TableSpec/);
  await assert.rejects(
    client.previewSnapshotPreparation("x", specs.GraphSpec),
    /SnapshotPreparationSpec/,
  );
  await assert.rejects(
    client.lifecycle.updateTable(
      { name: "x", namespace: "lab", uid: "u", resourceVersion: "r" },
      specs.GraphSpec,
    ),
    /TableSpec/,
  );
  assert.equal(calls, 0);
});

const encode = (v) => Buffer.from(JSON.stringify(v)).toString("base64");
const decode = (s) => JSON.parse(Buffer.from(s, "base64").toString("utf8"));

test("every connector round-trips through creation, browsing, inspection and table source binding", async (t) => {
  const providers = Object.values(connectors);
  assert.equal(providers.length, 12);
  const source = (kind) => configs[kind.replace(/Connection$/, "Selector")];
  const replies = providers.flatMap(({ kind }) => [
    [200, { name: "fixture", namespace: "lab", uid: "conn" }],
    [
      200,
      {
        responseJson: encode({
          entries: [
            {
              selectable: true,
              selector: {
                schemaVersion: "v1",
                canonicalJson: encode(source(kind)),
              },
            },
          ],
        }),
      },
    ],
    [200, { responseJson: encode({}) }],
    [200, { name: "events", namespace: "lab", uid: "table" }],
  ]);
  const { client, check } = await mock(t, replies);
  let i = 0;
  for (const type of providers) {
    const spec = configs[type.kind + "Spec"];
    assert.deepEqual(readSpec(type.kind + "Spec", { spec }), spec);
    const connection = await client.connections.create(type, "fixture", spec);
    const submitted = check(
      i++,
      "ProviderCatalogService/CreateSourceConnection",
    );
    assert.deepEqual(submitted.type, type);
    assert.deepEqual(decode(submitted.specJson), spec);
    const { entries } = await client.connections.browse(type, connection);
    check(i++, "ProviderCatalogService/BrowseConnectorSources");
    const selector = entries[0].selector;
    assert.deepEqual(selector.config, source(type.kind));
    await client.connections.inspect(type, connection, selector);
    const inspected = check(
      i++,
      "ProviderCatalogService/InspectConnectorSource",
    );
    assert.deepEqual(decode(inspected.selector.configJson), source(type.kind));
    const table = {
      ...specs.TableSpec,
      source: { connectionRef: { ...type, name: connection.name }, selector },
    };
    await client.tables.create("events", table);
    assert.deepEqual(check(i++, "CatalogService/CreateTable").spec, table);
  }
});
