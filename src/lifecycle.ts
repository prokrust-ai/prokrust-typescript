import type { ModelMap, SpecName, RetryResources } from "./models/types.js";
import type { JsonValue } from "@bufbuild/protobuf";
import type { Client as RpcClient } from "@connectrpc/connect";
import { registered, type ConnectionType } from "./connections.js";
import type { RequestOptions, ResourceIdentity } from "./index.js";
import { required, validateSpec, checkedModel } from "./spec.js";
import {
  CancellationDisposition,
  type BuildAttemptReference,
  type CatalogService,
  type DeleteResourceResponse,
  type PredictionService,
  type ProviderCatalogService,
  type Resource,
  type ReviewDeletionResponse,
  type TrainingService,
} from "./v1alpha1.js";

type Catalog = RpcClient<typeof CatalogService>;
export type VersionedResource = ResourceIdentity &
  Pick<Resource, "resourceVersion"> &
  Partial<Pick<Resource, "deletionTimestamp">>;
const titleKinds = [
  "PredictionQuery",
  "TrainingRun",
  "TrainingStudy",
  "Model",
  "PredictionRun",
  "InferenceEndpoint",
  "Table",
  "Graph",
  "TableSnapshot",
  "GraphSnapshot",
] as const;
const reviewKinds = [
  ...titleKinds,
  "SnapshotBuild",
  "SnapshotPreparation",
  "ArtifactStore",
  "ProkrustPolicy",
  "BallistaCluster",
] as const;
export type TitleKind = (typeof titleKinds)[number];
export type ReviewKind = (typeof reviewKinds)[number];
type Frozen<T> = T extends Resource
  ? Readonly<T>
  : T extends object
    ? { readonly [K in keyof T]: Frozen<T[K]> }
    : T;
export type DeletionReview = Frozen<
  ReviewDeletionResponse & { kind: ReviewKind; resource: Resource }
>;
export type SnapshotRetry = {
  requestId: string;
  resources?: RetryResources;
  placementTemplateRef?: { name: string };
};
export type PreparationRetry = {
  commandId: string;
  sequence: bigint;
  failedBuildRefs: readonly Pick<
    BuildAttemptReference,
    "name" | "uid" | "ordinal"
  >[];
  resourceOverrides?: Record<string, RetryResources>;
};

function checked(id: ResourceIdentity, resource?: Resource) {
  if (
    !resource ||
    resource.namespace !== id.namespace ||
    resource.name !== id.name ||
    resource.uid !== id.uid ||
    !resource.resourceVersion.trim()
  )
    throw new Error("Unexpected resource identity in lifecycle response");
  return resource;
}

function accepted(
  id: ResourceIdentity,
  result: DeleteResourceResponse,
  connection = false,
) {
  if (!result.deletionRequested)
    throw new Error("Deletion was not acknowledged");
  // ProviderCatalog acknowledges a connection deletion without a projection.
  if (!connection || result.resource) checked(id, result.resource);
  return result;
}

function object(value: JsonValue | undefined) {
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
}

// A displayed review and its exact inventory must remain identical until submission.
function freezeReview(value: unknown) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return;
  for (const field of Object.values(value)) freezeReview(field);
  Object.freeze(value);
}

