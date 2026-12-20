"""Shared traversal and JSON Schema projection for the checked-in public API models."""
from pathlib import Path
import copy
import json
import re

SOURCE = json.loads(Path(__file__).with_name("models.json").read_text())
CONNECTIONS = SOURCE["connections"]
MODELS = SOURCE["models"]
# Retry requests accept either requests or limits, unlike full CRD resources.
MODELS["RetryResources"] = {
    "type": "object",
    "properties": {
        k: {"type": "object", "additionalProperties": {"type": "string"}}
        for k in ("limits", "requests")
    },
}


def validation_schema(node):
    """Project structural constraints. The API server still evaluates admission and CEL."""
    if isinstance(node, list):
        return [validation_schema(v) for v in node]
    if not isinstance(node, dict):
        return node
    schema = {}
    for key, value in node.items():
        if key == "properties":
            schema[key] = {k: validation_schema(v) for k, v in value.items()}
        elif key not in ("description", "default", "nullable", "format") and not key.startswith("x-kubernetes-"):
            schema[key] = validation_schema(value)
    if node.get("type") == "object" and "properties" in node:
        schema.setdefault("additionalProperties", False)
    if node.get("type") == "integer":
        fmt = node.get("format", "")
        lower, upper = -(2**53 - 1), 2**53 - 1
        if fmt.startswith("uint"):
            lower, upper = 0, min(upper, 2 ** int(fmt[4:]) - 1)
        elif fmt == "int32":
            lower, upper = -(2**31), 2**31 - 1
        schema["minimum"] = max(lower, node.get("minimum", lower))
        schema["maximum"] = min(upper, node.get("maximum", upper))
    if node.get("nullable"):
        schema["type"] = [schema["type"], "null"]
        if "enum" in schema:
            schema["enum"].append(None)
    return schema


def schemas():
    out = {name: validation_schema(node) for name, node in MODELS.items()}
    table = out["TableSpec"]["properties"]
    # The Table CRD deliberately leaves selector.config open. Bind it using the
    # connection identity, including providers with identical selector shapes.
    variants = []
    for kind, desc in CONNECTIONS.items():
        item = copy.deepcopy(table["source"])
        conn = item["properties"]["connectionRef"]["properties"]
        conn["apiVersion"]["const"] = desc["apiVersion"]
        conn["kind"]["const"] = kind
        selector = item["properties"]["selector"]["properties"]
        selector["schemaVersion"]["const"] = desc["schemaVersion"]
        selector["config"].update(out[desc["selector"]])
        variants.append(item)
    table["source"] = {"oneOf": variants}
    return out


def pascal(value):
    return "".join(w[0].upper() + w[1:] for w in re.split("[^A-Za-z0-9]+", value) if w)


def nested(parent, field):
    """Share names only for equivalent shapes with the same domain meaning."""
    if field in ("resources", "tableResources", "graphResources", "predictorResources",
                 "schedulerResources", "probeResources", "resourceOverrides"):
        return "ResourceRequirements"
    if field.endswith("PlacementTemplateRef") or field == "placementTemplateRef":
        return "PlacementTemplateRef"
    if field in ("graphSnapshotSource", "modelSource"):
        return pascal(field)
    if parent in ("TrainingRun", "TrainingStudyTemplate") and field in ("model", "split"):
        return "Training" + pascal(field)
    return parent + pascal(field)


def comment(node):
    return " ".join(node.get("description", "").split()).replace("*/", "* /")
