import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { Client, connectors } from "@prokrust-ai/sdk";

// Use a fresh workspace. This example creates resources and starts snapshot work.
/** @param {Client} client */
export async function prepare(
  client,
  signal = AbortSignal.timeout(30 * 60_000),
) {
  const options = { signal };
  const { providers } = await client.listConnectorProviders(options);
  const provider = providers.find(
    (p) => p.enabled && p.id === "prokrust.ai/synthetic",
  );
  const type = connectors.synthetic;
  const enabled = provider?.connections.find(
    (c) => c.type?.kind === "SyntheticConnection",
  )?.type;
  const selector = provider?.selectors.find((s) => s.defaultForNew);
  if (
    enabled?.apiVersion !== type.apiVersion ||
    selector?.schemaVersion !== "v1"
  )
    throw new Error(
      "Enable Synthetic with its v1 events selector before running this example",
    );

  // Keep the UID from creation across every read. Stop if a name gets reused.
  /**
   * @param {import("@prokrust-ai/sdk").Resource} created
   * @param {(name: string, opts: import("@prokrust-ai/sdk").RequestOptions) => Promise<import("@prokrust-ai/sdk").Resource>} get
   * @param {string[]} conditions
   */
  async function ready(created, get, conditions = []) {
    for (;;) {
      signal.throwIfAborted();
      const r = await get(created.name, options);
      if (
        r.uid !== created.uid ||
        r.name !== created.name ||
        r.namespace !== created.namespace ||
        r.deletionTimestamp
      )
        throw new Error("Resource replaced or deleting: " + created.name);
      const status = r.status;
      if (
        r.generation > 0n &&
        status &&
        Number.isSafeInteger(status.observedGeneration) &&
        String(status.observedGeneration) === String(r.generation)
      ) {
        if (["Failed", "Cancelled", "Canceled"].includes(String(status.phase)))
          throw new Error("Resource failed: " + r.name);
        if (
          conditions.length
            ? conditions.every(
                (type) =>
                  Array.isArray(status.conditions) &&
                  status.conditions.some(
                    (c) =>
                      c &&
                      typeof c === "object" &&
                      !Array.isArray(c) &&
                      c.type === type &&
                      c.status === "True" &&
                      c.observedGeneration === status.observedGeneration,
                  ),
              )
            : status.phase === "Ready"
        )
          return r;
      }
      await sleep(2000, undefined, { signal });
    }
  }

  const created = await client.connections.create(
    type,
    "fixture",
    { seed: 42, partitions: 2, rowsPerPartition: 64 },
    options,
  );
  const connection = await ready(
    created,
    (name, opts) => client.connections.get(type, name, opts),
    ["RuntimeReady", "ArtifactAccessReady", "AcceptingNewScans"],
  );
  /** @type {import("@prokrust-ai/sdk").TableSource} */
  const source = {
    connectionRef: { ...type, name: connection.name },
    selector: { schemaVersion: "v1", config: { dataset: "events" } },
  };
  /** @type {import("@prokrust-ai/sdk").TableColumn} */
  const key = {
    name: "event_id",
    physicalType: "Utf8",
    semanticType: "Id",
    feature: false,
  };
  /** @type {Record<string, import("@prokrust-ai/sdk").TableSpec>} */
  const tables = {
    events: {
      source,
      primaryKey: "event_id",
      featureTimePolicy: "Static",
      columns: [
        key,
        {
          name: "reading",
          physicalType: "Float64",
          semanticType: "Numerical",
          feature: false,
        },
      ],
      ingestion: { columns: [{ name: "reading", source: { name: "value" } }] },
    },
    reference: {
      source,
      primaryKey: "event_id",
      featureTimePolicy: "Static",
      columns: [
        key,
        {
          name: "day",
          physicalType: "Utf8",
          semanticType: "Categorical",
          feature: true,
        },
      ],
      ingestion: { columns: [{ name: "day", source: { name: "event_time" } }] },
    },
  };
  for (const [name, spec] of Object.entries(tables)) {
    await ready(
      await client.tables.create(name, spec, options),
      client.tables.get,
    );
  }
  await ready(
    await client.graphs.create(
      "event-graph",
      {
        tables: {
          events: { tableRef: { name: "events" } },
          reference: { tableRef: { name: "reference" } },
        },
        relations: [
          {
            name: "events-reference",
            source: { table: "events", column: "event_id" },
            destination: { table: "reference", column: "event_id" },
            missingDestination: "Error",
          },
        ],
      },
      options,
    ),
    client.graphs.get,
  );
  const graphRef = { name: "event-graph" };
  await ready(
    await client.createPredictionQuery(
      "predict-reading",
      {
        graphRef,
        pql: "PREDICT events.reading FOR EACH events.event_id",
      },
      options,
    ),
    client.getPredictionQuery,
  );
  const resources = {
    requests: { cpu: "250m", memory: "512Mi", "ephemeral-storage": "512Mi" },
    limits: { cpu: "1", memory: "2Gi", "ephemeral-storage": "2Gi" },
  };
  /** @type {import("@prokrust-ai/sdk").SnapshotPreparationSpec} */
  const snapshot = {
    graphRef,
    coverage: { completeThrough: "2026-02-01T00:00:00Z" },
    tables: {
      events: { snapshotTemplate: {} },
      reference: { snapshotTemplate: {} },
    },
    execution: {
      maxConcurrentTableBuilds: 1,
      tableResources: resources,
      graphResources: resources,
    },
  };
  const name = "event-data";
  const preview = await client.previewSnapshotPreparation(
    name,
    snapshot,
    options,
  );
  if (preview.status?.advisory !== true)
    throw new Error("Expected an advisory preview");
  return ready(
    await client.createSnapshotPreparation(name, snapshot, options),
    client.getSnapshotPreparation,
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const {
    PROKRUST_URL: origin,
    PROKRUST_NAMESPACE: namespace,
    PROKRUST_TOKEN_FILE: ksaTokenFile,
  } = process.env;
  if (!origin || !namespace || !ksaTokenFile)
    throw new Error(
      "Set PROKRUST_URL, PROKRUST_NAMESPACE and PROKRUST_TOKEN_FILE",
    );
  const client = new Client({
    origin,
    namespace,
    ksaTokenFile,
  });
  const result = await prepare(client);
  console.log("Snapshot preparation ready", result.name, result.uid);
}