function childIntent(
  review: DeletionReview,
  requestId: string,
  query: boolean,
) {
  const childrenReview = query ? review.queryCascade : review.studyChildren;
  if (
    !review.permissionsKnown ||
    review.managed ||
    !childrenReview?.permissionsKnown ||
    !childrenReview.allowed ||
    (query
      ? review.queryCascade!.blockers.length !== 0 || !!review.studyChildren
      : !review.allowed || !!review.queryCascade)
  )
    throw new Error("Review does not authorize child deletion");
  const length = Array.from(required(requestId, "Deletion request ID")).length;
  if (length < 8 || length > 64)
    throw new RangeError("Deletion request ID must contain 8 to 64 characters");
  const children = childrenReview.children;
  if (children.length < 1 || children.length > (query ? 512 : 16))
    throw new RangeError("Invalid number of reviewed children");
  const uids = new Set<string>();
  const names = new Set<string>();
  const kinds = query
    ? ["TrainingRun", "TrainingStudy", "PredictionRun", "Model"]
    : ["TrainingRun"];
  for (const { kind, name, uid } of children) {
    const key = kind + "/" + name;
    if (
      !kinds.includes(kind) ||
      !name.trim() ||
      !uid.trim() ||
      uids.has(uid) ||
      names.has(key) ||
      uid === review.resource.uid
    )
      throw new Error("Invalid reviewed child identity");
    uids.add(uid);
    names.add(key);
  }
  return {
    requestId,
    children: children.map(({ kind, name, uid }) => ({ kind, name, uid })),
  };
}

function retryCommand(command: PreparationRetry) {
  const {
    commandId,
    sequence,
    failedBuildRefs,
    resourceOverrides = {},
  } = command;
  const length = Buffer.byteLength(required(commandId, "Command ID"));
  if (length < 8 || length > 64)
    throw new RangeError("Command ID must contain 8 to 64 UTF-8 bytes");
  if (
    typeof sequence !== "bigint" ||
    sequence < 1n ||
    sequence > 9007199254740991n
  )
    throw new RangeError(
      "Retry sequence must be a positive safe integer represented as bigint",
    );
  if (
    !Array.isArray(failedBuildRefs) ||
    failedBuildRefs.length < 1 ||
    failedBuildRefs.length > 65
  )
    throw new RangeError("Select 1 to 65 failed builds");
  const uids = new Set<string>();
  const refs = failedBuildRefs.map(({ name, uid, ordinal }) => {
    required(name, "Build name");
    required(uid, "Build UID");
    if (
      uids.has(uid) ||
      !Number.isInteger(ordinal) ||
      ordinal < 1 ||
      ordinal > 0xffffffff
    )
      throw new Error(
        "Expected unique failed builds with positive uint32 ordinals",
      );
    uids.add(uid);
    return { name, uid, ordinal };
  });
  validateSpec(resourceOverrides);
  for (const [step, spec] of Object.entries(resourceOverrides)) {
    required(step, "Preparation step");
    checkedModel("RetryResources", spec);
  }
  return { commandId, sequence, failedBuildRefs: refs, resourceOverrides };
}

