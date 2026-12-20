import type { JsonObject, JsonValue } from "@bufbuild/protobuf";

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
