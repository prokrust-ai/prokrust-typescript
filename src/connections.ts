import type { JsonObject, JsonValue } from "@bufbuild/protobuf";
import { base64Decode } from "@bufbuild/protobuf/wire";
import type { Client } from "@connectrpc/connect";
import type { RequestOptions, ResourceIdentity } from "./index.js";
import { required, validateSpec } from "./spec.js";
import type {
  ConnectionType as RegisteredType,
  ProviderCatalogService,
  Resource,
} from "./v1alpha1.js";

type ConnectionIdentity = ResourceIdentity &
  Partial<Pick<Resource, "deletionTimestamp">>;
export type ConnectionType = Pick<RegisteredType, "apiVersion" | "kind">;
export type Selector = {
  schemaVersion: string;
  config: JsonObject | Uint8Array;
};
export type SourceEntry = {
  displayName: string;
  category: string;
  selectable: boolean;
  canBrowseChildren?: boolean;
  selector?: Selector;
};

const selectorLimit = 64 * 1024;
const specLimit = 256 * 1024;
export type BrowseOptions = RequestOptions & {
  parent?: Selector;
  pageSize?: number;
  pageToken?: Uint8Array;
};

export function registered(type: ConnectionType) {
  return {
    apiVersion: required(type?.apiVersion, "Connection API version"),
    kind: required(type?.kind, "Connection kind"),
  };
}

function objectFromBytes(bytes: Uint8Array): JsonObject {
  try {
    const value = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
    if (value && typeof value === "object" && !Array.isArray(value))
      return value;
  } catch {
    // Do not include provider configuration or credentials in errors.
  }
  throw new TypeError("Expected a UTF-8 JSON object");
}

function encode(value: JsonObject | Uint8Array, limit: number) {
  const bytes =
    value instanceof Uint8Array
      ? value
      : new TextEncoder().encode(JSON.stringify(validateSpec(value)));
  if (bytes.byteLength > limit)
    throw new RangeError("Connector JSON exceeds " + limit + " bytes");
  if (value instanceof Uint8Array) {
    // Validate the envelope but preserve the original bytes, including large numbers.
    objectFromBytes(value);
    return new Uint8Array(value);
  }
  return bytes;
}

function selector(value: Selector) {
  return {
    schemaVersion: required(value?.schemaVersion, "Selector schema version"),
    configJson: encode(value.config, selectorLimit),
  };
}

// The connector response carries canonicalJson. Control requests call it configJson.
function entry(value: JsonValue): SourceEntry {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid source entry");
  const {
    displayName = "",
    category = "",
    selectable = false,
    canBrowseChildren,
    selector,
  } = value;
  if (
    typeof displayName !== "string" ||
    typeof category !== "string" ||
    typeof selectable !== "boolean" ||
    (canBrowseChildren !== undefined && typeof canBrowseChildren !== "boolean")
  )
    throw new Error("Invalid source entry");
  const item: SourceEntry = {
    displayName,
    category,
    selectable,
    canBrowseChildren,
  };
  if (selector !== undefined) {
    if (
      !selector ||
      typeof selector !== "object" ||
      Array.isArray(selector) ||
      typeof selector.schemaVersion !== "string" ||
      !selector.schemaVersion.trim() ||
      typeof selector.canonicalJson !== "string"
    )
      throw new Error("Invalid source selector");
    const config = base64Decode(selector.canonicalJson);
    objectFromBytes(config);
    item.selector = { schemaVersion: selector.schemaVersion, config };
  }
  return item;
}

function size(value: number, max: number) {
  if (!Number.isInteger(value) || value < 0 || value > max)
    throw new RangeError("Page size must be an integer from 0 to " + max);
  return value;
}

