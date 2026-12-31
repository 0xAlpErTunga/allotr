// Security headers of the panel's pages (/app). The panel asks for wallet signatures: it must never load inside another site's
// frame, and only its own build may run in it.
//
// The build has no inline or remote script and never evaluates text; styles are inline in React and in Base Account's dialog.
// Where the page may connect: this server, the network's public RPC (viem) and Base Account's own RPC hosts. Base Account's window
// (keys.coinbase.com) is a popup, not a frame. Sellers' logos come from this server too (logos.ts).
//
// Wallets differ in what they add to a page, so the full policy is only watched at first: a browser that would have stopped something
// says so to POST /csp-report and shows the page as usual. MCP_CSP_ENFORCE=1 makes it binding.

import type { Context, Hono } from "hono";
import { limitKey } from "@allotrxyz/shared";
import { safeSignShape } from "./panel-http.ts";
import { minuteLimiter } from "./server.ts";

const REPORT_PATH = "/csp-report";
const MAX_REPORTED = 100; // different reports logged until the next restart

const FIXED = "object-src 'none'; form-action 'self'; base-uri 'none'";
const policy = (o: { frames: string; connect: string }) =>
  `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; ` +
  `connect-src 'self'${o.connect}; manifest-src 'self'; ${FIXED}; frame-ancestors ${o.frames}`;

export type PanelHeaderOptions = {
  https: boolean;
  rpc: string; // the network's public RPC, asked by the page itself
  enforce: boolean;
};

export function panelHeaders(o: PanelHeaderOptions) {
  const page = policy({ frames: "'none'", connect: ` ${new URL(o.rpc).origin} https://rpc.wallet.coinbase.com https://chain-proxy.wallet.coinbase.com` });
  // One exception: the Safe signing page (/app/safe-sign/) is opened by Safe{Wallet} as a Safe App, i.e. inside
  // app.safe.global's frame, and Safe reads its manifest cross-origin. It holds no session (the cookie isn't sent in a
  // third-party frame anyway) and only asks the Safe to sign the message in its URL, shown on the page.
  const SAFE = "https://app.safe.global";
  const safe = policy({ frames: SAFE, connect: "" });
  const set = (c: Context, full: string, frames: string) => {
    c.header("Content-Security-Policy", o.enforce ? `${full}; report-uri ${REPORT_PATH}` : `${FIXED}; frame-ancestors ${frames}`);
    if (!o.enforce) c.header("Content-Security-Policy-Report-Only", `${full}; report-uri ${REPORT_PATH}`);
  };
  return async (c: Context, next: () => Promise<void>) => {
    await next();
    const safeFile = safeSignShape(c.req.path); // the exact served shapes only: anything else under the prefix is the panel
    if (safeFile) {
      set(c, safe, SAFE);
      if (safeFile === "manifest") c.header("Access-Control-Allow-Origin", "*");
    } else {
      set(c, page, "'none'");
      c.header("X-Frame-Options", "DENY");
      // A page that opened the panel has no hold on its window; Base Account's popup, which answers the panel, keeps working.
      c.header("Cross-Origin-Opener-Policy", "same-origin-allow-popups");
    }
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "same-origin");
    c.header("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    if (o.https) c.header("Strict-Transport-Security", "max-age=31536000");
  };
}

/** Browsers' reports: each different one (which rule, which origin) is logged once; nothing about the visitor is kept. */
export function mountCspReports(app: Hono<any>, o: { clientIp: (c: Context) => string; log: (line: string) => void }) {
  const tries = minuteLimiter(30, () => Math.floor(Date.now() / 1000));
  const seen = new Set<string>();
  app.post(REPORT_PATH, async (c) => {
    if (seen.size < MAX_REPORTED && !tries(limitKey(o.clientIp(c)))) {
      const body = (await c.req.json().catch(() => null)) as { "csp-report"?: Record<string, unknown> } | null;
      const r = body?.["csp-report"];
      const rule = String(r?.["effective-directive"] ?? r?.["violated-directive"] ?? "").split(" ")[0]!;
      const line = `${rule} ${blocked(r?.["blocked-uri"])}`;
      if (/^[a-z-]{3,40}$/.test(rule) && !seen.has(line)) {
        seen.add(line);
        o.log(`panel page, content policy: ${line}`);
      }
    }
    return c.body(null, 204);
  });
}

function blocked(uri: unknown): string {
  const s = String(uri ?? "");
  if (/^[a-z-]{1,30}$/.test(s)) return s; // "inline", "eval", "data", "chrome-extension"
  try {
    const u = new URL(s);
    return u.host ? `${u.protocol}//${u.host}`.slice(0, 200) : u.protocol;
  } catch {
    return "?";
  }
}
