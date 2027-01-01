// The facilitator's discovery index (x402 "bazaar" extension, specs/extensions/bazaar.md "Facilitator Behavior").
//
// What it is for: sellers who settle through this facilitator become findable by agents. A paid route enters the index when
//   1. a payment for it SETTLED through a seller's API key and carried the bazaar extension (the seller declared discovery), and
//   2. the route itself, asked without a payment, answers 402 asking for payment to one of that account's payTo addresses.
//
// Step 2 is the trust boundary. The `resource` and `extensions` in a payment are echoed by the BUYER, so nothing from the
// payment is published: it only names the URL to look at. Everything in the listing (price, payTo, description, service
// name, tags, input and output description) is read from the route's own 402 response, and the probe request carries
// nothing the buyer wrote (GET without a query string, POST with an empty JSON body). Only GET and POST routes are indexed
// (what agents can pay), over https on a public host name. A dynamic route is listed once, under the route template the
// seller's 402 declares (`/users/:id`), never under a template a buyer sent.
//
// Listed routes are probed again once a day; three failed probes in a row take a route off the list until another payment
// brings it back, and so do 30 days without a settled payment. A payment through one account's key can't take over a route
// that is listed for another account. A seller can hide one route or all of them in the panel.

import { isIP } from "node:net";
import { createContext, Script } from "node:vm";
import { Ajv2020 } from "ajv/dist/2020.js";
import { capMap, GATEWAY_NAME, isUnlistable, type FacilitatorRequest, type NetworkInfo } from "@allotrxyz/shared";
import { createSafeFetch } from "@allotrxyz/shared/net";
import type { DiscoveryRow, DiscoveryStore, Listing, Quality } from "./store.ts";

export { DiscoveryStore, DISCOVERY_SCHEMA_VERSION, PUBLIC_DAYS, type DiscoveryRow, type DiscoveryState, type Listing } from "./store.ts";

export const BAZAAR = "bazaar";
export const MAX_EXTENSION_BYTES = 8 * 1024;
export const MAX_RESOURCE_URL = 300;
export const MAX_ROUTES_PER_ACCOUNT = 200;
const PROBE_EVERY = 86_400; // a listed route is looked at again once a day
const RETRY_AFTER = [3600, 6 * 3600, 86_400]; // after the 1st, 2nd, 3rd failed probe in a row
const GIVE_UP_AFTER = 3;
const SLOW_PAUSE_S = 60;
const MAX_SLOW = 10_000;
const PRINTABLE_ASCII = /^[\x20-\x7e]+$/;
const PLAIN_URL = /^https:\/\/[A-Za-z0-9\-._~:/%+,@]+$/; // no query, no fragment, nothing a listing could smuggle text in

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

// ---------- validation helpers (spec rules; soft-drop for metadata)

/** `routeTemplate` rules from the spec: starts with "/", safe path characters, no ".." and no "://" (after percent-decoding). */
export function isValidRouteTemplate(v: unknown): v is string {
  if (typeof v !== "string" || !v.startsWith("/") || !/^\/[a-zA-Z0-9_/:.\-~%]+$/.test(v)) return false;
  let decoded: string;
  try {
    decoded = decodeURIComponent(v);
  } catch {
    return false;
  }
  return !decoded.includes("..") && !decoded.includes("://");
}