export function connections(
  namespace: string,
  api: Client<typeof ProviderCatalogService>,
) {
  function identity(type: ConnectionType, resource: ConnectionIdentity) {
    if (resource.deletionTimestamp)
      throw new Error("Connection is being deleted");
    if (resource.namespace !== namespace)
      throw new Error("Connection belongs to a different namespace");
    return {
      type: registered(type),
      name: required(resource.name, "Connection name"),
      uid: required(resource.uid, "Connection UID"),
    };
  }

  function checked(resource: Resource, name: string) {
    if (
      resource.namespace !== namespace ||
      !resource.uid.trim() ||
      !name.trim() ||
      resource.name !== name
    )
      throw new Error("Unexpected connection identity");
    return resource;
  }

  return {
    async create(
      type: ConnectionType,
      name: string,
      spec: JsonObject | Uint8Array,
      opts?: RequestOptions,
    ) {
      required(name, "Connection name");
      const result = await api.createSourceConnection(
        {
          namespace,
          name,
          type: registered(type),
          specJson: encode(spec, specLimit),
        },
        opts,
      );
      return checked(result, name);
    },

    async get(type: ConnectionType, name: string, opts?: RequestOptions) {
      required(name, "Connection name");
      return checked(
        await api.getSourceConnection(
          { namespace, name, type: registered(type) },
          opts,
        ),
        name,
      );
    },

    async *list(
      type: ConnectionType,
      opts: RequestOptions & { pageSize?: number } = {},
    ): AsyncGenerator<Resource> {
      const pageSize = size(opts.pageSize ?? 0, 12);
      const selected = registered(type);
      const seen = new Set<string>();
      let continueToken = "";
      do {
        const page = await api.listSourceConnections(
          {
            namespace,
            type: selected,
            pageSize,
            continueToken,
          },
          opts,
        );
        continueToken = page.continueToken;
        if (Buffer.byteLength(continueToken) > 4096)
          throw new RangeError("Connection continuation exceeds 4096 bytes");
        if (continueToken && seen.has(continueToken))
          throw new Error("Repeated connection page token");
        seen.add(continueToken);
        for (const item of page.connections) yield checked(item, item.name);
      } while (continueToken);
    },

    async probe(
      type: ConnectionType,
      resource: ConnectionIdentity,
      opts?: RequestOptions,
    ) {
      return api.probeSourceConnection(
        { namespace, connection: identity(type, resource) },
        opts,
      );
    },

    /** One provider page. Reuse the same connection, parent and size for the next token. */
    async browse(
      type: ConnectionType,
      resource: ConnectionIdentity,
      opts: BrowseOptions = {},
    ) {
      const { parent, pageToken, pageSize = 0, ...call } = opts;
      if (pageToken !== undefined && !(pageToken instanceof Uint8Array))
        throw new TypeError("Page token must be bytes");
      if (pageToken && pageToken.length > selectorLimit)
        throw new RangeError("Page token exceeds 64 KiB");
      const { responseJson } = await api.browseConnectorSources(
        {
          namespace,
          connection: identity(type, resource),
          parent: parent === undefined ? undefined : selector(parent),
          pageSize: size(pageSize, 1000),
          pageToken,
        },
        call,
      );
      const { entries = [], nextPageToken: token } =
        objectFromBytes(responseJson);
      if (!Array.isArray(entries)) throw new Error("Invalid source entries");
      if (token !== undefined && typeof token !== "string")
        throw new Error("Invalid browse page token");
      const nextPageToken = base64Decode(token ?? "");
      if (nextPageToken.length > selectorLimit)
        throw new RangeError("Page token exceeds 64 KiB");
      if (
        nextPageToken.length &&
        pageToken &&
        Buffer.from(nextPageToken).equals(pageToken)
      )
        throw new Error("Repeated browse page token");
      return { responseJson, entries: entries.map(entry), nextPageToken };
    },

    async inspect(
      type: ConnectionType,
      resource: ConnectionIdentity,
      source: Selector,
      opts?: RequestOptions,
    ) {
      return api.inspectConnectorSource(
        {
          namespace,
          connection: identity(type, resource),
          selector: selector(source),
        },
        opts,
      );
    },
  };
}
