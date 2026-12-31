// Client ID Metadata Document (CIMD): `client_id` is an https URL; the authorization
// server fetches the JSON at that URL and learns the client's name and redirect URIs (no registration needed).
//
// Fetching an externally supplied URL from the server is an SSRF risk (an attacker could give an internal address as the
// "client_id" and make our server send a request to it). Mitigations:
//   - https only; a non-default port isn't ignored, but username/password and fragment (#) are forbidden, a path is required
//   - the domain is resolved in DNS; any record pointing to a private/local/link-local/multicast address → rejected
//   - redirects aren't followed, 5 s timeout, at most 5 KB
//   - the client_id inside the document must equal the URL exactly; the redirect URIs must be valid
//   - the request itself goes through the shared safe fetch (`createSafeFetch`): the connection is made to the address the
//     lookup checked, so a DNS answer that changes between the check and the connection (DNS rebinding) can't reach an
//     internal address

import { isIP } from "node:net";
import { createSafeFetch, isPublicIp, publicAddresses } from "@allotrxyz/shared/net";

export type ClientMetadata = { clientId: string; name: string; redirectUris: string[]; authMethod: "none" };

export class CimdError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CimdError";
  }
}

export { isPublicIp } from "@allotrxyz/shared/net";

/** Can this URL be a CIMD client id (format check; no network)? */
export function isCimdClientId(id: string): boolean {
  try {
    const u = new URL(id);
    return u.protocol === "https:" && !u.username && !u.password && !u.hash && u.pathname !== "/" && u.pathname !== "";
  } catch {
    return false;
  }
}

export type CimdFetcher = (url: string) => Promise<ClientMetadata>;

export function createCimdFetcher(o: {
  fetch?: typeof fetch;
  lookup?: (host: string) => Promise<string[]>;
  validRedirect: (uri: string) => boolean;
  maxBytes?: number;
  timeoutMs?: number;
} ): CimdFetcher {
  const maxBytes = o.maxBytes ?? 5120;
  const timeoutMs = o.timeoutMs ?? 5000;
  // https only, connects to the checked public IP, no redirects, size and time limits (tests inject a plain fake).
  const http = o.fetch ?? (createSafeFetch({ timeoutMs, maxResponseBytes: maxBytes }) as typeof fetch);
  const lookup = o.lookup ?? (async (host: string) => (await publicAddresses(host)).map((a) => a.address));

  return async (clientId) => {
    if (!isCimdClientId(clientId)) throw new CimdError("client_id isn't a valid https document URL");
    const host = new URL(clientId).hostname.replace(/^\[|\]$/g, "");
    const addrs = isIP(host) ? [host] : await lookup(host).catch(() => []);
    if (!addrs.length) throw new CimdError("couldn't resolve the client document's domain");
    if (!addrs.every(isPublicIp)) throw new CimdError("the client document can't be on a private/local address");

    const res = await http(clientId, { redirect: "manual", signal: AbortSignal.timeout(timeoutMs), headers: { accept: "application/json" } }).catch((e: Error) => {
      throw new CimdError(`couldn't fetch the client document: ${e.message}`);
    });
    if (res.status !== 200) throw new CimdError(`couldn't fetch the client document (HTTP ${res.status})`);
    const text = await readLimited(res, maxBytes);
    let doc: Record<string, unknown>;
    try {
      doc = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new CimdError("the client document isn't JSON");
    }
    if (doc.client_id !== clientId) throw new CimdError("the client_id in the document doesn't match the URL");
    const uris = doc.redirect_uris;
    if (!Array.isArray(uris) || !uris.length || !uris.every((x) => typeof x === "string" && o.validRedirect(x)))
      throw new CimdError("invalid redirect_uris in the document");
    const method = doc.token_endpoint_auth_method ?? "none";
    if (method !== "none") throw new CimdError("only token_endpoint_auth_method=none is supported for CIMD clients");
    const name = appName(doc.client_name) || new URL(clientId).host;
    return { clientId, name, redirectUris: uris as string[], authMethod: "none" };
  };
}

/**
 * The name an app gives itself, as people see it on the approval page and in the list of connected apps: one line, without
 * characters that show nothing or turn the text around. Empty when nothing is left.
 */
export function appName(v: unknown): string {
  if (typeof v !== "string") return "";
  return v.replace(/[\p{Cf}\u115F\u1160\u2800\u3164\uFFA0]/gu, "").replace(/[\p{Cc}\s]+/gu, " ").trim().slice(0, 100);
}

async function readLimited(res: Response, max: number): Promise<string> {
  const len = Number(res.headers.get("content-length") ?? 0);
  if (len > max) throw new CimdError("the client document is too large");
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      throw new CimdError("the client document is too large");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}