/** Service metadata as the spec's soft-drop rules leave it (a field that breaks its rule is dropped, the rest stays). */
export function sanitizeServiceMetadata(r: unknown): { serviceName?: string; tags?: string[]; iconUrl?: string } {
  if (!isObj(r)) return {};
  const text = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 32 && PRINTABLE_ASCII.test(v);
  const out: { serviceName?: string; tags?: string[]; iconUrl?: string } = {};
  if (text(r.serviceName)) out.serviceName = r.serviceName;
  if (Array.isArray(r.tags)) {
    const seen = new Set<string>();
    const tags: string[] = [];
    for (const t of r.tags) {
      if (!text(t) || seen.has(t.toLowerCase())) continue;
      seen.add(t.toLowerCase());
      tags.push(t);
      if (tags.length === 5) break;
    }
    if (tags.length) out.tags = tags;
  }
  if (typeof r.iconUrl === "string" && r.iconUrl.length <= 2048 && !/[\x00-\x1f\x7f]/.test(r.iconUrl)) {
    try {
      const u = new URL(r.iconUrl);
      const host = decodeURIComponent(u.hostname).toLowerCase().replace(/^\[|\]$/g, "");
      const bad = (u.protocol !== "https:" && u.protocol !== "http:") || u.username !== "" || u.password !== "" || isIP(host) !== 0
        || /^[0-9.]+$/.test(host) || host.includes(":") || /^0x[0-9a-f]+$/.test(host)
        || ["localhost", "localhost.localdomain", "ip6-localhost", "ip6-loopback"].includes(host);
      if (!bad) out.iconUrl = u.href;
    } catch {
      // not a URL: dropped
    }
  }
  return out;
}

// A copy of a JSON Schema that is safe to compile and run: `$id` / `$schema` removed (no registry effects, any draft marker
// accepted), regular expressions removed (`pattern`, `patternProperties`: a regex written by a stranger must not run on our
// CPU), references only inside the document and only a few of them (a chain of schemas that each reference the next one twice
// doubles the work per level). Returns a reason instead when the schema breaks one of these.
const MAX_REFS = 16;
function compilable(schema: unknown): { schema: unknown } | { problem: string } {
  let problem: string | undefined;
  let refs = 0;
  const MAPS = new Set(["properties", "$defs", "definitions", "dependentSchemas"]);
  const walk = (node: unknown, names: boolean, depth: number): unknown => {
    if (depth > 40) {
      problem = "the schema is nested too deeply";
      return undefined;
    }
    if (Array.isArray(node)) return node.map((x) => walk(x, false, depth + 1));
    if (!isObj(node)) return node;
    const out: Obj = {};
    for (const [k, v] of Object.entries(node)) {
      if (!names) {
        if (k === "$id" || k === "$schema" || k === "$anchor" || k === "$dynamicAnchor" || k === "pattern" || k === "patternProperties") continue;
        if (k === "$dynamicRef" || k === "$recursiveRef") problem = `${k} isn't supported`;
        if (k === "$ref") {
          if (typeof v !== "string" || !v.startsWith("#")) problem = '$ref must be a same-document reference starting with "#"';
          else if (++refs > MAX_REFS) problem = `at most ${MAX_REFS} $ref in a schema`;
        }
      }
      out[k] = walk(v, !names && MAPS.has(k), depth + 1);
    }
    return out;
  };
  const copy = walk(schema, false, 0);
  return problem ? { problem } : { schema: copy };
}

// How often a check of `info` against `schema` would apply a part of the schema to a part of the info, at most: every part counts once for
// each value at its depth, a reference as often as it is followed.
const MAX_STEPS = 100_000;
const DEEPER = new Set(["properties", "additionalProperties", "unevaluatedProperties", "propertyNames", "items", "prefixItems", "unevaluatedItems", "contains"]);
const SAME = new Set(["allOf", "anyOf", "oneOf", "not", "if", "then", "else", "dependentSchemas", "dependencies"]);
const NAMED = new Set(["properties", "dependentSchemas", "dependencies"]);
function takesTooMuch(info: unknown, schema: unknown): boolean {
  const values: number[] = []; // by depth
  for (let level: unknown[] = [info]; level.length; level = level.flatMap((v) => (typeof v === "object" && v !== null ? Object.values(v) : []))) values.push(level.length);
  let steps = 0;
  const todo: { part: unknown; depth: number; refs: number }[] = [{ part: schema, depth: 0, refs: 0 }]; // refs: followed since the last step into the info
  for (let next = todo.pop(); next; next = todo.pop()) {
    const { part, depth, refs } = next;
    if (!isObj(part) || depth >= values.length) continue; // nothing there to check
    if ((steps += values[depth]!) > MAX_STEPS) return true;
    for (const [k, v] of Object.entries(part)) {
      if (k === "$ref") {
        // Around in a circle without going into the info: the checker gives up on that by itself
        if (refs <= MAX_REFS) todo.push({ part: partAt(schema, v as string), depth, refs: refs + 1 });
      } else if (DEEPER.has(k) || SAME.has(k)) {
        const at = DEEPER.has(k) ? { depth: depth + 1, refs: 0 } : { depth, refs };
        for (const x of Array.isArray(v) ? v : NAMED.has(k) && isObj(v) ? Object.values(v) : [v]) todo.push({ part: x, ...at });
      }
    }
  }
  return false;
}
/** What "#/$defs/name" points to. */
function partAt(schema: unknown, ref: string): unknown {
  let at = schema;
  for (const step of ref.slice(1).split("/").slice(1)) {
    const name = decodeURIComponent(step).replace(/~1/g, "/").replace(/~0/g, "~");
    if (typeof at !== "object" || at === null || !Object.hasOwn(at, name)) throw new Error(`can't resolve reference ${ref}`);
    at = (at as Obj)[name];
  }
  return at;
}

