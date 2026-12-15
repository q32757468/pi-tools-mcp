import { Type, type Static, type TSchema } from "typebox";

export { Type, type Static, type TSchema };

/** Build a provider-compatible string enum JSON Schema (`{ type: "string", enum: [...] }`). */
export function StringEnum<const T extends readonly string[]>(
  values: T,
  options?: { description?: string; default?: T[number] },
): TSchema {
  return Type.Unsafe<T[number]>({
    type: "string",
    enum: [...values],
    ...(options?.description !== undefined ? { description: options.description } : {}),
    ...(options?.default !== undefined ? { default: options.default } : {}),
  });
}
