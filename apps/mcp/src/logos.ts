// Sellers' logos for the panel's Services page. A seller's logo is on the seller's own server; if the page loaded it from there,
// every seller in the list would learn the address of everyone who opens the page. So this server fetches it (public https
// addresses only, no redirects, small images) and hands it on; the seller sees this server and nothing about the visitor.
// Only logos of services the market has shown can be asked for: this isn't a way to fetch any address.

import { createHash } from "node:crypto";
import { capMap } from "@allotrxyz/shared";
import { createSafeFetch } from "@allotrxyz/shared/net";

export const LOGO_PATH = "/api/market/logo/";
const TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "image/svg+xml", "image/x-icon", "image/vnd.microsoft.icon"]);
const MAX_BYTES = 150_000;
const MAX_KNOWN = 5_000;
const MAX_KEPT = 100; // images in memory (15 MB at most)
const KEEP_SECONDS = 6 * 3600;
const RETRY_SECONDS = 600; // after a logo that couldn't be loaded

export type Logo = { type: string; bytes: Uint8Array<ArrayBuffer> };

export function createLogos(o: { fetch?: (url: string) => Promise<Response>; now?: () => number } = {}) {
  const now = o.now ?? (() => Math.floor(Date.now() / 1000));
  const get = o.fetch ?? createSafeFetch({ timeoutMs: 5_000, maxResponseBytes: MAX_BYTES });
  const known = new Map<string, string>(); // id → address
  const kept = new Map<string, { until: number; logo: Promise<Logo | undefined> }>();

  const load = async (url: string): Promise<Logo | undefined> => {
    try {
      const r = await get(url);
      const type = (r.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
      if (r.status !== 200 || !TYPES.has(type)) return undefined;
      const bytes = new Uint8Array(await r.arrayBuffer());
      return bytes.length && bytes.length <= MAX_BYTES ? { type, bytes } : undefined;
    } catch {
      return undefined;
    }
  };

  return {
    /** The address on this server the panel loads the logo at `url` from. */
    link(url: string): string {
      const id = createHash("sha256").update(url).digest("base64url").slice(0, 22);
      known.delete(id);
      known.set(id, url);
      capMap(known, MAX_KNOWN);
      return LOGO_PATH + id;
    },
    /** undefined: not a logo the market showed, or it couldn't be loaded (the panel shows the seller's initial then). */
    async read(id: string): Promise<Logo | undefined> {
      const url = known.get(id);
      if (!url) return undefined;
      const hit = kept.get(id);
      if (hit && hit.until > now()) return hit.logo;
      const entry = { until: now() + KEEP_SECONDS, logo: load(url) }; // asked for twice at once: loaded once
      kept.delete(id);
      kept.set(id, entry);
      capMap(kept, MAX_KEPT);
      const logo = await entry.logo;
      if (!logo) entry.until = now() + RETRY_SECONDS;
      return logo;
    },
  };
}
export type Logos = ReturnType<typeof createLogos>;
