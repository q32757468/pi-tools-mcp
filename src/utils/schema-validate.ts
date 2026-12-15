import type { TSchema } from "typebox";
import { Compile, type Validator } from "typebox/compile";

const validatorCache = new WeakMap<object, Validator>();

function getValidator(schema: TSchema): Validator {
  let validator = validatorCache.get(schema);
  if (!validator) {
    validator = Compile(schema);
    validatorCache.set(schema, validator);
  }
  return validator;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function schemaAcceptsNull(propSchema: unknown): boolean {
  if (!isPlainObject(propSchema)) return false;
  if (propSchema.type === "null") return true;
  if (Array.isArray(propSchema.type) && propSchema.type.includes("null")) return true;
  if (Array.isArray(propSchema.anyOf)) return propSchema.anyOf.some(schemaAcceptsNull);
  if (Array.isArray(propSchema.oneOf)) return propSchema.oneOf.some(schemaAcceptsNull);
  return false;
}

function expectedTypes(propSchema: unknown): Set<string> {
  const types = new Set<string>();
  if (!isPlainObject(propSchema)) return types;
  if (typeof propSchema.type === "string") {
    types.add(propSchema.type);
  } else if (Array.isArray(propSchema.type)) {
    for (const item of propSchema.type) {
      if (typeof item === "string") types.add(item);
    }
  }
  for (const key of ["anyOf", "oneOf"] as const) {
    if (Array.isArray(propSchema[key])) {
      for (const variant of propSchema[key]) {
        for (const t of expectedTypes(variant)) {
          types.add(t);
        }
      }
    }
  }
  return types;
}

function coerceValue(value: unknown, propSchema: unknown): unknown {
  if (!isPlainObject(propSchema)) {
    return value;
  }

  const types = expectedTypes(propSchema);

  if (typeof value === "string") {
    const trimmed = value.trim();
    if ((types.has("number") || types.has("integer")) && trimmed.length > 0) {
      const num = Number(trimmed);
      if (Number.isFinite(num) && (types.has("number") || Number.isInteger(num))) {
        return num;
      }
    }
    if (types.has("boolean")) {
      if (trimmed === "true") return true;
      if (trimmed === "false") return false;
    }
  }

  if (types.has("array") && !Array.isArray(value) && value !== undefined && value !== null) {
    const itemSchema = propSchema.items;
    return [coerceValue(value, itemSchema)];
  }

  if (Array.isArray(value) && propSchema.items !== undefined) {
    return value.map((item) => coerceValue(item, propSchema.items));
  }

  if (isPlainObject(value) && isPlainObject(propSchema.properties)) {
    return coerceObjectArgs(value, propSchema);
  }

  return value;
}

function coerceObjectArgs(rawArgs: Record<string, unknown>, schemaObj: Record<string, unknown>): Record<string, unknown> {
  const props = isPlainObject(schemaObj.properties) ? schemaObj.properties : {};
  const required = new Set(Array.isArray(schemaObj.required) ? schemaObj.required.filter((x): x is string => typeof x === "string") : []);
  const result: Record<string, unknown> = {};

  for (const [key, rawVal] of Object.entries(rawArgs)) {
    const propSchema = props[key];
    // Drop explicit null on optional fields that do not explicitly accept null.
    if (rawVal === null && !required.has(key) && !schemaAcceptsNull(propSchema)) {
      continue;
    }
    result[key] = propSchema ? coerceValue(rawVal, propSchema) : rawVal;
  }
  return result;
}

function formatErrorPath(instancePath: string, missingProp?: string): string {
  const base = instancePath.replace(/^\//, "").replace(/\//g, ".");
  if (missingProp) {
    return base ? `${base}.${missingProp}` : missingProp;
  }
  return base || "arguments";
}

/**
 * Coerce loose argument types (matching Pi's tool validation behavior) and validate
 * tool arguments against a TypeBox or plain JSON Schema.
 */
export function validateToolArguments<T = Record<string, unknown>>(
  tool: { name: string; parameters: TSchema },
  rawArgs: unknown,
): T {
  const baseArgs = isPlainObject(rawArgs) ? rawArgs : {};
  const schemaObj = tool.parameters as unknown as Record<string, unknown>;
  const coerced = isPlainObject(schemaObj) ? coerceObjectArgs(baseArgs, schemaObj) : baseArgs;

  const validator = getValidator(tool.parameters);
  if (validator.Check(coerced)) {
    return coerced as T;
  }

  const errors = validator.Errors(coerced);
  const formatted = errors
    .slice(0, 6)
    .map((err) => {
      const params = err.params as { requiredProperties?: string[] } | undefined;
      if (err.keyword === "required" && params?.requiredProperties?.[0]) {
        return `- ${formatErrorPath(err.instancePath, params.requiredProperties[0])}: missing required property`;
      }
      return `- ${formatErrorPath(err.instancePath)}: ${err.message}`;
    })
    .join("\n");

  throw new Error(`Invalid arguments for tool "${tool.name}":\n${formatted || "Schema validation failed"}`);
}
