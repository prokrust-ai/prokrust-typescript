import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import {
  ConnectError,
  createClient,
  type CallOptions,
  type Interceptor,
} from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import type { ModelMap, SpecName } from "./models/types.js";
import { streamMethods, duration } from "./streams.js";
import { catalogReads } from "./catalog.js";
import { diagnostics, modelProvenance } from "./diagnostics.js";
import { licensing } from "./licensing.js";
import { checkResources, uint } from "./pages.js";
import { lifecycle } from "./lifecycle.js";
import { connections } from "./connections.js";
import { checkedModel, required } from "./spec.js";
import {
  CatalogService,
  LicensingService,
  PredictionService,
  TrainingService,
  ProviderCatalogService,
  type Resource,
  type ListResourcesResponse,
  type ArtifactFile,
} from "./v1alpha1.js";

export type * from "./models/types.js";
export { connectors } from "./models/types.js";
export { readSpec } from "./spec.js";
export { Code, ConnectError } from "@connectrpc/connect";
export type { Resource, ArtifactFile };
export {
  ActivityEdgeKind,
  LicenseReportScope,
  LicenseReportState,
  LicenseReportConditionKind,
  LicenseWorkloadClass,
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
export type { ActivityRef, HistoryOptions } from "./catalog.js";
export type {
  SummaryOptions,
  DiagnosticPageOptions,
  MetricOptions,
} from "./diagnostics.js";
export type { LicenseOptions } from "./licensing.js";
export type { PageOptions } from "./pages.js";
export type { WatchEvent, LogOptions } from "./streams.js";
export type {
  ConnectionType,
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
    const pageSize = uint(options.pageSize ?? 0, "pageSize", 500);
    const seen = new Set<string>();
    let pageToken = "";
    do {
      const result = await list({ namespace, pageToken, pageSize }, options);
      checkResources(namespace, result.resources);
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
  readonly artifactStore;
  readonly ballistaCluster;
  readonly prokrustPolicy;
  readonly activities;
  readonly licensing;
  readonly models;
  readonly listPredictionQueries;
  readonly listSnapshotPreparations;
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
      <K extends SpecName>(
        kind: K,
        submit: typeof training.createTrainingRun,
        preview = false,
      ) =>
      async (name: string, spec: ModelMap[K], opts?: RequestOptions) => {
        required(name, "Resource name");
        const resource = await submit(
          { namespace, name, spec: checkedModel(kind, spec) },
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
    const get =
      (read: typeof catalog.getGraph) =>
      async (name: string, opts?: RequestOptions) => {
        required(name, "Resource name");
        const resource = await read({ namespace, name }, opts);
        if (
          !resource.uid.trim() ||
          resource.namespace !== namespace ||
          resource.name !== name
        )
          throw new RunError("Unexpected resource identity", resource);
        return resource;
      };
    const singleton = <K extends SpecName>(
      kind: K,
      submit: typeof catalog.createArtifactStore,
      read: typeof catalog.getArtifactStore,
    ) => ({
      get: (opts?: RequestOptions) => get(read)("default", opts),
      create: (spec: ModelMap[K], opts?: RequestOptions) =>
        create(kind, submit)("default", spec, opts),
    });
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
    this.licensing = licensing(
      namespace,
      createClient(LicensingService, transport),
    );
    this.artifactStore = singleton(
      "ArtifactStoreSpec",
      catalog.createArtifactStore,
      catalog.getArtifactStore,
    );
    this.ballistaCluster = singleton(
      "BallistaClusterSpec",
      catalog.createBallistaCluster,
      catalog.getBallistaCluster,
    );
    this.prokrustPolicy = singleton(
      "ProkrustPolicySpec",
      catalog.createProkrustPolicy,
      catalog.getProkrustPolicy,
    );
    this.listPredictionQueries = pager(
      namespace,
      catalog.listPredictionQueries,
    );
    this.listSnapshotPreparations = pager(
      namespace,
      catalog.listSnapshotPreparations,
    );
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
      create: create("GraphSpec", catalog.createGraph),
      get: get(catalog.getGraph),
      list: pager(namespace, catalog.listGraphs),
    };
    this.createPredictionQuery = create(
      "PredictionQuerySpec",
      catalog.createPredictionQuery,
    );
    this.previewSnapshotPreparation = create(
      "SnapshotPreparationSpec",
      catalog.previewSnapshotPreparation,
      true,
    );
    this.createSnapshotPreparation = create(
      "SnapshotPreparationSpec",
      catalog.createSnapshotPreparation,
    );
    this.tables = {
      create: create("TableSpec", catalog.createTable),
      get: (name: string, opts?: RequestOptions) =>
        catalog.getTable({ namespace, name }, opts),
      list: pager(namespace, catalog.listTables),
    };
    const { watch, logging, artifacts } = streamMethods(
      namespace,
      ref,
      options.timeoutMs,
    );
    const { activities, history, tableReports } = catalogReads(
      namespace,
      ref,
      catalog,
    );
    this.activities = activities;
    this.models = {
      get: get(training.getModel),
      list: pager(namespace, training.listModels),
      diagnostics: diagnostics("Model", ref, training),
      report: async (
        model: ResourceIdentity & Partial<Pick<Resource, "spec">>,
        opts?: RequestOptions,
      ) => {
        const provenance = modelProvenance(model);
        const report = await training.getModelReport(ref(model), opts);
        if (
          !report.trainingRunUid.trim() ||
          !report.reportJson ||
          (provenance.producer !== undefined &&
            provenance.producer !== report.trainingRunUid) ||
          (provenance.manifest !== undefined &&
            provenance.manifest !== report.manifestDigest) ||
          (provenance.report !== undefined &&
            provenance.report !== report.reportDigest)
        )
          throw new Error("Model report provenance mismatch");
        return report;
      },
    };
    this.trainingStudies = {
      create: create("TrainingStudySpec", training.createTrainingStudy),
      get: get(training.getTrainingStudy),
      list: pager(namespace, training.listTrainingStudies),
      watch: watch(training.watchTrainingStudy),
    };
    this.inferenceEndpoints = {
      create: create(
        "InferenceEndpointSpec",
        prediction.createInferenceEndpoint,
      ),
      get: get(prediction.getInferenceEndpoint),
      list: pager(namespace, prediction.listInferenceEndpoints),
      watch: watch(prediction.watchInferenceEndpoint),
    };
    this.snapshotBuilds = {
      create: create("SnapshotBuildSpec", catalog.createSnapshotBuild),
      get: get(catalog.getSnapshotBuild),
      list: pager(namespace, catalog.listSnapshotBuilds),
      watch: watch(catalog.watchSnapshotBuild),
      ...logging(
        catalog.listSnapshotBuildLogTargets,
        catalog.streamSnapshotBuildLogs,
      ),
    };
    this.tableSnapshots = {
      create: create("TableSnapshotSpec", catalog.createTableSnapshot),
      get: get(catalog.getTableSnapshot),
      list: pager(namespace, catalog.listTableSnapshots),
      history: history("TableSnapshot"),
      ...tableReports,
      watch: watch(catalog.watchTableSnapshot),
      ...logging(
        catalog.listTableSnapshotLogTargets,
        catalog.streamTableSnapshotLogs,
      ),
      ...artifacts(
        catalog.listTableSnapshotFiles,
        catalog.downloadTableSnapshotFile,
        catalog.previewTableSnapshot,
      ),
    };
    this.graphSnapshots = {
      create: create("GraphSnapshotSpec", catalog.createGraphSnapshot),
      get: get(catalog.getGraphSnapshot),
      list: pager(namespace, catalog.listGraphSnapshots),
      history: history("GraphSnapshot"),
      watch: watch(catalog.watchGraphSnapshot),
      ...logging(
        catalog.listGraphSnapshotLogTargets,
        catalog.streamGraphSnapshotLogs,
      ),
    };
    this.training = {
      diagnostics: diagnostics("TrainingRun", ref, training),
      watch: watch(training.watchTrainingRun),
      ...logging(
        training.listTrainingRunLogTargets,
        training.streamTrainingRunLogs,
      ),
      create: create("TrainingRunSpec", training.createTrainingRun),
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
      create: create("PredictionRunSpec", prediction.createPredictionRun),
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
        prediction.previewPredictionRun,
      ),
    };
  }
}