// Compiled validators by schema text: sellers send the same schema with every payment of a route. A reason is cached too.
const compiled = new Map<string, ((info: unknown) => string | null) | string>();
const MAX_COMPILED = 200;
const BUSY_CALLS = 100;
const COUNTED_KEPT_S = 300;
const MAX_COUNTED = 10_000;

// Both texts come from outside. Payments run on the same thread, so the
// check gets a fixed time: V8 stops it from outside, whatever keeps it busy.
const CHECK_MS = 250;
export const TOO_SLOW = "the schema takes too long to check";
const timed = createContext(Object.create(null) as { run?: () => string | null });
const runTimed = new Script("run()");

/** Does `info` satisfy `schema` (JSON Schema 2020-12)? null if so, otherwise a short reason. */
export function infoProblem(info: unknown, schema: unknown): string | null {
  timed.run = () => checkInfo(info, schema);
  try {
    return runTimed.runInContext(timed, { timeout: CHECK_MS }) as string | null;
  } catch (e) {
    if ((e as { code?: string }).code === "ERR_SCRIPT_EXECUTION_TIMEOUT") return TOO_SLOW;
    throw e;
  } finally {
    timed.run = undefined;
  }
}

// The very first check also loads and compiles the checker itself, which on a small machine may take longer than the time a check gets.
checkInfo({}, { type: "object", properties: { input: { type: "object" } } });

function checkInfo(info: unknown, schema: unknown): string | null {
  if (!isObj(info) || !isObj(schema)) return "info and schema must be objects";
  const key = JSON.stringify(schema);
  let check = compiled.get(key);
  if (check === undefined) {
    const c = compilable(schema);
    if ("problem" in c) check = c.problem;
    else {
      try {
        // logger: it would write out the whole code it made for a schema that can't be compiled
        const validate = new Ajv2020({ strict: false, validateFormats: false, allErrors: false, inlineRefs: false, logger: false }).compile(c.schema as object);
        check = (v) => {
          if (takesTooMuch(v, c.schema)) return TOO_SLOW;
          if (validate(v)) return null;
          const e = validate.errors?.[0];
          return `info failed schema validation${e ? ` (${`${e.instancePath || "/"} ${e.message ?? ""}`.trim().slice(0, 120)})` : ""}`;
        };
      } catch (e) {
        check = `the schema can't be used: ${(e as Error).message.split("\n")[0]!.slice(0, 120)}`;
      }
    }
    if (compiled.size >= MAX_COMPILED) compiled.delete(compiled.keys().next().value!);
    compiled.set(key, check);
  }
  if (typeof check === "string") return check;
  try {
    return check(info);
  } catch (e) {
    // e.g. a schema that references itself without consuming data runs out of stack
    return `the schema can't be used: ${(e as Error).message.split("\n")[0]!.slice(0, 120)}`;
  }
}

