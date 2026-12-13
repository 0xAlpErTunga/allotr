// The x402 "bazaar" discovery extension (specs/extensions/bazaar.md in the x402 repository): a seller describes how to
// call a paid route (query parameters or request body, an example, the response) in the 402 response, so x402 catalogs
// can index it. The shape mirrors the official @x402/extensions `declareDiscoveryExtension` + `bazaarResourceServerExtension`
// output for a static HTTP route: `info` carries examples, `schema` (JSON Schema draft 2020-12) validates `info`, and the
// method is narrowed to the route's own method.
//
// A catalog learns about the route only when a facilitator that runs a discovery index sees a payment carrying this
// extension (clients echo `extensions` from the 402 into their payment). Declaring it is harmless otherwise.

export const BAZAAR_KEY = "bazaar";

const QUERY_METHODS = ["GET", "HEAD", "DELETE"] as const;
const BODY_METHODS = ["POST", "PUT", "PATCH"] as const;

export type QueryMethod = (typeof QUERY_METHODS)[number];
export type BodyMethod = (typeof BODY_METHODS)[number];

/** One query parameter. A required parameter needs an example: catalogs validate the example against the schema. */
export type DiscoveryParam = {
  description?: string;
  required?: boolean;
  type?: "string" | "number" | "integer" | "boolean";
  enum?: string[];
  example?: string | number | boolean;
};

export type DiscoveryConfig = {
  /** For GET / HEAD / DELETE routes. */
  query?: Record<string, DiscoveryParam>;
  /** For POST / PUT / PATCH routes: the body's type, an example and (recommended) its JSON Schema. */
  body?: { type: "json" | "form-data" | "text"; example: Record<string, unknown>; schema?: Record<string, unknown> };
  /** The response: an example (needed for the output part to be emitted) and optionally its JSON Schema. */
  output?: { example: unknown; schema?: Record<string, unknown>; type?: string };
};

/** Provider-level metadata on the 402's `resource` object (bazaar spec "Service Metadata on `resource`"). */
export type ServiceMetadata = { serviceName?: string; tags?: string[]; iconUrl?: string };

export type BazaarExtension = {
  info: { input: Record<string, unknown>; output?: { type: string; example: unknown } };
  schema: Record<string, unknown>;
};

const JSON_SCHEMA_2020 = "https://json-schema.org/draft/2020-12/schema";
// The extension travels in the PAYMENT-REQUIRED header (base64, ~4/3 larger) and back in the client's PAYMENT-SIGNATURE;
// common HTTP stacks cap all headers at 16 KB, so a declaration is kept well under that.
export const MAX_DISCOVERY_BYTES = 6 * 1024;
const PRINTABLE_ASCII = /^[\x20-\x7e]+$/;

const isQueryMethod = (m: string): m is QueryMethod => (QUERY_METHODS as readonly string[]).includes(m);
const isBodyMethod = (m: string): m is BodyMethod => (BODY_METHODS as readonly string[]).includes(m);

