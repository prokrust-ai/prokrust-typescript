import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import {
  ConnectError,
  createClient,
  type CallOptions,
  type Interceptor,
} from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import type { JsonObject } from "@bufbuild/protobuf";
import { streamMethods, duration } from "./streams.js";
import { lifecycle } from "./lifecycle.js";
import { connections } from "./connections.js";
import { validateSpec, required } from "./spec.js";
import {
  CatalogService,
  PredictionService,
  TrainingService,
  ProviderCatalogService,
  type Resource,
  type ListResourcesResponse,
  type ArtifactFile,
} from "./v1alpha1.js";

export { Code, ConnectError } from "@connectrpc/connect";
export type { Resource, ArtifactFile };
export {
  CancellationDisposition,
  type DeleteResourceResponse,
  WatchEventType,
  type LogTarget,
  type StreamLogsResponse,
} from "./v1alpha1.js";
export type {
  VersionedResource,
  ReviewKind,
  TitleKind,
  DeletionReview,
  SnapshotRetry,
  PreparationRetry,
} from "./lifecycle.js";
export type { WatchEvent, LogOptions } from "./streams.js";
export type {
  ConnectionType,
  Selector,
  BrowseOptions,
  SourceEntry,
} from "./connections.js";

export type Options = {
  origin: string;
  namespace: string;
  timeoutMs?: number;
} & (
  | { ksaTokenFile: string; ksaToken?: never }
  | { ksaToken: () => string | Promise<string>; ksaTokenFile?: never }
);

export type RequestOptions = Pick<CallOptions, "signal" | "timeoutMs">;
export type WaitOptions = RequestOptions & { intervalMs?: number };
export type ResourceIdentity = Pick<Resource, "namespace" | "name" | "uid">;
export type Run = ResourceIdentity;
export type PublishedFile = { manifestDigest: string; file: ArtifactFile };

export class RunError extends Error {
  constructor(
    message: string,
    readonly resource: Resource,
  ) {
    super(message);
    this.name = "RunError";
  }
}

// A proxy or server can echo request credentials in a Connect error. Discard
// the original error (including its metadata and cause) in that case.
function safeError(reason: unknown, token: string) {
  const error = ConnectError.from(reason);
  if (
    error.rawMessage.includes(token) ||
    Array.from(error.metadata.values()).some((v) => v.includes(token)) ||
    error.details.some(
      (detail) =>
        "type" in detail &&
        (detail.type.includes(token) ||
          Buffer.from(detail.value).includes(token) ||
          JSON.stringify(detail.debug ?? null).includes(token)),
    )
  )
    return new ConnectError("RPC error contained a credential", error.code);
  return error;
}

async function* checkedMessages<T>(messages: AsyncIterable<T>, token: string) {
  try {
    yield* messages;
  } catch (error) {
    throw safeError(error, token);
  }
}

function authorization(options: Options): Interceptor {
  const { ksaTokenFile, ksaToken } = options;
  if (Boolean(ksaTokenFile) === Boolean(ksaToken))
    throw new TypeError("Specify one KSA token file or callback");
  return (next) => async (request) => {
    let token: string;
    try {
      token = (
        ksaToken ? await ksaToken() : await readFile(ksaTokenFile!, "utf8")
      ).trim();
    } catch {
      throw new Error("Could not read KSA token");
    }
    if (!/^[!-~]+$/.test(token)) throw new Error("Invalid KSA token");
    request.header.set("Authorization", "Bearer " + token);
    try {
      const response = await next(request);
      if (!response.stream) return response;
      return { ...response, message: checkedMessages(response.message, token) };
    } catch (error) {
      throw safeError(error, token);
    }
  };
}

type List = (
  request: { namespace: string; pageToken: string; pageSize: number },
  options?: RequestOptions,
) => Promise<ListResourcesResponse>;

function pager(namespace: string, list: List) {
  return async function* (
    options: RequestOptions & { pageSize?: number } = {},
  ) {
    const seen = new Set<string>();
    let pageToken = "";
    do {
      const result = await list(
        { namespace, pageToken, pageSize: options.pageSize ?? 0 },
        options,
      );
      yield* result.resources;
      pageToken = result.nextPageToken;
      if (pageToken && seen.has(pageToken))
        throw new Error("Repeated page token");
      seen.add(pageToken);
    } while (pageToken);
  };
}

