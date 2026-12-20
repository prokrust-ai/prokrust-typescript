import type { JsonObject, JsonValue } from "@bufbuild/protobuf";
import { Ajv2020 } from "ajv/dist/2020.js";
import { schemas } from "./models/schemas.js";
import type { ModelMap, SpecName } from "./models/types.js";
import type { Resource } from "./v1alpha1.js";

const validator = new Ajv2020({ strict: false, ownProperties: true });

export function required(value: string, field: string) {
  if (typeof value !== "string" || !value.trim())
    throw new TypeError(field + " is required");
  return value;
}

export function validateSpec(value: JsonObject) {
  if (!value || Array.isArray(value) || typeof value !== "object")
    throw new TypeError("Spec must be a JSON object");
  validate(value);
  return value;
}

function validate(value: JsonValue): void {
  if (
    typeof value === "number" &&
    (!Number.isFinite(value) ||
      (Number.isInteger(value) && !Number.isSafeInteger(value)))
  )
    throw new RangeError("Spec contains a non-finite or unsafe number");
  if (value !== null && typeof value === "object") {
    if (
      !Array.isArray(value) &&
      Object.getPrototypeOf(value) !== Object.prototype &&
      Object.getPrototypeOf(value) !== null
    )
      throw new TypeError("Spec must contain plain JSON objects");
    for (const item of Object.values(value)) validate(item);
  } else if (
    value !== null &&
    !["string", "number", "boolean"].includes(typeof value)
  ) {
    throw new TypeError("Spec must contain JSON values");
  }
}

// Validate on both read and write. A newer server field must never disappear
// silently when an application reads, edits and replaces a complete spec.
export function checkedModel<K extends keyof ModelMap>(
  name: K,
  value: unknown,
): ModelMap[K] {
  validateSpec(value as JsonObject);
  if (!Object.hasOwn(schemas, name)) throw new TypeError("Unknown model");
  const check = validator.compile(schemas[name]);
  if (!check(value)) {
    const problem = check.errors?.[0];
    // Avoid echoing configuration values or secrets.
    throw new TypeError(
      "Invalid " +
        name +
        " at " +
        (problem?.instancePath || "/") +
        " (" +
        problem?.keyword +
        ")",
    );
  }
  return value as ModelMap[K];
}

/** Decode and validate a detached copy before editing a resource. */
export function readSpec<K extends SpecName>(
  name: K,
  resource: Pick<Resource, "spec">,
): ModelMap[K] {
  return structuredClone(checkedModel(name, resource.spec));
}
