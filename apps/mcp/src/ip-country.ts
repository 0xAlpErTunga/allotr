// Which country is an IP address in? Answered on this machine: a free country file (DB-IP "IP to Country Lite", CC BY 4.0, new
// every month) is kept next to the database, so no address ever leaves the server. Pages that use a result must link db-ip.com.
//
// The file is downloaded at the first start and again when a new month's file is out. An old file keeps being used when a download
// fails. A server without any file (a new volume) that can't reach DB-IP takes an older copy of the same data from npm's CDN
// first, so that one refused download doesn't keep every new user out; with neither it can't tell (`country()` → undefined).

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { gunzipSync } from "node:zlib";
import { Reader, type Response as MmdbResponse } from "mmdb-lib";
import { isPublicIp } from "@allotrxyz/shared/net";

export type IpCountry = {
  /** ISO code; null: an address without a country (private, or not in the file); undefined: there's no file yet. */
  country(ip: string): string | null | undefined;
};

type CountryRecord = { country?: { iso_code?: string }; country_code?: string }; // DB-IP's own file; the npm copy
const isoOf = (r: unknown): string | undefined => (r as CountryRecord | null)?.country?.iso_code ?? (r as CountryRecord | null)?.country_code;
const MAX_FILE = 64 * 1024 * 1024;
const RETRY_SECONDS = 3600;

/** The same DB-IP data packed for npm (@ip-location-db/dbip-country-mmdb, CC BY 4.0), a few months behind. */
export const FALLBACK_URL = "https://cdn.jsdelivr.net/npm/@ip-location-db/dbip-country-mmdb/dbip-country.mmdb";
export const dbIpUrl = (d: Date) => `https://download.db-ip.com/free/dbip-country-lite-${d.toISOString().slice(0, 7)}.mmdb.gz`;

export class IpCountryFile implements IpCountry {
  readonly #path: string;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #log: (line: string) => void;
  #reader: Reader<MmdbResponse> | undefined;
  #month = ""; // the month whose file is loaded ("2026-12"), from the file's own build date
  #nextTry = 0;
  #alertedAt = 0;
  #running: Promise<void> | undefined;

  constructor(o: { path: string; fetch?: typeof fetch; now?: () => number; log?: (line: string) => void }) {
    this.#path = o.path;
    this.#fetch = o.fetch ?? fetch;
    this.#now = o.now ?? (() => Math.floor(Date.now() / 1000));
    this.#log = o.log ?? (() => {});
    if (existsSync(this.#path))
      try {
        this.#load(readFileSync(this.#path));
      } catch (e) {
        this.#log(`the IP country file can't be read, downloading it again: ${(e as Error).message}`);
      }
  }

  #load(file: Buffer) {
    const reader = new Reader<MmdbResponse>(file);
    // A file that opens but answers nothing (cut off, another kind of database) must not replace a good one.
    if (isoOf(reader.get("8.8.8.8")) !== "US") throw new Error("not a usable country file");
    this.#reader = reader;
    this.#month = reader.metadata.buildEpoch.toISOString().slice(0, 7);
  }

  get month(): string {
    return this.#month;
  }

  country(ip: string): string | null | undefined {
    if (!isIP(ip) || !isPublicIp(ip)) return null;
    if (!this.#reader) return undefined;
    return isoOf(this.#reader.get(ip))?.toUpperCase() ?? null;
  }

  /** Downloads this month's file if it isn't loaded yet; called at startup and by the minute job (at most one try an hour). */
  async refresh(): Promise<void> {
    const now = new Date(this.#now() * 1000);
    if (this.#month >= now.toISOString().slice(0, 7) || this.#now() < this.#nextTry) return;
    this.#nextTry = this.#now() + RETRY_SECONDS;
    this.#running ??= this.#download(now).finally(() => (this.#running = undefined));
    await this.#running;
  }

  async #get(url: string): Promise<void> {
    const res = await this.#fetch(url, { signal: AbortSignal.timeout(60_000), redirect: "error" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    let file = Buffer.from(await res.arrayBuffer());
    if (file[0] === 0x1f && file[1] === 0x8b) file = gunzipSync(file, { maxOutputLength: MAX_FILE });
    this.#load(file);
    const tmp = `${this.#path}.tmp`;
    writeFileSync(tmp, file);
    renameSync(tmp, this.#path);
    this.#log(`IP country file for ${this.#month} loaded (${(file.length / 1e6).toFixed(1)} MB)`);
  }

  async #download(now: Date) {
    let why: string;
    try {
      return await this.#get(dbIpUrl(now));
    } catch (e) {
      why = (e as Error).message;
    }
    if (!this.#reader)
      try {
        await this.#get(FALLBACK_URL);
      } catch (e) {
        why += `; npm copy: ${(e as Error).message}`;
      }
    // On the first days of a month the new file may not be out yet: last month's is fine. Without any file, or with one more
    // than two months old, a person should look (said once a day, not with every hourly try).
    const months = this.#month ? (now.getUTCFullYear() - Number(this.#month.slice(0, 4))) * 12 + now.getUTCMonth() + 1 - Number(this.#month.slice(5)) : Infinity;
    if (months <= 2) return this.#log(`no newer IP country file yet, keeping ${this.#month} (${why})`);
    if (this.#now() - this.#alertedAt < 86_400) return;
    this.#alertedAt = this.#now();
    this.#log(
      this.#reader
        ? `!!! the IP country file is from ${this.#month} and a new one can't be downloaded (${why})`
        : `!!! no IP country file: new accounts and grants are refused until one is downloaded (${why})`,
    );
  }
}
