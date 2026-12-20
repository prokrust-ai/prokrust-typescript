import { createHash } from "node:crypto";
import type { Client } from "@connectrpc/connect";
import { uint, uint64 } from "./pages.js";
import { required } from "./spec.js";
import {
  WatchEventType,
  type CatalogService,
  type LogTarget,
  type Resource,
  type WatchResourceResponse,
} from "./v1alpha1.js";
import type {
  PublishedFile,
  RequestOptions,
  ResourceIdentity,
} from "./index.js";

type Catalog = Client<typeof CatalogService>;
export type WatchEvent = WatchResourceResponse & { resource: Resource };
export type LogOptions = RequestOptions & {
  tailLines?: number;
  follow?: boolean;
};

const maxFileBytes = 16n * 1024n * 1024n;
export const sha256 = /^sha256:[0-9a-f]{64}$/;

export function duration(value: number) {
  if (!Number.isSafeInteger(value) || value < 1 || value > 2147483647)
    throw new RangeError(
      "Duration must be a positive 32-bit integer in milliseconds",
    );
  return value;
}

// A consumer can break out early or reject a message. Explicitly cancel the HTTP
// request in either case. Connect parses the envelopes and requires a clean end.
async function* read<T>(
  open: (options: RequestOptions) => AsyncIterable<T>,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): AsyncGenerator<T> {
  const stop = new AbortController();
  const active = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
  active.throwIfAborted();
  try {
    for await (const message of open({
      signal: active,
      timeoutMs: duration(timeoutMs),
    })) {
      active.throwIfAborted();
      yield message;
    }
    active.throwIfAborted();
  } finally {
    stop.abort();
  }
}

