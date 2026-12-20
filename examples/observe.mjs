import { writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { Client, WatchEventType } from "@prokrust-ai/sdk";

export async function savePrediction(api, run, index, path, signal) {
  for await (const entry of api.files(run, { signal })) {
    if (entry.file.index !== index) continue;
    const data = await api.download(run, entry, { signal });
    // Only create a caller-selected file after the entire response is verified.
    await writeFile(path, data, { flag: "wx", mode: 0o600 });
    return;
  }
  throw new Error("File index is not in the publication");
}

async function observe([command, name, index, path]) {
  if (!name || !["watch", "logs", "download"].includes(command))
    throw new Error(
      "Usage: node examples/observe.mjs watch|logs|download RUN [INDEX PATH]",
    );
  const { predictions: api } = new Client({
    origin: process.env.PROKRUST_URL,
    namespace: process.env.PROKRUST_NAMESPACE,
    ksaTokenFile: process.env.PROKRUST_TOKEN_FILE,
  });
  const signal = AbortSignal.timeout(30 * 60_000);
  if (command === "watch") {
    for await (const { type, resource } of api.watch(name, {
      signal,
    })) {
      console.log(WatchEventType[type], resource.uid, resource.status?.phase);
    }
    return;
  }

  const run = await api.get(name, { signal });
  if (command === "logs") {
    const [target] = await api.logTargets(run, { signal });
    if (!target) throw new Error("No log targets available");
    console.log(target.podName, target.container);
    for await (const output of api.logs(run, target, {
      tailLines: 50,
      signal,
    })) {
      console.log(output.line);
    }
    return;
  }
  if (!path || !/^\d+$/.test(index) || Number(index) > 0xffffffff)
    throw new Error("Specify a file index and a new output path");
  await savePrediction(api, run, Number(index), path, signal);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await observe(process.argv.slice(2));