export function lifecycle(
  ref: (owner: ResourceIdentity) => ResourceIdentity,
  catalog: Catalog,
  training: RpcClient<typeof TrainingService>,
  prediction: RpcClient<typeof PredictionService>,
  providers: RpcClient<typeof ProviderCatalogService>,
) {
  const reviews = new WeakMap<DeletionReview, string | undefined>();
  function versioned(owner: VersionedResource) {
    if (owner.deletionTimestamp) throw new Error("Resource is being deleted");
    return {
      ...ref(owner),
      resourceVersion: required(owner.resourceVersion, "Resource version"),
    };
  }
  const update =
    <K extends SpecName>(kind: K, method: Catalog["updateTable"]) =>
    async (
      owner: VersionedResource,
      spec: ModelMap[K],
      opts?: RequestOptions,
    ) => {
      const id = versioned(owner);
      return checked(
        id,
        await method({ ...id, spec: checkedModel(kind, spec) }, opts),
      );
    };
  const cancel =
    (method: Catalog["cancelTableSnapshot"]) =>
    async (owner: VersionedResource, opts?: RequestOptions) => {
      const id = versioned(owner);
      return checked(id, await method(id, opts));
    };
  // Build a fresh identity-only request. Never forward cascade fields from a resource or options.
  const remove =
    (method: Catalog["deleteTable"]) =>
    async (owner: VersionedResource, opts?: RequestOptions) => {
      const id = versioned(owner);
      return accepted(id, await method(id, opts));
    };
  function reviewed(
    review: DeletionReview,
    kind: "PredictionQuery" | "TrainingStudy",
    requestId: string,
  ) {
    if (!reviews.has(review) || review.kind !== kind)
      throw new Error("Expected this client's deletion review for " + kind);
    const id = versioned(review.resource);
    const previous = reviews.get(review);
    if (previous !== undefined && previous !== requestId)
      throw new Error("Reuse the original request ID for this review");
    const intent = childIntent(review, requestId, kind === "PredictionQuery");
    reviews.set(review, requestId);
    return { id, intent };
  }
  return {
    updateTable: update("TableSpec", catalog.updateTable),
    updateGraph: update("GraphSpec", catalog.updateGraph),
    updatePredictionQuery: update(
      "PredictionQuerySpec",
      catalog.updatePredictionQuery,
    ),
    updateBallistaCluster: update(
      "BallistaClusterSpec",
      catalog.updateBallistaCluster,
    ),
    updateProkrustPolicy: update(
      "ProkrustPolicySpec",
      catalog.updateProkrustPolicy,
    ),
    updateInferenceEndpoint: update(
      "InferenceEndpointSpec",
      prediction.updateInferenceEndpoint,
    ),

    async setResourceTitle(
      kind: TitleKind,
      owner: VersionedResource,
      title: string,
      opts?: RequestOptions,
    ) {
      const id = versioned(owner);
      if (!titleKinds.includes(kind))
        throw new TypeError("Unsupported title kind");
      if (typeof title !== "string")
        throw new TypeError(
          "Supply a title or an explicit empty string to clear it",
        );
      const text = title.trim();
      if (Array.from(text).length > 120 || /[\p{Cc}\u2028\u2029]/u.test(text))
        throw new RangeError("Expected one line of at most 120 characters");
      return checked(
        id,
        await catalog.setResourceTitle({ ...id, kind, title: text }, opts),
      );
    },

    cancelTrainingRun: cancel(training.cancelTrainingRun),
    cancelTrainingStudy: cancel(training.cancelTrainingStudy),
    cancelPredictionRun: cancel(prediction.cancelPredictionRun),
    cancelGraphSnapshot: cancel(catalog.cancelGraphSnapshot),
    cancelTableSnapshot: cancel(catalog.cancelTableSnapshot),
    cancelSnapshotPreparation: cancel(catalog.cancelSnapshotPreparation),
    async cancelSnapshotBuild(owner: VersionedResource, opts?: RequestOptions) {
      const id = versioned(owner);
      const result = await catalog.cancelSnapshotBuild(id, opts);
      const resource = checked(id, result.resource);
      if (
        ![
          CancellationDisposition.REQUESTED,
          CancellationDisposition.ALREADY_TERMINAL,
          CancellationDisposition.TOO_LATE,
        ].includes(result.disposition)
      )
        throw new Error("Unexpected build cancellation disposition");
      return { ...result, resource };
    },

    async retrySnapshot(
      kind: "TableSnapshot" | "GraphSnapshot",
      owner: ResourceIdentity & Partial<Pick<Resource, "deletionTimestamp">>,
      retry: SnapshotRetry,
      opts?: RequestOptions,
    ) {
      const id = ref(owner);
      if (owner.deletionTimestamp) throw new Error("Resource is being deleted");
      if (kind !== "TableSnapshot" && kind !== "GraphSnapshot")
        throw new TypeError("Unsupported snapshot kind");
      const { requestId, resources, placementTemplateRef } = retry;
      if (typeof requestId !== "string" || !/^[a-z0-9-]{8,64}$/.test(requestId))
        throw new RangeError(
          "Expected 8 to 64 lowercase letters, digits or hyphens in the request ID",
        );
      const build = await catalog.retrySnapshot(
        {
          ...id,
          kind,
          requestId,
          resources:
            resources === undefined
              ? undefined
              : checkedModel("RetryResources", resources),
          placementTemplateRef:
            placementTemplateRef === undefined
              ? undefined
              : {
                  name: required(
                    placementTemplateRef.name,
                    "Placement template",
                  ),
                },
        },
        opts,
      );
      // A retry returns a different resource, the build created for this snapshot.
      ref(build);
      const request = object(build.spec?.request);
      const target = object(request?.snapshotRef);
      if (
        build.uid === id.uid ||
        !build.resourceVersion.trim() ||
        request?.requestId !== requestId ||
        target?.kind !== kind ||
        target.name !== id.name ||
        target.uid !== id.uid
      )
        throw new Error("Unexpected snapshot retry build identity");
      return build;
    },
    async retrySnapshotPreparation(
      owner: VersionedResource,
      command: PreparationRetry,
      opts?: RequestOptions,
    ) {
      const id = versioned(owner);
      return checked(
        id,
        await catalog.retrySnapshotPreparation(
          { ...id, ...retryCommand(command) },
          opts,
        ),
      );
    },

    async reviewDeletion(
      kind: ReviewKind,
      owner: ResourceIdentity,
      opts?: RequestOptions,
    ): Promise<DeletionReview> {
      if (!reviewKinds.includes(kind))
        throw new TypeError("Unsupported review kind");
      const id = ref(owner);
      const response = await catalog.reviewDeletion({ ...id, kind }, opts);
      const resource = checked(id, response.resource);
      const review = { ...response, resource, kind };
      freezeReview(review);
      reviews.set(review, undefined);
      return review;
    },

    deleteTable: remove(catalog.deleteTable),
    deleteGraph: remove(catalog.deleteGraph),
    deleteSnapshotBuild: remove(catalog.deleteSnapshotBuild),
    deleteSnapshotPreparation: remove(catalog.deleteSnapshotPreparation),
    deleteTableSnapshot: remove(catalog.deleteTableSnapshot),
    deleteGraphSnapshot: remove(catalog.deleteGraphSnapshot),
    deleteArtifactStore: remove(catalog.deleteArtifactStore),
    deleteBallistaCluster: remove(catalog.deleteBallistaCluster),
    deleteProkrustPolicy: remove(catalog.deleteProkrustPolicy),
    deletePredictionQuery: remove(catalog.deletePredictionQuery),
    deleteTrainingRun: remove(training.deleteTrainingRun),
    deleteTrainingStudy: remove(training.deleteTrainingStudy),
    deleteModel: remove(training.deleteModel),
    deletePredictionRun: remove(prediction.deletePredictionRun),
    deleteInferenceEndpoint: remove(prediction.deleteInferenceEndpoint),
    async deleteSourceConnection(
      type: ConnectionType,
      owner: VersionedResource,
      opts?: RequestOptions,
    ) {
      const id = versioned(owner);
      return accepted(
        id,
        await providers.deleteSourceConnection(
          { ...id, type: registered(type) },
          opts,
        ),
        true,
      );
    },

    /** Cancel active work and remove the complete approved query inventory. */
    async deletePredictionQueryCascade(
      review: DeletionReview,
      requestId: string,
      opts?: RequestOptions,
    ) {
      const { id, intent: queryCascade } = reviewed(
        review,
        "PredictionQuery",
        requestId,
      );
      return accepted(
        id,
        await catalog.deletePredictionQuery({ ...id, queryCascade }, opts),
      );
    },
    /** Delete a study together with the TrainingRuns from its approved review. */
    async deleteTrainingStudyWithChildren(
      review: DeletionReview,
      requestId: string,
      opts?: RequestOptions,
    ) {
      const { id, intent: studyChildren } = reviewed(
        review,
        "TrainingStudy",
        requestId,
      );
      return accepted(
        id,
        await training.deleteTrainingStudy({ ...id, studyChildren }, opts),
      );
    },
  };
}
