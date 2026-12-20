// Inspect a query and its two independent deletion permissions. No mutation.
import { pathToFileURL } from "node:url";
import { Client } from "@prokrust-ai/sdk";

export async function reviewQuery(client, name) {
  if (!name?.trim()) throw new Error("Usage: node examples/review.mjs QUERY");
  const query = await client.getPredictionQuery(name);
  if (query.name !== name) throw new Error("Unexpected query name");
  return client.lifecycle.reviewDeletion("PredictionQuery", query);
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
  const review = await reviewQuery(client, process.argv[2]);
  const { namespace, name, uid, resourceVersion } = review.resource;
  console.log({
    namespace,
    name,
    uid,
    resourceVersion,
    permissionsKnown: review.permissionsKnown,
    ordinaryDeleteAllowed: review.allowed,
    reason: review.reason,
    managed: review.managed,
    finalizers: review.finalizers,
    retention: review.retentionNotice,
  });
  console.table(review.dependants, ["kind", "name", "uid"]);
  const cascade = review.queryCascade;
  if (cascade) {
    console.log({
      cascadeAllowed: cascade.allowed,
      permissionsKnown: cascade.permissionsKnown,
      activeCount: cascade.activeCount,
      reason: cascade.reason,
    });
    console.table(cascade.children, ["kind", "name", "uid"]);
    console.table(cascade.blockers, ["kind", "name", "uid"]);
  }
}
