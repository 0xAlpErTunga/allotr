// A tiny JSON Schema checker for tests: just the keywords our discovery declarations use (type, const, enum, properties,
// required, additionalProperties, items). Catalogs validate `info` against `schema` with a full validator; this proves
// our declarations would pass that for the keywords we emit. Returns the list of problems (empty = valid).

type Schema = Record<string, unknown>;

export function validate(value: unknown, schema: Schema, path = "$"): string[] {
  const errors: string[] = [];
  const type = schema.type as string | undefined;
  if (type) {
    const ok = type === "object" ? typeof value === "object" && value !== null && !Array.isArray(value)
      : type === "array" ? Array.isArray(value)
      : type === "integer" ? Number.isInteger(value)
      : typeof value === type;
    if (!ok) return [`${path}: not a ${type}`];
  }
  if ("const" in schema && value !== schema.const) errors.push(`${path}: not ${JSON.stringify(schema.const)}`);
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) errors.push(`${path}: not one of ${JSON.stringify(schema.enum)}`);
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const props = (schema.properties ?? {}) as Record<string, Schema>;
    for (const r of (schema.required ?? []) as string[]) if (!(r in obj)) errors.push(`${path}.${r}: required`);
    for (const [k, v] of Object.entries(obj)) {
      if (props[k]) errors.push(...validate(v, props[k], `${path}.${k}`));
      else if (schema.additionalProperties === false) errors.push(`${path}.${k}: not allowed`);
    }
  }
  if (Array.isArray(value) && schema.items) value.forEach((v, i) => errors.push(...validate(v, schema.items as Schema, `${path}[${i}]`)));
  return errors;
}
