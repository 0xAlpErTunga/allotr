// Sellers an admin closed Allotr to for good (they sell what is illegal, or cheat): no payment ever goes from here to them, whatever the
// buyer approved, and nothing of theirs is listed. The rows are in the ledger's file, so the facilitator and the MCP service, two processes,
// see the same ones; the MCP service writes them (apps/mcp/src/block-panel.ts), after an admin's wallet signature.
//
//   host     a site, with everything under it (evil.example closes www.evil.example too)
//   payTo    a payment address, whatever site asks for it: a renamed site that keeps its wallet stays closed
//   account  one of our own accounts, when it settles through our facilitator: its keys stop, whatever address it adds later
//
// What was closed together carries one number and is opened together.

import { readFileSync } from "node:fs";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { ApiError, normalizeHost } from "@allotrxyz/shared";

export type BlockKind = "host" | "payTo" | "account";
export type BlockTarget = { kind: BlockKind; value: string };
export type SellerBlock = { id: number; targets: BlockTarget[]; reason: string; by: string; at: number; liftedAt: number | null; liftedBy: string | null; liftNote: string | null };

export const BLOCKS_SCHEMA = `
CREATE TABLE IF NOT EXISTS seller_blocks (
  id INTEGER PRIMARY KEY, reason TEXT NOT NULL, by TEXT NOT NULL, at INTEGER NOT NULL, lifted_at INTEGER, lifted_by TEXT, lift_note TEXT
);
CREATE TABLE IF NOT EXISTS seller_block_targets (
  kind TEXT NOT NULL, value TEXT NOT NULL, block_id INTEGER NOT NULL, PRIMARY KEY (kind, value, block_id)
);
CREATE VIEW IF NOT EXISTS seller_blocked AS
  SELECT t.kind AS kind, t.value AS value, b.id AS id FROM seller_block_targets t JOIN seller_blocks b ON b.id = t.block_id WHERE b.lifted_at IS NULL;
`;

const LITERAL = "replace(s.value, '_', '!_')"; // in a LIKE, _ stands for any letter
/** For a query over routes `d` with `account`, `pay_to` and `origin`: false for what belongs to a closed seller. */
export const NOT_BLOCKED = `NOT EXISTS (SELECT 1 FROM seller_blocked s WHERE (s.kind = 'payTo' AND s.value = lower(d.pay_to)) OR (s.kind = 'account' AND s.value = d.account)
  OR (s.kind = 'host' AND (d.origin || '/' LIKE '%://' || ${LITERAL} || '/' ESCAPE '!' OR d.origin LIKE '%://' || ${LITERAL} || ':%' ESCAPE '!' OR d.origin || '/' LIKE '%.' || ${LITERAL} || '/' ESCAPE '!' OR d.origin LIKE '%.' || ${LITERAL} || ':%' ESCAPE '!')))`;

