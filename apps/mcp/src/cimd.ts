// İstemci meta veri belgesi (Client ID Metadata Document, CIMD): `client_id` bir https adresidir; yetkilendirme
// sunucusu o adresteki JSON'u çekip istemcinin adını ve dönüş adreslerini öğrenir (kayıt gerekmez).
//
// Dışarıdan verilen bir adresi sunucudan çekmek SSRF riskidir (saldırgan iç ağdaki bir adresi "client_id" diye
// verip bizim sunucumuza istek attırabilir). Önlemler:
//   - sadece https, varsayılan port dışı yok sayılmaz ama kullanıcı/şifre ve parça (#) yasak, yol zorunlu
//   - alan adı DNS'te çözülür; özel/yerel/bağlantı-yerel/çok noktaya yayın adresine çıkan herhangi bir kayıt → ret
//   - yönlendirme izlenmez, 5 sn zaman aşımı, en fazla 5 KB
//   - belge içindeki client_id adresle birebir aynı olmalı; dönüş adresleri geçerli olmalı
// Not: DNS çözümü ile bağlantı arasında adres değişebilir (DNS rebinding). Tam kapatmak için çözülen IP'ye
// bağlanmak gerekir; barındırma aşamasında çıkış vekili (egress proxy) ile kapatılacak.

import { BlockList, isIP } from "node:net";
import { lookup as dnsLookup } from "node:dns/promises";

export type ClientMetadata = { clientId: string; name: string; redirectUris: string[]; authMethod: "none" };

export class CimdError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CimdError";
  }
}

const blocked = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blocked.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8], ["64:ff9b::", 96]] as const) blocked.addSubnet(net, bits, "ipv6");

/** Herkese açık (internete yönlendirilebilir) bir adres mi? IPv4'e eşlenmiş IPv6 da kontrol edilir. */
export function isPublicIp(ip: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return !blocked.check(mapped[1], "ipv4");
  const v = isIP(ip);
  if (v === 0) return false;
  return !blocked.check(ip, v === 4 ? "ipv4" : "ipv6");
}

/** Bu adres CIMD istemci kimliği olabilir mi (biçim kontrolü; ağa çıkmaz). */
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
  const http = o.fetch ?? fetch;
  const lookup = o.lookup ?? (async (host: string) => (await dnsLookup(host, { all: true })).map((a) => a.address));
  const maxBytes = o.maxBytes ?? 5120;
  const timeoutMs = o.timeoutMs ?? 5000;

  return async (clientId) => {
    if (!isCimdClientId(clientId)) throw new CimdError("client_id geçerli bir https belge adresi değil");
    const host = new URL(clientId).hostname.replace(/^\[|\]$/g, "");
    const addrs = isIP(host) ? [host] : await lookup(host).catch(() => []);
    if (!addrs.length) throw new CimdError("istemci belgesinin alan adı çözülemedi");
    if (!addrs.every(isPublicIp)) throw new CimdError("istemci belgesi özel/yerel bir adreste olamaz");

    const res = await http(clientId, { redirect: "manual", signal: AbortSignal.timeout(timeoutMs), headers: { accept: "application/json" } }).catch((e: Error) => {
      throw new CimdError(`istemci belgesi çekilemedi: ${e.message}`);
    });
    if (res.status !== 200) throw new CimdError(`istemci belgesi çekilemedi (HTTP ${res.status})`);
    const text = await readLimited(res, maxBytes);
    let doc: Record<string, unknown>;
    try {
      doc = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new CimdError("istemci belgesi JSON değil");
    }
    if (doc.client_id !== clientId) throw new CimdError("belgedeki client_id adresle aynı değil");
    const uris = doc.redirect_uris;
    if (!Array.isArray(uris) || !uris.length || !uris.every((x) => typeof x === "string" && o.validRedirect(x)))
      throw new CimdError("belgedeki redirect_uris geçersiz");
    const method = doc.token_endpoint_auth_method ?? "none";
    if (method !== "none") throw new CimdError("CIMD istemcileri için sadece token_endpoint_auth_method=none destekleniyor");
    const name = typeof doc.client_name === "string" && doc.client_name.trim() ? doc.client_name.trim().slice(0, 100) : new URL(clientId).host;
    return { clientId, name, redirectUris: uris as string[], authMethod: "none" };
  };
}

async function readLimited(res: Response, max: number): Promise<string> {
  const len = Number(res.headers.get("content-length") ?? 0);
  if (len > max) throw new CimdError("istemci belgesi çok büyük");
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
      throw new CimdError("istemci belgesi çok büyük");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}
