import type { RequestOptions } from "./index.js";
import type { Resource } from "./v1alpha1.js";

export type PageOptions = RequestOptions & {
  pageSize?: number;
  pageToken?: string;
};

export function uint(value: number, field: string, max = 0xffffffff) {
  if (!Number.isInteger(value) || value < 0 || value > max)
    throw new RangeError(`${field} must be an integer from 0 to ${max}`);
  return value;
}

export function uint64(value: bigint, field: string) {
  if (typeof value !== "bigint" || value < 0n || value > 0xffffffffffffffffn)
    throw new RangeError(`${field} must be an unsigned 64-bit bigint`);
  return value;
}

export function pageRequest(options: PageOptions, max: number) {
  if (Buffer.byteLength(options.pageToken ?? "") > 2048)
    throw new RangeError("Page token exceeds 2048 bytes");
  return {
    pageSize: uint(options.pageSize ?? 0, "pageSize", max),
    pageToken: options.pageToken ?? "",
  };
}

export function checkNext(
  page: PageOptions,
  result: { nextPageToken: string },
) {
  if (result.nextPageToken && result.nextPageToken === page.pageToken)
    throw new Error("Repeated page token");
}

export function checkResources(namespace: string, resources: Resource[]) {
  for (const resource of resources) {
    if (
      resource.namespace !== namespace ||
      !resource.name.trim() ||
      !resource.uid.trim()
    )
      throw new Error("Unexpected resource identity on page");
  }
}
