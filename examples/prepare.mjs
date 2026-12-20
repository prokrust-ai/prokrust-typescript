import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { Client } from "@prokrust-ai/sdk";

// Use a fresh workspace. This example creates resources and starts snapshot work.
export async function prepare(
  client,
  signal = AbortSignal.timeout(30 * 60_000),
) {
  const specs = JSON.parse(
    await readFile(new URL("./synthetic.json", import.meta.url), "utf8"),
  );
  const options = { signal };
  const { providers } = await client.listConnectorProviders(options);
  const provider = providers.find(
    (p) => p.enabled && p.id === "prokrust.ai/synthetic",
  );
  const type = provider?.connections.find(
    (c) => c.type?.kind === "SyntheticConnection",
  )?.type;
  const selector = provider?.selectors.find((s) => s.defaultForNew);
  if (!type || selector?.schemaVersion !== "v1")
    throw new Error(
      "Enable Synthetic with its v1 events selector before running this example",
    );

  // Keep the UID from creation across every read. Stop if a name gets reused.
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
        Number.isSafeInteger(status?.observedGeneration) &&
        String(status.observedGeneration) === String(r.generation)
      ) {
        if (["Failed", "Cancelled", "Canceled"].includes(status.phase))
          throw new Error("Resource failed: " + r.name);
        if (
          conditions.length
            ? conditions.every((type) =>
                status.conditions?.some(
                  (c) =>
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
    specs.fixture,
    options,
  );
  const connection = await ready(
    created,
    (name, opts) => client.connections.get(type, name, opts),
    ["RuntimeReady", "ArtifactAccessReady", "AcceptingNewScans"],
  );
  for (const name of ["events", "reference"]) {
    const spec = specs[name];
    spec.source.connectionRef = {
      apiVersion: type.apiVersion,
      kind: type.kind,
      name: connection.name,
    };
    spec.source.selector.schemaVersion = selector.schemaVersion;
    await ready(
      await client.tables.create(name, spec, options),
      client.tables.get,
    );
  }
  await ready(
    await client.graphs.create("event-graph", specs["event-graph"], options),
    client.graphs.get,
  );
  await ready(
    await client.createPredictionQuery(
      "predict-reading",
      specs["predict-reading"],
      options,
    ),
    client.getPredictionQuery,
  );
  const name = "event-data";
  const preview = await client.previewSnapshotPreparation(
    name,
    specs[name],
    options,
  );
  if (preview.status?.advisory !== true)
    throw new Error("Expected an advisory preview");
  return ready(
    await client.createSnapshotPreparation(name, specs[name], options),
    client.getSnapshotPreparation,
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const client = new Client({
    origin: process.env.PROKRUST_URL,
    namespace: process.env.PROKRUST_NAMESPACE,
    ksaTokenFile: process.env.PROKRUST_TOKEN_FILE,
  });
  const result = await prepare(client);
  console.log("Snapshot preparation ready", result.name, result.uid);
}