export function streamMethods(
  namespace: string,
  ref: (owner: ResourceIdentity) => ResourceIdentity,
  defaultTimeout?: number,
) {
  const streamTimeout = defaultTimeout ?? 16 * 60_000;
  function watch(method: Catalog["watchSnapshotBuild"]) {
    return async function* (
      owner: ResourceIdentity | string,
      options: RequestOptions = {},
    ): AsyncGenerator<WatchEvent> {
      const id =
        typeof owner === "string"
          ? { namespace, name: required(owner, "Resource name"), uid: "" }
          : ref(owner);
      let initial = true;
      let deleted = false;
      for await (const event of read(
        (o) => method(id, o),
        options.signal,
        options.timeoutMs ?? streamTimeout,
      )) {
        const { resource, type } = event;
        if (
          !resource ||
          resource.namespace !== namespace ||
          resource.name !== id.name ||
          !resource.uid.trim() ||
          (id.uid && resource.uid !== id.uid)
        )
          throw new Error("Watch resource identity changed");
        if (
          deleted ||
          (initial
            ? type !== WatchEventType.SNAPSHOT
            : type !== WatchEventType.MODIFIED &&
              type !== WatchEventType.DELETED)
        )
          throw new Error("Unexpected watch event sequence");
        id.uid = resource.uid;
        initial = false;
        deleted = type === WatchEventType.DELETED;
        yield { ...event, resource };
      }
      if (initial) throw new Error("Watch ended without a snapshot");
    };
  }

  function logging(
    list: Catalog["listSnapshotBuildLogTargets"],
    stream: Catalog["streamSnapshotBuildLogs"],
  ) {
    return {
      async logTargets(owner: ResourceIdentity, opts?: RequestOptions) {
        const { targets } = await list(ref(owner), opts);
        for (const t of targets) {
          required(t.podName, "Log pod");
          required(t.container, "Log container");
        }
        return targets;
      },
      async *logs(
        owner: ResourceIdentity,
        target: Pick<LogTarget, "podName" | "container">,
        opts: LogOptions = {},
      ) {
        const {
          tailLines = 0,
          follow = false,
          signal,
          timeoutMs = streamTimeout,
        } = opts;
        if (!Number.isInteger(tailLines) || tailLines < 0 || tailLines > 10_000)
          throw new RangeError("tailLines must be an integer from 0 to 10000");
        if (typeof follow !== "boolean")
          throw new TypeError("follow must be a boolean");
        const podName = required(target.podName, "Log pod");
        const container = required(target.container, "Log container");
        const request = {
          ...ref(owner),
          podName,
          container,
          tailLines: BigInt(tailLines),
          follow,
        };
        for await (const line of read(
          (o) => stream(request, o),
          signal,
          timeoutMs,
        )) {
          if (line.podName !== podName || line.container !== container)
            throw new Error("Log target changed");
          yield line;
        }
      },
    };
  }

  function artifacts(
    list: Catalog["listTableSnapshotFiles"],
    stream: Catalog["downloadTableSnapshotFile"],
    preview: Catalog["previewTableSnapshot"],
  ) {
    return {
      preview: async (
        owner: ResourceIdentity,
        entry: PublishedFile,
        opts: RequestOptions & {
          rowLimit?: number;
          rowOffset?: bigint;
          maxBytes?: number;
        } = {},
      ) => {
        const {
          manifestDigest,
          file: { index, digest },
        } = entry;
        const rowOffset = uint64(opts.rowOffset ?? 0n, "rowOffset");
        required(manifestDigest, "Manifest digest");
        const result = await preview(
          {
            ...ref(owner),
            manifestDigest,
            fileIndex: uint(index, "fileIndex"),
            rowLimit: uint(opts.rowLimit ?? 5, "rowLimit", 100),
            rowOffset,
            maxBytes: uint(opts.maxBytes ?? 0, "maxBytes", 1048576),
          },
          opts,
        );
        if (
          result.manifestDigest !== manifestDigest ||
          result.file?.index !== index ||
          (digest && result.file.digest !== digest)
        )
          throw new Error("Preview identity mismatch");
        if (result.hasMore && result.nextRowOffset <= rowOffset)
          throw new Error("Preview offset did not advance");
        return result;
      },
      async *files(
        owner: ResourceIdentity,
        opts: RequestOptions & { pageSize?: number } = {},
      ): AsyncGenerator<PublishedFile> {
        const id = ref(owner);
        const pageSize = opts.pageSize ?? 0;
        if (!Number.isInteger(pageSize) || pageSize < 0 || pageSize > 100)
          throw new RangeError(
            "File page size must be an integer from 0 to 100",
          );
        let offset = 0,
          digest = "";
        for (;;) {
          const page = await list({ ...id, offset, pageSize }, opts);
          if (
            !page.manifestDigest ||
            (digest && digest !== page.manifestDigest)
          )
            throw new Error("Missing or changed manifest");
          digest = page.manifestDigest;
          if (page.hasMore && page.nextOffset <= offset)
            throw new Error("File offset did not advance");
          for (const file of page.files) yield { manifestDigest: digest, file };
          if (!page.hasMore) break;
          offset = page.nextOffset;
        }
      },
      async download(
        owner: ResourceIdentity,
        entry: PublishedFile,
        opts: RequestOptions = {},
      ): Promise<Uint8Array> {
        const {
          manifestDigest,
          file: { index, filename, mediaType, digest, sizeBytes },
        } = entry;
        const request = { ...ref(owner), manifestDigest, fileIndex: index };
        if (
          !sha256.test(manifestDigest) ||
          !sha256.test(digest) ||
          !Number.isInteger(index) ||
          index < 0 ||
          index > 0xffffffff
        )
          throw new Error(
            "Expected a manifest, SHA-256 digest and file index from a listing",
          );
        if (
          typeof sizeBytes !== "bigint" ||
          sizeBytes < 0n ||
          sizeBytes > maxFileBytes
        )
          throw new RangeError("Expected a file size of 0 to 16 MiB");
        const bytes = new Uint8Array(Number(sizeBytes));
        let offset = 0;
        let received = false;
        for await (const chunk of read(
          (o) => stream(request, o),
          opts.signal,
          opts.timeoutMs ?? defaultTimeout ?? 5 * 60_000,
        )) {
          const { file, data } = chunk;
          if (
            chunk.manifestDigest !== manifestDigest ||
            file?.index !== index ||
            file.sizeBytes !== sizeBytes ||
            file.digest !== digest ||
            file.filename !== filename ||
            file.mediaType !== mediaType
          )
            throw new Error("Download file identity changed");
          if (
            chunk.offset !== BigInt(offset) ||
            data.length > 64 * 1024 ||
            offset + data.length > bytes.length ||
            (!data.length && (sizeBytes !== 0n || received))
          )
            throw new Error("Invalid download offset or chunk size");
          bytes.set(data, offset);
          offset += data.length;
          received = true;
        }
        if (!received || offset !== bytes.length)
          throw new Error("Incomplete file download");
        if (
          "sha256:" + createHash("sha256").update(bytes).digest("hex") !==
          digest
        )
          throw new Error("Download checksum mismatch");
        return bytes;
      },
    };
  }
  return { watch, logging, artifacts };
}
