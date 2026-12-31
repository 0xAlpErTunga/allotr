// Did a seller deliver anything for the money? Looked at after a paid call, on what this service itself received, so neither the
// seller nor the buyer can dress it up. (Selling without code looks before the buyer is charged: apps/sell-proxy/src/content.ts.)
//
// It tells the agent and is kept with the payment, for the buyer and for the admins. Nobody is punished for one odd answer: a question
// can be picked so that an honest API has none.

import { isUtf8 } from "node:buffer";
import { hasContent, onlyAnError } from "@allotrxyz/sell-proxy/content";

export type OddAnswer = "empty" | "error_only";
const MAX_READ = 1024 * 1024;

/** What is wrong with it, only when that is beyond doubt. */
export function oddAnswer(status: number, contentType: string | null, body: string): OddAnswer | undefined {
  if (!body.trim()) return "empty";
  if (status < 200 || status >= 300) return "error_only";
  if (body.length > MAX_READ || !(/json/i.test(contentType ?? "") || /^\s*[[{]/.test(body))) return undefined;
  try {
    const v = JSON.parse(body) as unknown;
    return !hasContent(v) ? "empty" : onlyAnError(v) ? "error_only" : undefined;
  } catch {
    return undefined; // cut short or not JSON after all: no opinion
  }
}

/** A line for the agent. */
export const answerNote = (why: OddAnswer): string =>
  `⚠ attention: the seller took the payment and ${why === "empty" ? "sent an empty answer" : "answered with an error message only"}. Check the parameters once; if they are right, don't buy from this seller again. ` +
  "Tell the user: they can report it in the Allotr panel (Activity, open the task, Report a problem).";

// ── Text or file ────────────────────────────────────────────────────────────

/** What a seller sent: a text (as UTF-8) or a file. `name` is safe in a header and on any computer. */
export type Answer = { text: boolean; bytes: Uint8Array; type: string; name: string };

// Types a file is handed on as. Anything else is a file without a type, so nothing arrives under a name that a computer would run.
const FILES = new Map(Object.entries({
  "application/pdf": "pdf", "application/zip": "zip", "application/gzip": "gz", "application/epub+zip": "epub", "application/vnd.sqlite3": "sqlite",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx", "application/vnd.apache.parquet": "parquet",
  "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp", "image/avif": "avif", "image/heic": "heic", "image/tiff": "tiff", "image/bmp": "bmp",
  "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/wav": "wav", "audio/x-wav": "wav", "audio/ogg": "ogg", "audio/flac": "flac", "audio/aac": "aac", "audio/webm": "weba",
  "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov", "font/ttf": "ttf", "font/otf": "otf", "font/woff2": "woff2", "model/gltf-binary": "glb",
}));
const LARGEST_TEXT = 10_000_000;
const TEXTS: [RegExp, string][] = [[/json/, "json"], [/csv/, "csv"], [/markdown/, "md"], [/xml|svg/, "xml"]]; // the rest, HTML too: .txt

const sameBytes = (b: Uint8Array, at: number, s: string) => b.length >= at + s.length && [...s].every((c, i) => b[at + i] === c.charCodeAt(0));
/** Files often come without a type of their own, or with a wrong one. */
function typeByContent(b: Uint8Array): string | undefined {
  if (sameBytes(b, 0, "%PDF-")) return "application/pdf";
  if (isUtf8(b) && !b.includes(0)) return undefined; // the other marks are short, and a text can begin with them
  if (sameBytes(b, 0, "\x89PNG\r\n")) return "image/png";
  if (sameBytes(b, 0, "\xff\xd8\xff")) return "image/jpeg";
  if (sameBytes(b, 0, "GIF8")) return "image/gif";
  if (sameBytes(b, 0, "RIFF") && sameBytes(b, 8, "WEBP")) return "image/webp";
  if (sameBytes(b, 0, "RIFF") && sameBytes(b, 8, "WAVE")) return "audio/wav";
  if (sameBytes(b, 0, "ID3")) return "audio/mpeg";
  if (sameBytes(b, 0, "OggS")) return "audio/ogg";
  if (sameBytes(b, 0, "fLaC")) return "audio/flac";
  if (sameBytes(b, 4, "ftyp")) return "video/mp4";
  if (sameBytes(b, 0, "PK\x03\x04")) return "application/zip";
  return undefined;
}

/** `cut`: the end is missing, maybe in the middle of a letter. */
export function readAnswer(raw: Uint8Array, headers: Headers, url: string, cut = false): Answer {
  const contentType = headers.get("content-type"), disposition = headers.get("content-disposition");
  // We ask for no compression. A seller who does it all the same: the bytes as they came, unpacking them could fill the memory
  const packed = (headers.get("content-encoding") ?? "").toLowerCase().trim();
  if (packed && packed !== "identity" && raw.length)
    return { text: false, bytes: raw, type: packed === "gzip" ? "application/gzip" : "application/octet-stream", name: `${stemOf(url, disposition)}.${packed === "gzip" ? "gz" : "bin"}` };
  const [given = "", ...params] = (contentType ?? "").toLowerCase().split(";").map((s) => s.trim());
  const charset = params.find((p) => p.startsWith("charset="))?.slice(8).replaceAll('"', "");
  const found = typeByContent(raw);
  const declaredText = /^text\/|json|xml|javascript|yaml|x-www-form-urlencoded|csv/.test(given) && !FILES.has(given);
  let bytes = raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf ? raw.subarray(3) : raw;
  if (cut) bytes = [0, 1, 2, 3].map((n) => bytes.subarray(0, bytes.length - n)).find((b) => isUtf8(b)) ?? bytes;
  let text = false;
  if (!found && !FILES.has(given) && !/^(image|audio|video|font)\/(?!svg)/.test(given)) {
    if (charset && !/^(utf-?8|us-ascii)$/.test(charset) && declaredText)
      try {
        const b = Buffer.from(new TextDecoder(charset).decode(raw)); // a label it doesn't know throws
        if (b.length <= LARGEST_TEXT) (bytes = b), (text = true);
      } catch {}
    if (!text && isUtf8(bytes) && (declaredText || !bytes.includes(0))) text = true;
    else if (!text && declaredText && !bytes.includes(0)) {
      // Said to be text, but some of it can't be read: that becomes "\ufffd", as in a browser. When that is much of it, it's a file
      const b = Buffer.from(new TextDecoder().decode(raw));
      if (b.length <= Math.min(raw.length * 1.2 + 100, LARGEST_TEXT)) (bytes = b), (text = true);
    }
  }
  const type = text ? "text/plain" : FILES.has(given) ? given : (found ?? "application/octet-stream");
  const ending = text ? (TEXTS.find(([re]) => re.test(given))?.[1] ?? "txt") : (FILES.get(type) ?? "bin");
  return { text, bytes, type, name: `${stemOf(url, disposition)}.${ending}` };
}

/** The seller's name for it, or the end of the address: only letters, digits, "-" and "_", without the ending (that goes by the type). */
function stemOf(url: string, disposition: string | null): string {
  const own = /filename="?([^";]+)/i.exec((disposition ?? "").slice(0, 500))?.[1];
  let path = "";
  try {
    path = new URL(url).pathname.split("/").filter(Boolean).at(-1) ?? "";
  } catch {}
  const clean = (s: string) => s.trim().replace(/\.[A-Za-z0-9]{1,8}$/, "").replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
  return clean(own ?? "") || clean(path) || "answer";
}

/** "3.4 KB", "1.2 MB" */
export const sizeOf = (n: number): string => (n < 1000 ? `${n} bytes` : n < 999_950 ? `${(n / 1000).toFixed(1)} KB` : `${(n / 1_000_000).toFixed(1)} MB`);