/** A namespace-scoped Node.js client. Every RPC reads the current KSA token. */
export class Client {
  readonly snapshotBuilds;
  readonly tableSnapshots;
  readonly graphSnapshots;
  readonly trainingStudies;
  readonly inferenceEndpoints;
  readonly lifecycle;
  readonly connections;
  readonly tables;
  readonly graphs;
  readonly createPredictionQuery;
  readonly previewSnapshotPreparation;
  readonly createSnapshotPreparation;
  readonly training;
  readonly predictions;
  readonly getNamespaceSetup;
  readonly listConnectorProviders;
  readonly getPredictionQuery;
  readonly getSnapshotPreparation;

  constructor(options: Options) {
    const { namespace } = options;
    const url = new URL(options.origin);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash ||
      !namespace.trim()
    )
      throw new TypeError("Expected an HTTPS origin and workspace namespace");
    const timeoutMs = duration(options.timeoutMs ?? 30000);
    const config = {
      baseUrl: url.origin,
      httpVersion: "1.1" as const,
      useBinaryFormat: false,
      defaultTimeoutMs: timeoutMs,
      interceptors: [authorization(options)],
    };
    // Bound individual stream frames without changing the existing unary limits.
    const transport = {
      unary: createConnectTransport(config).unary,
      stream: createConnectTransport({
        ...config,
        readMaxBytes: 16 * 1024 * 1024,
      }).stream,
    };
    const catalog = createClient(CatalogService, transport);
    const providers = createClient(ProviderCatalogService, transport);
    const training = createClient(TrainingService, transport);
    const prediction = createClient(PredictionService, transport);
    const ref = (run: Run) => {
      if (!run.uid?.trim() || !run.name?.trim() || run.namespace !== namespace)
        throw new Error("Expected a resource UID and name in this namespace");
      return { namespace, name: run.name, uid: run.uid };
    };
    const create =
      (submit: typeof training.createTrainingRun, preview = false) =>
      async (name: string, spec: JsonObject, opts?: RequestOptions) => {
        required(name, "Resource name");
        const resource = await submit(
          { namespace, name, spec: validateSpec(spec) },
          opts,
        );
        // Advisory previews have no persisted Kubernetes identity yet.
        if (
          (!preview && !resource.uid.trim()) ||
          resource.namespace !== namespace ||
          resource.name !== name
        )
          throw new RunError("Unexpected resource identity", resource);
        return resource;
      };
    const waiter =
      (get: typeof training.getTrainingRun) =>
      async (run: Run, opts: WaitOptions = {}): Promise<Resource> => {
        const { name, uid } = ref(run);
        const interval = duration(opts.intervalMs ?? 2000);
        const deadline = AbortSignal.timeout(
          duration(opts.timeoutMs ?? 1800000),
        );
        const signal = opts.signal
          ? AbortSignal.any([deadline, opts.signal])
          : deadline;
        for (;;) {
          signal.throwIfAborted();
          const current = await get({ namespace, name }, { signal });
          if (
            current.uid !== uid ||
            current.name !== name ||
            current.namespace !== namespace ||
            current.deletionTimestamp
          )
            throw new RunError("Run replaced or deleting", current);
          const status = current.status;
          if (
            status &&
            current.generation > 0n &&
            Number.isSafeInteger(status.observedGeneration) &&
            String(status.observedGeneration) === String(current.generation)
          ) {
            if (status.phase === "Succeeded") return current;
            if (
              ["Failed", "Cancelled", "Canceled", "Deleting"].includes(
                String(status.phase),
              )
            )
              throw new RunError("Run " + status.phase, current);
          }
          await sleep(interval, undefined, { signal });
        }
      };
    this.getNamespaceSetup = (opts?: RequestOptions) =>
      catalog.getNamespaceSetup({ namespace }, opts);
    this.listConnectorProviders = (opts?: RequestOptions) =>
      providers.listConnectorProviders({ namespace }, opts);
    this.getPredictionQuery = (name: string, opts?: RequestOptions) =>
      catalog.getPredictionQuery({ namespace, name }, opts);
    this.getSnapshotPreparation = (name: string, opts?: RequestOptions) =>
      catalog.getSnapshotPreparation({ namespace, name }, opts);
    this.lifecycle = lifecycle(ref, catalog, training, prediction, providers);
    this.connections = connections(namespace, providers);
    this.graphs = {
      create: create(catalog.createGraph),
      get: async (name: string, opts?: RequestOptions) => {
        required(name, "Graph name");
        const graph = await catalog.getGraph({ namespace, name }, opts);
        if (
          !graph.uid.trim() ||
          graph.namespace !== namespace ||
          graph.name !== name
        )
          throw new RunError("Unexpected graph identity", graph);
        return graph;
      },
    };
    this.createPredictionQuery = create(catalog.createPredictionQuery);
    this.previewSnapshotPreparation = create(
      catalog.previewSnapshotPreparation,
      true,
    );
    this.createSnapshotPreparation = create(catalog.createSnapshotPreparation);
    this.tables = {
      create: create(catalog.createTable),
      get: (name: string, opts?: RequestOptions) =>
        catalog.getTable({ namespace, name }, opts),
      list: pager(namespace, catalog.listTables),
    };
    const { watch, logging, artifacts } = streamMethods(
      namespace,
      ref,
      options.timeoutMs,
    );
    this.trainingStudies = { watch: watch(training.watchTrainingStudy) };
    this.inferenceEndpoints = {
      watch: watch(prediction.watchInferenceEndpoint),
    };
    this.snapshotBuilds = {
      watch: watch(catalog.watchSnapshotBuild),
      ...logging(
        catalog.listSnapshotBuildLogTargets,
        catalog.streamSnapshotBuildLogs,
      ),
    };
    this.tableSnapshots = {
      watch: watch(catalog.watchTableSnapshot),
      ...logging(
        catalog.listTableSnapshotLogTargets,
        catalog.streamTableSnapshotLogs,
      ),
      ...artifacts(
        catalog.listTableSnapshotFiles,
        catalog.downloadTableSnapshotFile,
      ),
    };
    this.graphSnapshots = {
      watch: watch(catalog.watchGraphSnapshot),
      ...logging(
        catalog.listGraphSnapshotLogTargets,
        catalog.streamGraphSnapshotLogs,
      ),
    };
    this.training = {
      watch: watch(training.watchTrainingRun),
      ...logging(
        training.listTrainingRunLogTargets,
        training.streamTrainingRunLogs,
      ),
      create: create(training.createTrainingRun),
      get: (name: string, opts?: RequestOptions) =>
        training.getTrainingRun({ namespace, name }, opts),
      list: pager(namespace, training.listTrainingRuns),
      wait: waiter(training.getTrainingRun),
      report: async (run: Run, opts?: RequestOptions) => {
        const id = ref(run);
        const report = await training.getTrainingRunReport(id, opts);
        if (report.trainingRunUid !== id.uid)
          throw new Error("Report UID mismatch");
        return report;
      },
    };
    this.predictions = {
      create: create(prediction.createPredictionRun),
      get: (name: string, opts?: RequestOptions) =>
        prediction.getPredictionRun({ namespace, name }, opts),
      list: pager(namespace, prediction.listPredictionRuns),
      wait: waiter(prediction.getPredictionRun),
      watch: watch(prediction.watchPredictionRun),
      ...logging(
        prediction.listPredictionRunLogTargets,
        prediction.streamPredictionRunLogs,
      ),
      ...artifacts(
        prediction.listPredictionRunFiles,
        prediction.downloadPredictionRunFile,
      ),
      preview: async (
        run: Run,
        entry: PublishedFile,
        opts: RequestOptions & {
          rowLimit?: number;
          rowOffset?: bigint;
          maxBytes?: number;
        } = {},
      ) => {
        const {
          manifestDigest,
          file: { index },
        } = entry;
        if (!manifestDigest) throw new Error("Missing manifest digest");
        const result = await prediction.previewPredictionRun(
          {
            ...ref(run),
            manifestDigest,
            fileIndex: index,
            rowLimit: opts.rowLimit ?? 5,
            rowOffset: opts.rowOffset ?? 0n,
            maxBytes: opts.maxBytes ?? 0,
          },
          opts,
        );
        if (
          result.manifestDigest !== manifestDigest ||
          result.file?.index !== index
        )
          throw new Error("Preview identity mismatch");
        if (result.hasMore && result.nextRowOffset <= (opts.rowOffset ?? 0n))
          throw new Error("Preview offset did not advance");
        return result;
      },
    };
  }
}