/** Builds the `extensions.bazaar` object for a route. Throws on a declaration catalogs would reject (call it at startup). */
export function bazaarExtension(method: string, d: DiscoveryConfig): BazaarExtension {
  const m = method.toUpperCase();
  const output = d.output
    ? {
        info: { type: d.output.type ?? "json", example: d.output.example },
        schema: {
          type: "object",
          properties: { type: { type: "string" }, example: { type: "object", ...(d.output.schema ?? {}) } },
          required: ["type"],
        },
      }
    : undefined;

  let input: Record<string, unknown>;
  let inputSchema: Record<string, unknown>;
  if (isQueryMethod(m)) {
    if (d.body) throw new Error(`discovery: a ${m} route takes query parameters, not a body`);
    const properties: Record<string, unknown> = {};
    const required: string[] = [];
    const examples: Record<string, unknown> = {};
    for (const [name, p] of Object.entries(d.query ?? {})) {
      if (!/^[A-Za-z0-9_.\-[\]]{1,64}$/.test(name)) throw new Error(`discovery: invalid query parameter name ${JSON.stringify(name)}`);
      const type = p.type ?? "string";
      if (p.example !== undefined) {
        const ok = type === "string" ? typeof p.example === "string"
          : type === "boolean" ? typeof p.example === "boolean"
          : typeof p.example === "number" && (type === "number" || Number.isInteger(p.example));
        if (!ok) throw new Error(`discovery: the example for ${name} isn't a ${type}`);
        if (p.enum && !p.enum.includes(String(p.example))) throw new Error(`discovery: the example for ${name} isn't one of its enum values`);
        examples[name] = p.example;
      }
      if (p.required) {
        if (p.example === undefined) throw new Error(`discovery: required query parameter ${name} needs an example`);
        required.push(name);
      }
      properties[name] = { type, ...(p.description ? { description: p.description } : {}), ...(p.enum ? { enum: p.enum } : {}) };
    }
    input = { type: "http", method: m, queryParams: examples };
    inputSchema = {
      type: "object",
      properties: {
        type: { type: "string", const: "http" },
        method: { type: "string", enum: [m] },
        queryParams: { type: "object", properties, ...(required.length ? { required } : {}) },
      },
      required: ["type", "method"],
      additionalProperties: false,
    };
  } else if (isBodyMethod(m)) {
    if (!d.body) throw new Error(`discovery: a ${m} route needs a body description`);
    if (d.query) throw new Error(`discovery: describe a ${m} route's input as its body`);
    input = { type: "http", method: m, bodyType: d.body.type, body: d.body.example };
    inputSchema = {
      type: "object",
      properties: {
        type: { type: "string", const: "http" },
        method: { type: "string", enum: [m] },
        bodyType: { type: "string", enum: ["json", "form-data", "text"] },
        body: d.body.schema ?? { properties: {} },
      },
      required: ["type", "method", "bodyType", "body"],
      additionalProperties: false,
    };
  } else {
    throw new Error(`discovery: method ${method} can't be described (GET, HEAD, DELETE, POST, PUT or PATCH)`);
  }

  const ext: BazaarExtension = {
    info: { input, ...(output ? { output: output.info } : {}) },
    schema: {
      $schema: JSON_SCHEMA_2020,
      type: "object",
      properties: { input: inputSchema, ...(output ? { output: output.schema } : {}) },
      required: ["input"],
    },
  };
  assertLocalRefs(ext.schema);
  const size = new TextEncoder().encode(JSON.stringify(ext)).length;
  if (size > MAX_DISCOVERY_BYTES) throw new Error(`discovery: the declaration is ${size} bytes, at most ${MAX_DISCOVERY_BYTES}`);
  return ext;
}

// Spec: `$ref` / `$id` must be same-document fragments ("#…"); catalogs refuse anything else.
function assertLocalRefs(v: unknown): void {
  if (Array.isArray(v)) return v.forEach(assertLocalRefs);
  if (typeof v !== "object" || v === null) return;
  for (const [k, x] of Object.entries(v)) {
    if ((k === "$ref" || k === "$id") && !(typeof x === "string" && x.startsWith("#")))
      throw new Error(`discovery: ${k} must be a same-document reference starting with "#"`);
    assertLocalRefs(x);
  }
}

/**
 * Checks service metadata against the spec's rules (catalogs drop a field that fails them) so a seller learns at startup,
 * not from a missing listing. serviceName / tags: printable ASCII, ≤ 32 characters, ≤ 5 tags without case-insensitive
 * duplicates; iconUrl: absolute http(s), no userinfo, not an IP literal or a loopback name.
 */
export function assertServiceMetadata(s: ServiceMetadata): void {
  const text = (v: string) => v.length > 0 && v.length <= 32 && PRINTABLE_ASCII.test(v);
  if (s.serviceName !== undefined && !text(s.serviceName)) throw new Error("serviceName must be 1-32 printable ASCII characters");
  if (s.tags !== undefined) {
    if (s.tags.length > 5) throw new Error("at most 5 tags");
    const seen = new Set<string>();
    for (const t of s.tags) {
      if (!text(t)) throw new Error(`tag ${JSON.stringify(t)} must be 1-32 printable ASCII characters`);
      if (seen.has(t.toLowerCase())) throw new Error(`tag ${JSON.stringify(t)} is repeated`);
      seen.add(t.toLowerCase());
    }
  }
  if (s.iconUrl !== undefined) {
    let u: URL;
    try {
      u = new URL(s.iconUrl);
    } catch {
      throw new Error("iconUrl must be an absolute URL");
    }
    const host = decodeURIComponent(u.hostname).toLowerCase().replace(/^\[|\]$/g, "");
    const bad = s.iconUrl.length > 2048 || (u.protocol !== "https:" && u.protocol !== "http:") || u.username !== "" || u.password !== ""
      || /^[0-9.]+$/.test(host) || host.includes(":") || /^0x[0-9a-f]+$/.test(host)
      || ["localhost", "localhost.localdomain", "ip6-localhost", "ip6-loopback"].includes(host);
    if (bad) throw new Error("iconUrl must be an http(s) URL on a public host name (no IP address, no localhost, no user:pass@)");
  }
}
