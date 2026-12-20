import type { Client as RpcClient } from "@connectrpc/connect";
import { LicenseReportScope, type LicensingService } from "./v1alpha1.js";
import type { RequestOptions } from "./index.js";
import { checkNext, pageRequest, type PageOptions } from "./pages.js";

export type LicenseOptions = RequestOptions & {
  scope: LicenseReportScope.NAMESPACE | LicenseReportScope.INSTALLATION;
};

export function licensing(
  namespace: string,
  service: RpcClient<typeof LicensingService>,
) {
  const { NAMESPACE, INSTALLATION } = LicenseReportScope;
  function target({ scope }: LicenseOptions) {
    if (scope !== NAMESPACE && scope !== INSTALLATION)
      throw new TypeError("Expected namespace or installation license scope");
    return { scope, namespace: scope === NAMESPACE ? namespace : "" };
  }

  function check(
    request: ReturnType<typeof target>,
    frame: {
      scope: LicenseReportScope;
      namespace: string;
      snapshotId: string;
    },
  ) {
    if (
      frame.scope !== request.scope ||
      frame.namespace !== request.namespace ||
      !frame.snapshotId.trim()
    )
      throw new Error("Unexpected license report scope or snapshot");
  }

  return {
    /** Installation administrator read. The response may contain a DNS challenge. */
    async activation(
      opts: RequestOptions & { scope: LicenseReportScope.INSTALLATION },
    ) {
      if (opts.scope !== INSTALLATION)
        throw new TypeError("License activation requires installation scope");
      const result = await service.getLicenseActivation({}, opts);
      if (!result.uid.trim() || !result.resourceVersion.trim())
        throw new Error("Missing license activation identity");
      return result;
    },
    async status(opts: LicenseOptions) {
      const request = target(opts);
      const { status } = await service.getLicenseStatus(request, opts);
      if (!status) throw new Error("Missing license status");
      check(request, status);
      return status;
    },
    async workloads(
      opts: LicenseOptions & PageOptions & { expectedSnapshotId?: string },
    ) {
      const request = {
        ...target(opts),
        ...pageRequest(opts, 500),
        expectedSnapshotId: opts.expectedSnapshotId,
      };
      if (Buffer.byteLength(request.expectedSnapshotId ?? "") > 128)
        throw new RangeError("License snapshot ID too long");
      const page = await service.listLicenseWorkloads(request, opts);
      check(request, page);
      if (
        request.expectedSnapshotId &&
        page.snapshotId !== request.expectedSnapshotId
      )
        throw new Error("License report snapshot changed");
      if (
        request.scope === NAMESPACE &&
        page.workloads.some((w) => w.namespace !== namespace)
      )
        throw new Error("Unexpected license workload namespace");
      checkNext(request, page);
      return page;
    },
  };
}
