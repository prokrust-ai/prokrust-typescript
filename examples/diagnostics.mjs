// Read-only. Do not log raw diagnostic events or exported records.
import { pathToFileURL } from "node:url";
import { Client } from "@prokrust-ai/sdk";

export async function inspectTraining(client, name) {
  if (!name?.trim())
    throw new Error("Usage: node examples/diagnostics.mjs TRAINING_RUN");
  const run = await client.training.get(name);
  if (run.name !== name) throw new Error("Unexpected training run");
  const diagnostics = client.training.diagnostics;
  const { attemptUid, availability, revision } = await diagnostics.summary(run);
  const summary = { availability, revision };
  if (!attemptUid || !["Live", "Sealed", "Partial"].includes(availability))
    return summary;
  const page = await diagnostics.events(run, { attemptUid, limit: 10 });
  return { ...summary, eventsOnPage: page.events.length, resync: page.resync };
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
  console.log(await inspectTraining(client, process.argv[2]));
}