// Names many unrelated people have a site under: closing one of these would close all of them. (A single site there, name.workers.dev, can be.)
// Most are in the Public Suffix List, which browsers use for the same question; the rest is what it doesn't have.
const LISTED = new Set(readFileSync(new URL("./suffixes.dat", import.meta.url), "utf8").split("\n").filter((l) => l && !l.startsWith("//")));
const parentOf = (host: string) => host.slice(host.indexOf(".") + 1);
const listed = (host: string) => LISTED.has(host) || (LISTED.has(`*.${parentOf(host)}`) && !LISTED.has(`!${host}`));
const SHARED = new Set([
  "workers.dev", "pages.dev", "r2.dev", "vercel.app", "now.sh", "railway.app", "up.railway.app", "onrender.com", "fly.dev", "run.app", "a.run.app", "netlify.app", "herokuapp.com", "github.io", "githubpreview.dev", "gitlab.io",
  "replit.app", "replit.dev", "repl.co", "deno.dev", "deno.net", "lovable.app", "bolt.host", "modal.run", "modal.com", "koyeb.app", "northflank.app", "zeabur.app", "edgeone.app", "stackblitz.io", "webcontainer.io", "codesandbox.io", "csb.app",
  "ngrok.io", "ngrok.app", "ngrok.dev", "ngrok-free.app", "ngrok-free.dev", "trycloudflare.com", "cfargotunnel.com", "loca.lt", "ts.net", "azurewebsites.net", "azurecontainerapps.io", "azurestaticapps.net", "azure-api.net", "azureedge.net", "azurefd.net", "cloudapp.azure.com",
  "cloudfront.net", "amazonaws.com", "on.aws", "awsapprunner.com", "amplifyapp.com", "elasticbeanstalk.com", "appspot.com", "web.app", "firebaseapp.com", "cloudfunctions.net", "supabase.co", "convex.site", "hf.space", "streamlit.app", "glitch.me", "surge.sh",
  "ondigitalocean.app", "digitaloceanspaces.com", "scw.cloud", "wixsite.com", "webflow.io", "framer.app", "framer.website", "bubbleapps.io", "blogspot.com", "wordpress.com", "myshopify.com", "duckdns.org", "ddns.net", "synology.me", "nip.io", "sslip.io", "eu.org", "eth.limo", "pythonanywhere.com", "eu.pythonanywhere.com",
  "uk.com", "us.com", "eu.com", "de.com", "br.com", "cn.com", "ru.com", "za.com", "sa.com", "jpn.com", "it.com", "hu.com", "gb.net", "uk.net", "se.net", "in.net", "me.uk", "ltd.uk", "plc.uk",
  "gen.tr", "web.tr", "biz.tr", "info.tr", "bel.tr", "av.tr", "k12.tr", "or.jp", "ne.jp", "go.jp", "or.kr", "ne.kr", "go.kr", "re.kr", "pe.kr", "firm.in", "gen.in", "ind.in",
]);
const SECOND_LEVEL = /^(?:com?|net|org|gov|edu|ac|mil)\.[a-z]{2}$/; // co.uk, com.tr, org.mx
// The parts of a cloud named after its services and places alone: execute-api.eu-west-1.amazonaws.com is everybody's, abc.execute-api… one's
const PLACE = "[a-z]{2}(?:-[a-z]+)+-\\d";
const PLACES = new RegExp([
  `^(?:(?:execute-api|lambda-url|elb|compute|compute-1|dualstack|s3|s3-website|s3-accesspoint|s3-website[.-]${PLACE}|s3-${PLACE}|${PLACE})\\.)+(?:amazonaws\\.com|on\\.aws|awsapprunner\\.com|elasticbeanstalk\\.com)$`,
  "^[a-z0-9]+\\.(?:azurecontainerapps\\.io|cloudapp\\.azure\\.com)$",
  "^(?:\\d|(?:north|south|east|west|central)+(?:us|europe|asia|india)\\d?)\\.azurestaticapps\\.net$",
  "^(?:scm|[a-z]+\\d?-\\d\\d)\\.azurewebsites\\.net$",
  "^[a-z]+-[a-z]+\\d{1,2}\\.run\\.app$",
].join("|"));
// And what stands above any of them: closing it would close them too
const ABOVE = new Set<string>();
for (const name of [...SHARED, ...LISTED]) if (!name.startsWith("!")) for (let h = parentOf(name); h.includes("."); h = parentOf(h)) ABOVE.add(h);
const shared = (host: string) => !host.includes(".") || SHARED.has(host) || SECOND_LEVEL.test(host) || listed(host) || ABOVE.has(host) || PLACES.test(host);