type Ext = { info: Obj & { input: Obj }; schema: Obj; routeTemplate?: unknown };

// The bazaar extension of a payment or a 402, as far as the index reads it. A reason when it can't be indexed.
function readExtension(raw: unknown): { ext: Ext; method: "GET" | "POST" } | { problem: string } {
  if (!isObj(raw) || !isObj(raw.info) || !isObj(raw.info.input) || !isObj(raw.schema)) return { problem: "the bazaar extension needs info.input and schema" };
  if (Buffer.byteLength(JSON.stringify(raw)) > MAX_EXTENSION_BYTES) return { problem: `the bazaar extension is larger than ${MAX_EXTENSION_BYTES} bytes` };
  const input = raw.info.input;
  if (input.type !== undefined && input.type !== "http") return { problem: "only http resources are indexed" };
  const method = typeof input.method === "string" ? input.method.toUpperCase() : "";
  if (method !== "GET" && method !== "POST") return { problem: "only GET and POST routes are indexed" };
  return { ext: raw as Ext, method };
}

/** The catalog key of a paid request's resource URL (origin + path, no query). A reason when the URL can't be listed. */
export function resourceKey(url: unknown): { resource: string; origin: string; path: string } | { problem: string } {
  if (typeof url !== "string" || url.length > 2048) return { problem: "the payment has no resource URL" };
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return { problem: "the resource URL isn't a URL" };
  }
  if (u.protocol !== "https:") return { problem: "only https resources are indexed" };
  if (u.username || u.password) return { problem: "the resource URL can't contain a username/password" };
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) !== 0 || !host.includes(".")) return { problem: "the resource must be on a public host name" };
  if (u.hostname.endsWith(".")) u.hostname = u.hostname.slice(0, -1); // the same site, spelled so that nobody recognises it
  const path = u.pathname.length > 1 ? u.pathname.replace(/\/+$/, "") || "/" : u.pathname;
  const resource = `${u.origin}${path}`;
  if (resource.length > MAX_RESOURCE_URL) return { problem: `the resource URL is longer than ${MAX_RESOURCE_URL} characters` };
  if (!PLAIN_URL.test(resource)) return { problem: "the resource URL has characters a listing can't carry" };
  return { resource, origin: u.origin, path };
}

/** Could this route template have produced this concrete path? (Same segments; a `:name` segment matches anything non-empty.) */
export function templateMatches(template: string, path: string): boolean {
  const t = template.split("/");
  const p = path.split("/");
  return t.length === p.length && t.some((seg) => seg.startsWith(":")) && t.every((seg, i) => (seg.startsWith(":") ? seg.length > 1 && p[i] !== "" : seg === p[i]));
}

const cleanText = (v: unknown, max: number): string | undefined => {
  if (typeof v !== "string") return undefined;
  const s = v.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();
  return s ? s.slice(0, max) : undefined;
};

function searchText(resource: string, l: Listing): string {
  const u = new URL(resource);
  const input = isObj(l.info) && isObj(l.info.input) ? l.info.input : {};
  const names = [input.queryParams, input.body].flatMap((v) => (isObj(v) ? Object.keys(v) : [])).slice(0, 20);
  return [l.serviceName, ...(l.tags ?? []), l.description, u.hostname, u.pathname, ...names].filter(Boolean).join(" ").toLowerCase().slice(0, 2000);
}

// ---------- the index

export type BazaarStatus = { status: "success" | "processing" | "rejected"; rejectedReason?: string };

export type DiscoveryOptions = {
  store: DiscoveryStore;
  network: NetworkInfo;
  /** The account's allowed payTo addresses (the facilitator's own allowlist). */
  payTos: (account: string) => string[];
  /** For tests; default: https only, public IP, no redirects, 8 s, 64 KB. */
  fetch?: (input: string | URL, init?: RequestInit) => Promise<Response>;
  now?: () => number; // seconds
  log?: (msg: string) => void;
};

