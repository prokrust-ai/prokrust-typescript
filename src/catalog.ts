import type { Client as RpcClient } from "@connectrpc/connect";
import type { RequestOptions, ResourceIdentity } from "./index.js";
import type { ActivityNode, CatalogService } from "./v1alpha1.js";
import { sha256 } from "./streams.js";
import { required } from "./spec.js";
import {
  checkNext,
  checkResources,
  pageRequest,
  uint,
  type PageOptions,
} from "./pages.js";

export type ActivityRef = ResourceIdentity & { kind: string };
export type HistoryOptions = PageOptions &
  (
    | { parentName: string; orphanedOnly?: false }
    | { orphanedOnly: true; parentName?: never }
  );

function matches(expected: ActivityRef, actual?: ActivityRef) {
  return (
    actual?.kind === expected.kind &&
    actual.namespace === expected.namespace &&
    actual.name === expected.name &&
    actual.uid === expected.uid
  );
}

export function catalogReads(
  namespace: string,
  ref: (owner: ResourceIdentity) => ResourceIdentity,
  catalog: RpcClient<typeof CatalogService>,
) {
  function activityRef(owner: ActivityRef) {
    return { ...ref(owner), kind: required(owner.kind, "Activity kind") };
  }

  function checkNodes(
    nodes: ActivityNode[],
    root?: ActivityRef,
    listing = false,
  ) {
    // Planned steps and permission placeholders may have no backing object.
    for (const { resourceRef, blockingRefs, unavailableReason } of nodes) {
      if (
        (resourceRef && resourceRef.namespace !== namespace) ||
        blockingRefs.some((r) => r.namespace !== namespace)
      )
        throw new Error("Unexpected activity namespace");
      if (!resourceRef) {
        if (listing && !unavailableReason)
          throw new Error("Missing activity root");
        continue;
      }
      if (
        !resourceRef.name.trim() ||
        !resourceRef.kind.trim() ||
        (!resourceRef.uid.trim() && (listing || !unavailableReason)) ||
        (root &&
          root.kind === resourceRef.kind &&
          root.name === resourceRef.name &&
          root.uid !== resourceRef.uid)
      )
        throw new Error("Unexpected activity identity");
    }
  }

  const activities = {
    async list(
      opts: PageOptions & {
        kinds?: readonly string[];
        states?: readonly string[];
      } = {},
    ) {
      const request = {
        namespace,
        ...pageRequest(opts, 200),
        kinds: [...(opts.kinds ?? [])],
        states: [...(opts.states ?? [])],
      };
      const page = await catalog.listActivities(request, opts);
      checkNext(request, page);
      checkNodes(page.roots, undefined, true);
      return page;
    },
    async get(root: ActivityRef, opts: PageOptions = {}) {
      const request = { rootRef: activityRef(root), ...pageRequest(opts, 200) };
      const page = await catalog.getActivity(request, opts);
      checkNext(request, page);
      checkNodes(page.nodes, request.rootRef);
      return page;
    },
    async execution(
      owner: ActivityRef,
      opts: PageOptions & { workflowRef?: ActivityRef } = {},
    ) {
      const ownerRef = activityRef(owner);
      if (
        !["TrainingRun", "PredictionRun", "SnapshotBuild"].includes(
          ownerRef.kind,
        )
      )
        throw new TypeError("Expected a run or snapshot build for execution");
      const workflowRef = opts.workflowRef && activityRef(opts.workflowRef);
      if (workflowRef && workflowRef.kind !== "Workflow")
        throw new TypeError("Expected a Workflow reference");
      const request = { ownerRef, workflowRef, ...pageRequest(opts, 200) };
      const page = await catalog.getActivityExecution(request, opts);
      if (page.workflowRef) {
        const actual = activityRef(page.workflowRef);
        if (
          actual.kind !== "Workflow" ||
          (workflowRef && !matches(workflowRef, actual))
        )
          throw new Error("Workflow identity mismatch");
      } else if (!page.unavailableReason) {
        throw new Error("Missing workflow identity");
      }
      checkNext(request, page);
      checkNodes(page.nodes);
      return page;
    },
  };

  const history =
    (snapshotKind: "TableSnapshot" | "GraphSnapshot") =>
    async (opts: HistoryOptions) => {
      const { orphanedOnly = false, parentName } = opts;
      if (
        typeof orphanedOnly !== "boolean" ||
        (orphanedOnly && parentName !== undefined)
      )
        throw new TypeError("Choose a parent name or orphaned snapshots");
      if (!orphanedOnly) required(parentName!, "Parent name");
      const request = {
        namespace,
        snapshotKind,
        parentName,
        orphanedOnly,
        ...pageRequest(opts, 100),
      };
      if (!request.pageSize && request.pageToken)
        throw new TypeError("Counts-only history cannot use a page token");
      const page = await catalog.listSnapshotHistory(request, opts);
      if (
        page.resources.length > request.pageSize ||
        (!request.pageSize && page.nextPageToken)
      )
        throw new Error("Unexpected snapshot history page");
      checkNext(request, page);
      checkResources(namespace, page.resources);
      return page;
    };

  const tableReports = {
    async profile(owner: ResourceIdentity, opts?: RequestOptions) {
      const id = ref(owner);
      const profile = await catalog.getTableSnapshotProfile(id, opts);
      if (
        !matches({ ...id, kind: "TableSnapshot" }, profile.snapshotRef) ||
        profile.scope !== "FullSnapshot" ||
        !sha256.test(profile.manifestDigest)
      )
        throw new Error("Snapshot profile identity mismatch");
      return profile;
    },
    /** An explicit empty digest selects the failed build's owner-bound reports. */
    async conversionReport(
      owner: ResourceIdentity,
      opts: RequestOptions & { manifestDigest: string; reportIndex?: number },
    ) {
      const { manifestDigest, reportIndex = 0 } = opts;
      if (manifestDigest !== "" && !sha256.test(manifestDigest))
        throw new TypeError("Invalid manifest digest");
      uint(reportIndex, "reportIndex");
      const report = await catalog.getTableSnapshotConversionReport(
        { ...ref(owner), manifestDigest, reportIndex },
        opts,
      );
      if (
        report.manifestDigest !== manifestDigest ||
        !sha256.test(report.reportDigest) ||
        !report.reportJson ||
        reportIndex >= report.totalReports
      )
        throw new Error("Conversion report identity mismatch");
      return report;
    },
  };
  return { activities, history, tableReports };
}
