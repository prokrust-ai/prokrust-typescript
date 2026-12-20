import type { Client as RpcClient } from "@connectrpc/connect";
import type { RequestOptions, ResourceIdentity } from "./index.js";
import type { Resource, TrainingService } from "./v1alpha1.js";
import { required } from "./spec.js";
import { uint, uint64 } from "./pages.js";

export type SummaryOptions = RequestOptions & {
  attemptUid?: string;
  ifRevision?: bigint;
  ifStateToken?: string;
};

export type DiagnosticPageOptions = RequestOptions & {
  attemptUid: string;
  cursor?: string;
};

export type MetricOptions = DiagnosticPageOptions & {
  metricKeys: readonly string[];
  axis: "step" | "epoch" | "elapsed";
  from?: bigint;
  to?: bigint;
  maxPoints?: number;
};

type Owner = ResourceIdentity & Partial<Pick<Resource, "spec">>;

export function modelProvenance(model: Owner) {
  const { trainingRunRef, artifact, trainingResultDigest } = model.spec ?? {};
  return {
    producer:
      trainingRunRef &&
      typeof trainingRunRef === "object" &&
      !Array.isArray(trainingRunRef)
        ? trainingRunRef.uid
        : undefined,
    manifest:
      artifact && typeof artifact === "object" && !Array.isArray(artifact)
        ? artifact.digest
        : undefined,
    report: trainingResultDigest,
  };
}

export function diagnostics(
  resourceKind: "TrainingRun" | "Model",
  ref: (owner: ResourceIdentity) => ResourceIdentity,
  training: RpcClient<typeof TrainingService>,
) {
  function select(owner: ResourceIdentity, attemptUid?: string) {
    const id = ref(owner);
    const valid = /^[A-Za-z0-9-]{1,128}$/;
    if (
      !valid.test(id.uid) ||
      (attemptUid !== undefined && !valid.test(attemptUid))
    )
      throw new TypeError("Invalid diagnostics resource or attempt UID");
    return { ...id, resourceKind, attemptUid };
  }
  const attempt = (owner: ResourceIdentity, opts: DiagnosticPageOptions) => ({
    scope: select(owner, required(opts.attemptUid, "Attempt UID")),
    cursor: opts.cursor ?? "",
  });

  function checked<
    T extends {
      resourceUid: string;
      attemptUid: string;
      cursor: string;
      hasMore: boolean;
      resync: boolean;
    },
  >(request: ReturnType<typeof attempt>, page: T) {
    if (
      page.resourceUid !== request.scope.uid ||
      page.attemptUid !== request.scope.attemptUid
    )
      throw new Error("Diagnostics identity mismatch");
    if (
      !page.resync &&
      page.hasMore &&
      (!page.cursor || page.cursor === request.cursor)
    )
      throw new Error("Diagnostics cursor did not advance");
    return page;
  }

  return {
    async summary(owner: Owner, opts: SummaryOptions = {}) {
      const { attemptUid, ifRevision, ifStateToken } = opts;
      if (ifRevision !== undefined || ifStateToken !== undefined) {
        required(attemptUid ?? "", "Attempt UID");
        required(ifStateToken ?? "", "State token");
        if (ifRevision === undefined)
          throw new TypeError("Missing diagnostics revision");
        uint64(ifRevision, "ifRevision");
      }
      const scope = select(owner, attemptUid);
      const producer =
        resourceKind === "TrainingRun"
          ? scope.uid
          : modelProvenance(owner).producer;
      const summary = await training.getTrainingDiagnosticsSummary(
        { scope, ifRevision, ifStateToken },
        opts,
      );
      if (
        summary.resourceUid !== scope.uid ||
        !summary.trainingRunUid.trim() ||
        (producer !== undefined && summary.trainingRunUid !== producer) ||
        (attemptUid !== undefined && summary.attemptUid !== attemptUid)
      )
        throw new Error("Diagnostics summary identity mismatch");
      if (
        summary.notModified &&
        (!ifStateToken ||
          ifStateToken !== summary.stateToken ||
          ifRevision !== summary.revision)
      )
        throw new Error("Unexpected diagnostics cache response");
      return summary;
    },
    async metrics(owner: ResourceIdentity, opts: MetricOptions) {
      const { metricKeys, axis, from, to, maxPoints = 0 } = opts;
      if (
        !Array.isArray(metricKeys) ||
        !metricKeys.length ||
        metricKeys.length > 8
      )
        throw new RangeError("Expected 1 to 8 metric keys");
      for (const key of metricKeys)
        if (Buffer.byteLength(required(key, "Metric key")) > 128)
          throw new RangeError("Metric key exceeds 128 bytes");
      if (!["epoch", "step", "elapsed"].includes(axis))
        throw new TypeError("Expected an epoch, step or elapsed axis");
      if (from !== undefined) uint64(from, "from");
      if (to !== undefined) uint64(to, "to");
      if (from !== undefined && to !== undefined && from > to)
        throw new RangeError("Metric bounds out of order");
      if (uint(maxPoints, "maxPoints", 2000) && maxPoints < 4)
        throw new RangeError("maxPoints must be 0 or 4 to 2000");
      const request = attempt(owner, opts);
      return checked(
        request,
        await training.getTrainingMetricSeries(
          {
            ...request,
            metricKeys: [...metricKeys],
            axis,
            from,
            to,
            maxPoints,
          },
          opts,
        ),
      );
    },
    async events(
      owner: ResourceIdentity,
      opts: DiagnosticPageOptions & { limit?: number },
    ) {
      const request = attempt(owner, opts);
      const limit = uint(opts.limit ?? 0, "limit", 200);
      return checked(
        request,
        await training.getTrainingDiagnosticEvents({ ...request, limit }, opts),
      );
    },
    async export(
      owner: ResourceIdentity,
      opts: DiagnosticPageOptions & { expectedRevision?: bigint },
    ) {
      const request = attempt(owner, opts);
      const { expectedRevision } = opts;
      if (expectedRevision !== undefined)
        uint64(expectedRevision, "expectedRevision");
      const page = checked(
        request,
        await training.exportTrainingDiagnostics(request, opts),
      );
      if (
        !page.resync &&
        expectedRevision !== undefined &&
        page.revision !== expectedRevision
      )
        throw new Error("Diagnostics export revision changed");
      return page;
    },
  };
}