/** The part of a name that stands for one site owner: shop.com for api.shop.com, name.workers.dev, shop.com.tr. */
export function siteOf(host: string): string {
  const parts = normalizeHost(host).split(".");
  for (let i = parts.length - 2; i >= 0; i--) {
    const name = parts.slice(i).join(".");
    if (!shared(name)) return name;
  }
  return parts.join(".");
}
const HOST = /^(?=.{4,253}$)[a-z0-9_-]+(?:\.[a-z0-9_-]+)+$/, IPV6 = /^\[[0-9a-f:]+\]$/;
/** As a payment's address has it: bücher.example → xn--…, FE80::1 in brackets → shortest form. */
const asInAddress = (value: string): string => {
  if (/[\s/?#@\\%]/.test(value)) return "";
  try {
    const u = new URL(`https://${value}`);
    return u.port ? "" : normalizeHost(u.hostname);
  } catch {
    return "";
  }
};

/** One spelling per target; refuses what isn't one, what would close more than one seller, and what is ours (names, addresses). */
export function blockTarget(kind: unknown, value: unknown, ours: readonly string[] = []): BlockTarget {
  const bad = (detail: string) => new ApiError("bad_request", { detail });
  if (typeof value !== "string") throw bad("kind and value required");
  if (kind === "payTo") {
    if (!/^0x[0-9a-fA-F]{40}$/.test(value.trim())) throw bad("not a payment address");
    if (ours.includes(value.trim().toLowerCase())) throw bad("this payment address is ours");
    return { kind, value: value.trim().toLowerCase() };
  }
  if (kind === "account") {
    if (!/^[\w-]{1,64}$/.test(value)) throw bad("not an account");
    return { kind, value };
  }
  if (kind !== "host") throw bad("kind must be host, payTo or account");
  const host = asInAddress(value.trim()), ip = IPV6.test(host);
  if (!ip && !HOST.test(host)) throw bad("not a site name");
  if (!ip && shared(host)) throw bad(`${host} is shared by many sellers: name the one site under it`);
  if (ours.some((o) => o === host || o.endsWith(`.${host}`))) throw bad(`${host} is ours`);
  return { kind, value: host };
}

/** A host and the names above it: a.b.example.com → itself, b.example.com, example.com. A name has at most 127 parts. */
const above = (host: string): string[] => {
  const parts = normalizeHost(host).split(".");
  return parts.length === 1 ? parts : parts.slice(0, -1).map((_, i) => parts.slice(i).join("."));
};

export class SellerBlocks {
  readonly #db: DatabaseSync;
  readonly #now: () => number;
  readonly #find: StatementSync;

  constructor(db: DatabaseSync, now: () => number = () => Math.floor(Date.now() / 1000)) {
    this.#db = db;
    this.#now = now;
    db.exec(BLOCKS_SCHEMA);
    this.#find = db.prepare("SELECT id FROM seller_blocked WHERE kind = ? AND value = ? LIMIT 1");
  }

  #has(kind: BlockKind, value: string): BlockTarget | undefined {
    return this.#find.get(kind, value) ? { kind, value } : undefined;
  }

  /** Is any of this closed? Asked before each payment (a few lookups by key). */
  blocked(who: { host?: string; payTo?: string; account?: string }): BlockTarget | undefined {
    if (who.payTo) {
      const hit = this.#has("payTo", who.payTo.toLowerCase());
      if (hit) return hit;
    }
    if (who.account) {
      const hit = this.#has("account", who.account);
      if (hit) return hit;
    }
    if (who.host)
      for (const h of above(who.host)) {
        const hit = this.#has("host", h);
        if (hit) return hit;
      }
    return undefined;
  }

  /** Our accounts that are closed. */
  accounts(): ReadonlySet<string> {
    return new Set((this.#db.prepare("SELECT value FROM seller_blocked WHERE kind = 'account'").all() as { value: string }[]).map((r) => r.value));
  }

  /** The closing in force that covers this one, the newest. */
  covering(t: BlockTarget): SellerBlock | undefined {
    const hit = this.blocked({ [t.kind]: t.value });
    const r = hit && (this.#db.prepare("SELECT MAX(id) AS id FROM seller_blocked WHERE kind = ? AND value = ?").get(hit.kind, hit.value) as { id: number | null });
    return r?.id ? this.get(r.id) : undefined;
  }

  add(by: string, reason: string, targets: readonly BlockTarget[]): SellerBlock {
    const why = reason.trim().slice(0, 1000);
    if (why.length < 10) throw new ApiError("bad_request", { detail: "a reason of at least 10 characters is needed" });
    if (!targets.length || targets.length > 100) throw new ApiError("bad_request", { detail: "1 to 100 targets" });
    this.#db.exec("BEGIN IMMEDIATE");
    let id: number;
    try {
      id = Number(this.#db.prepare("INSERT INTO seller_blocks (reason, by, at) VALUES (?, ?, ?)").run(why, by, this.#now()).lastInsertRowid);
      const put = this.#db.prepare("INSERT OR IGNORE INTO seller_block_targets (kind, value, block_id) VALUES (?, ?, ?)");
      for (const t of targets) put.run(t.kind, t.value, id);
      this.#db.exec("COMMIT");
    } catch (e) {
      this.#db.exec("ROLLBACK");
      throw e;
    }
    return this.get(id)!;
  }

  lift(id: number, by: string, note: string): SellerBlock {
    const b = this.get(id);
    if (!b || b.liftedAt !== null) throw new ApiError("not_found", {}, 404);
    this.#db.prepare("UPDATE seller_blocks SET lifted_at = ?, lifted_by = ?, lift_note = ? WHERE id = ?").run(this.#now(), by, note.trim().slice(0, 1000) || null, id);
    return this.get(id)!;
  }

  get(id: number): SellerBlock | undefined {
    const r = this.#db.prepare("SELECT * FROM seller_blocks WHERE id = ?").get(id) as { id: number; reason: string; by: string; at: number; lifted_at: number | null; lifted_by: string | null; lift_note: string | null } | undefined;
    if (!r) return undefined;
    const targets = this.#db.prepare("SELECT kind, value FROM seller_block_targets WHERE block_id = ? ORDER BY kind, value").all(id) as BlockTarget[];
    return { id: r.id, targets: targets.map((t) => ({ ...t })), reason: r.reason, by: r.by, at: r.at, liftedAt: r.lifted_at, liftedBy: r.lifted_by, liftNote: r.lift_note };
  }

  /** Newest first; `open`: only those in force. */
  list(o: { open?: boolean; limit?: number } = {}): SellerBlock[] {
    const ids = this.#db.prepare(`SELECT id FROM seller_blocks ${o.open ? "WHERE lifted_at IS NULL" : ""} ORDER BY id DESC LIMIT ?`).all(o.limit ?? 200) as { id: number }[];
    return ids.map((r) => this.get(r.id)!);
  }
}