export function createDiscovery(o: DiscoveryOptions) {
  const now = o.now ?? (() => Math.floor(Date.now() / 1000));
  const log = o.log ?? ((m) => console.warn(`[facilitator/discovery] ${m}`));
  const http = o.fetch ?? createSafeFetch({ timeoutMs: 8_000, maxResponseBytes: 64 * 1024, userAgent: "Allotr-Discovery/1 (+https://allotr.xyz/docs/sellers)" });
  const asset = o.network.usdc.address.toLowerCase();
  let ticking: Promise<number> | undefined;
  let prunedDay = 0;
  // Accounts whose last payment brought a schema that ran out of time, and until when their payments aren't looked at (s). Only the
  // catalog misses something; the payments themselves go on as ever.
  const slow = new Map<string, number>();
  const pause = (account: string) => {
    slow.delete(account);
    slow.set(account, now() + SLOW_PAUSE_S);
    capMap(slow, MAX_SLOW);
  };

  /**
   * A payment that settled through an account's key. Returns what the facilitator tells the seller's server about the
   * extension (EXTENSION-RESPONSES), or undefined when the payment carried no bazaar extension. Never throws.
   */
  function observe(account: string, body: FacilitatorRequest, payer: string): BazaarStatus | undefined {
    const raw = body.paymentPayload?.extensions?.[BAZAAR];
    if (raw === undefined) return undefined;
    if ((slow.get(account) ?? 0) > now()) return { status: "rejected", rejectedReason: TOO_SLOW };
    try {
      const e = readExtension(raw);
      if ("problem" in e) return { status: "rejected", rejectedReason: e.problem };
      const bad = infoProblem(e.ext.info, e.ext.schema);
      if (bad === TOO_SLOW) pause(account);
      if (bad) return { status: "rejected", rejectedReason: bad };
      const key = resourceKey(body.paymentPayload.resource?.url);
      if ("problem" in key) return { status: "rejected", rejectedReason: key.problem };
      const taken: BazaarStatus = { status: "rejected", rejectedReason: "this route is listed for another account" };
      const count = (id: number) => /^0x[0-9a-fA-F]{40}$/.test(payer) && o.store.addCall(id, payer);
      const known = o.store.find(key.resource, e.method);
      if (known && known.account !== account) o.store.reclaim(known.id, account);
      if (!known) {
        // Another concrete path of a dynamic route that is already listed by its template: counted there, nothing new to probe.
        const t = o.store.templates(key.origin, e.method).find((r) => templateMatches(r.resource.slice(key.origin.length), key.path));
        if (t) {
          if (t.account !== account && !o.store.reclaim(t.id, account)) return taken;
          o.store.touch(t.id);
          count(t.id);
          return { status: "success" };
        }
        if (o.store.countForAccount(account) >= MAX_ROUTES_PER_ACCOUNT)
          return { status: "rejected", rejectedReason: `at most ${MAX_ROUTES_PER_ACCOUNT} routes per account are indexed` };
      }
      const row = o.store.seen({ account, resource: key.resource, origin: key.origin, probeUrl: key.resource, method: e.method });
      if (row === "taken") return taken;
      count(row.id);
      return { status: !row.queued && known?.state === "listed" ? "success" : "processing" };
    } catch (err) {
      log(`couldn't record a route for ${account}: ${(err as Error).message}`);
      return undefined;
    }
  }

  /** Asks the route itself what it sells. Returns the listing, or a reason. */
  async function probe(row: DiscoveryRow): Promise<{ listing: Listing; routeTemplate?: string } | { problem: string }> {
    const allowed = new Set(o.payTos(row.account).map((a) => a.toLowerCase()));
    if (!allowed.size) return { problem: "the account has no payTo addresses" };
    let res: Response;
    try {
      res = await http(row.probeUrl, row.method === "POST"
        ? { method: "POST", headers: { accept: "application/json", "content-type": "application/json" }, body: "{}" }
        : { method: "GET", headers: { accept: "application/json" } });
    } catch (e) {
      return { problem: `the route can't be reached: ${(e as Error).message.split("\n")[0]!.slice(0, 100)}` };
    }
    if (res.status !== 402) {
      await res.body?.cancel().catch(() => {});
      return { problem: `the route answered ${res.status} instead of 402` };
    }
    let pr: unknown;
    try {
      const header = res.headers.get("payment-required");
      pr = header ? JSON.parse(Buffer.from(header, "base64").toString("utf8")) : JSON.parse(await res.text());
      if (header) await res.body?.cancel().catch(() => {});
    } catch {
      return { problem: "the 402 has no readable PAYMENT-REQUIRED" };
    }
    if (!isObj(pr) || pr.x402Version !== 2 || !Array.isArray(pr.accepts)) return { problem: "the 402 isn't an x402 v2 payment request" };
    // The ordinary offer is what gets listed: an entry carries one offer, and every x402 client can pay that one. (A Circle
    // Gateway offer has the same asset and payTo, but only clients that know Gateway can use it.)
    const a = pr.accepts.find(
      (x): x is Obj => isObj(x) && !(isObj(x.extra) && x.extra.name === GATEWAY_NAME) && x.scheme === "exact" && x.network === o.network.caip2 && typeof x.asset === "string" && x.asset.toLowerCase() === asset
        && typeof x.payTo === "string" && allowed.has(x.payTo.toLowerCase()),
    );
    if (!a) return { problem: `the 402 doesn't ask for USDC on ${o.network.caip2} to one of the account's payTo addresses` };
    if (typeof a.amount !== "string" || !/^\d{1,18}$/.test(a.amount) || BigInt(a.amount) === 0n) return { problem: "the 402's amount isn't a positive integer" };
    const e = readExtension(isObj(pr.extensions) ? pr.extensions[BAZAAR] : undefined);
    if ("problem" in e) return { problem: `the route's 402: ${e.problem}` };
    if (e.method !== row.method) return { problem: `the route's 402 describes ${e.method}, the payment was for ${row.method}` };
    const bad = infoProblem(e.ext.info, e.ext.schema);
    if (bad === TOO_SLOW) pause(row.account);
    if (bad) return { problem: `the route's 402: ${bad}` };
    const resource = isObj(pr.resource) ? pr.resource : {};
    const extra = isObj(a.extra) ? a.extra : {};
    const timeout = typeof a.maxTimeoutSeconds === "number" && Number.isSafeInteger(a.maxTimeoutSeconds) && a.maxTimeoutSeconds > 0 ? a.maxTimeoutSeconds : undefined;
    const name = cleanText(extra.name, 40);
    const version = cleanText(extra.version, 10);
    const upfront = extra.paymentFlow === "upfront"; // charged before the work is done: the catalog says so too
    const description = cleanText(resource.description, 500);
    const meta = sanitizeServiceMetadata(resource);
    if (isUnlistable({ url: row.probeUrl, name: meta.serviceName, description, tags: meta.tags })) return { problem: "services for gambling, betting, prediction markets or adult content aren't listed" };
    const mime = typeof resource.mimeType === "string" && /^[\w.+-]{1,60}\/[\w.+-]{1,60}$/.test(resource.mimeType) ? resource.mimeType : undefined;
    return {
      listing: {
        payTo: a.payTo as string, amount: a.amount,
        ...(timeout ? { maxTimeoutSeconds: timeout } : {}),
        ...(name || version || upfront ? { extra: { ...(name ? { name } : {}), ...(version ? { version } : {}), ...(upfront ? { paymentFlow: "upfront" as const } : {}) } } : {}),
        ...(description ? { description } : {}),
        ...(mime ? { mimeType: mime } : {}),
        ...meta,
        info: e.ext.info, schema: e.ext.schema,
      },
      // The seller's own template for a dynamic route, when it fits the path that was asked.
      ...(isValidRouteTemplate(e.ext.routeTemplate) && templateMatches(e.ext.routeTemplate, new URL(row.probeUrl).pathname)
        ? { routeTemplate: e.ext.routeTemplate }
        : {}),
    };
  }

  async function probeOne(row: DiscoveryRow): Promise<boolean> {
    const r: { listing: Listing; routeTemplate?: string } | { problem: string } =
      await probe(row).catch((e) => ({ problem: (e as Error).message.split("\n")[0]!.slice(0, 120) }));
    const t = now();
    const failed = (problem: string) => {
      const fails = row.probeFails + 1;
      // A route that was never listed gets one try (another payment queues it again); a listed one survives a bad day.
      o.store.setProbeFailed(row.id, problem, t + RETRY_AFTER[Math.min(fails, RETRY_AFTER.length) - 1]!, !row.listing || fails >= GIVE_UP_AFTER);
      return false;
    };
    if (!("listing" in r)) return failed(r.problem);
    const origin = new URL(row.probeUrl).origin;
    const resource = r.routeTemplate ? `${origin}${r.routeTemplate}` : row.template ? row.probeUrl : row.resource;
    if (resource !== row.resource) {
      const other = o.store.find(resource, row.method);
      if (other && other.id !== row.id) {
        if (other.account !== row.account) return failed("this route is listed for another account");
        // The same dynamic route was already listed from another concrete path: one listing, refreshed.
        o.store.mergeInto(row.id, other.id);
        o.store.setListed(other.id, r.listing, searchText(resource, r.listing), t + PROBE_EVERY);
        return true;
      }
    }
    o.store.setListed(row.id, r.listing, searchText(resource, r.listing), t + PROBE_EVERY, { resource, template: !!r.routeTemplate });
    return true;
  }

  /** Probes the routes that are due (a few at a time). One round at a time; returns how many were probed. */
  function tick(limit = 12, concurrency = 3): Promise<number> {
    if (ticking) return ticking;
    ticking = (async () => {
      const day = Math.floor(now() / 86_400);
      if (day !== prunedDay) {
        prunedDay = day;
        o.store.prune(day - 40);
      }
      const rows = o.store.due(limit);
      let next = 0;
      const worker = async () => {
        for (;;) {
          const row = rows[next++];
          if (!row) return;
          try {
            await probeOne(row);
          } catch (e) {
            log(`probe of ${row.resource}: ${(e as Error).message}`);
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, rows.length) }, worker));
      return rows.length;
    })().finally(() => (ticking = undefined));
    return ticking;
  }

  // ---------- the public API (GET /discovery/resources, GET /discovery/search)

  const iso = (s: number) => new Date(s * 1000).toISOString();

  function present(row: DiscoveryRow, q: Quality | undefined) {
    const l = row.listing!;
    return {
      resource: row.resource,
      type: "http",
      x402Version: 2,
      accepts: [{
        scheme: "exact", network: o.network.caip2, asset: o.network.usdc.address, amount: l.amount, payTo: l.payTo,
        ...(l.maxTimeoutSeconds ? { maxTimeoutSeconds: l.maxTimeoutSeconds } : {}),
        ...(l.extra ? { extra: l.extra } : {}),
      }],
      ...(l.description ? { description: l.description } : {}),
      ...(l.mimeType ? { mimeType: l.mimeType } : {}),
      ...(l.serviceName ? { serviceName: l.serviceName } : {}),
      ...(l.tags?.length ? { tags: l.tags } : {}),
      ...(l.iconUrl ? { iconUrl: l.iconUrl } : {}),
      lastUpdated: iso(row.updatedAt),
      extensions: { [BAZAAR]: { info: l.info, schema: l.schema } },
      quality: { l30DaysTotalCalls: q?.calls ?? 0, l30DaysUniquePayers: q?.payers ?? 0, ...(q?.lastCalledAt ? { lastCalledAt: iso(q.lastCalledAt) } : {}) },
    };
  }

  type Query = Record<string, string | undefined>;
  // Filters that can only ever match everything or nothing here (one network, one scheme, http only, every row has `bazaar`).
  const nothing = (q: Query) =>
    (q.type !== undefined && q.type !== "http") || (q.scheme !== undefined && q.scheme !== "exact")
    || (q.network !== undefined && q.network !== o.network.caip2) || (q.extensions !== undefined && q.extensions !== BAZAAR);
  const int = (v: string | undefined, dflt: number, max: number) => {
    const n = v !== undefined && /^\d{1,6}$/.test(v) ? Number(v) : dflt;
    return Math.min(max, n);
  };
  const payToOf = (q: Query) => (q.payTo && /^0x[0-9a-fA-F]{40}$/.test(q.payTo) ? q.payTo : undefined);
  const since30 = () => Math.floor(now() / 86_400) - 29;

  // Counting the calls of a busy route takes long enough to hold up payments (same process) when many ask. Its numbers move little: they
  // are counted again after a while. Routes with few calls are counted each time.
  const counted = new Map<number, { at: number; q: Quality }>();
  function quality(ids: number[]): Map<number, Quality> {
    const t = now();
    const known = new Map(ids.flatMap((id) => { const c = counted.get(id); return c && t - c.at < COUNTED_KEPT_S ? [[id, c.q] as const] : []; }));
    for (const [id, q] of o.store.quality(ids.filter((id) => !known.has(id)), since30())) {
      known.set(id, q);
      if (q.calls < BUSY_CALLS) continue;
      counted.delete(id);
      counted.set(id, { at: t, q });
      capMap(counted, MAX_COUNTED);
    }
    return known;
  }

  /** `GET /discovery/resources`: type, payTo, scheme, network, extensions, limit (≤ 100, default 20), offset. */
  function list(q: Query) {
    const limit = Math.max(1, int(q.limit, 20, 100));
    const offset = int(q.offset, 0, 100_000);
    if (nothing(q) || (q.payTo !== undefined && !payToOf(q))) return { x402Version: 2, items: [], pagination: { limit, offset, total: 0 } };
    const { rows, total } = o.store.list({ ...(payToOf(q) ? { payTo: payToOf(q)! } : {}), limit, offset });
    const seen = quality(rows.map((r) => r.id));
    return { x402Version: 2, items: rows.map((r) => present(r, seen.get(r.id))), pagination: { limit, offset, total } };
  }

  /** `GET /discovery/search`: query (required), the same filters, limit (≤ 50, default 20). Every word must match. */
  function search(q: Query) {
    const limit = Math.max(1, int(q.limit, 20, 50));
    const tokens = [...new Set((q.query ?? "").toLowerCase().slice(0, 200).split(/[^\p{L}\p{N}]+/u).filter((t) => t.length >= 2))].slice(0, 6);
    if (!tokens.length || nothing(q) || (q.payTo !== undefined && !payToOf(q))) return { x402Version: 2, resources: [], partialResults: false, searchMethod: "keyword" };
    const found = o.store.match(tokens, payToOf(q), 200);
    const seen = quality(found.map((f) => f.row.id));
    // Words in the route's own path weigh most (name and tags are often the same for every route of a seller), then words in
    // the service name or tags; words found only in the description, host or input names just match.
    const scored = found.map((f) => {
      const head = [f.row.listing?.serviceName, ...(f.row.listing?.tags ?? [])].join(" ").toLowerCase();
      const path = new URL(f.row.resource).pathname.toLowerCase();
      const score = tokens.reduce((n, t) => n + (path.includes(t) ? 2 : 0) + (head.includes(t) ? 1 : 0), 0);
      return { f, score, payers: seen.get(f.row.id)?.payers ?? 0 };
    });
    scored.sort((a, b) => b.score - a.score || b.payers - a.payers || b.f.row.lastPaid - a.f.row.lastPaid || a.f.row.id - b.f.row.id);
    return {
      x402Version: 2,
      resources: scored.slice(0, limit).map((s) => present(s.f.row, seen.get(s.f.row.id))),
      partialResults: scored.length > limit,
      searchMethod: "keyword",
    };
  }

  return { observe, probe, tick, list, search };
}

export type Discovery = ReturnType<typeof createDiscovery>;
