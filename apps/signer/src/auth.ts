// Who may ask: the server, by an HMAC over each request with a key only the two share. A request is good for a minute; one that is sent
// again within it changes nothing (book.ts signs the same thing once, and a lock is a lock).

const SKEW = 60;
const enc = new TextEncoder();
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
const unhex = (s: string) => Uint8Array.from(s.match(/../g) ?? [], (x) => parseInt(x, 16));
const importKey = (key: string) => crypto.subtle.importKey("raw", enc.encode(key.trim()), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
const text = (method: string, path: string, at: string, body: string) => enc.encode(`allotr-signer\n${method}\n${path}\n${at}\n${body}`);

export const AUTH_AT = "x-allotr-at";
export const AUTH_MAC = "x-allotr-mac";

export async function authHeaders(key: string, method: string, path: string, body: string, now = Math.floor(Date.now() / 1000)): Promise<Record<string, string>> {
  return { [AUTH_AT]: String(now), [AUTH_MAC]: hex(await crypto.subtle.sign("HMAC", await importKey(key), text(method, path, String(now), body))) };
}

export async function authentic(key: string, method: string, path: string, headers: Headers, body: string, now = Math.floor(Date.now() / 1000)): Promise<boolean> {
  const at = headers.get(AUTH_AT) ?? "", mac = headers.get(AUTH_MAC) ?? "";
  if (!/^\d{1,12}$/.test(at) || Math.abs(now - Number(at)) > SKEW || !/^[0-9a-f]{64}$/.test(mac)) return false;
  return crypto.subtle.verify("HMAC", await importKey(key), unhex(mac), text(method, path, at, body));
}
