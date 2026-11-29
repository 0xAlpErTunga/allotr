// Sunucudan dışarıya, kullanıcının verdiği bir adrese istek atarken SSRF koruması (sadece Node; tarayıcıda kullanılmaz:
// bu yüzden ana girişte değil `@allotr/shared/net` alt yolunda).
//
// Kullanım yerleri: CIMD belgesi çekme (MCP), satıcının web kancası adresine bildirim (facilitator).

import { BlockList, isIP } from "node:net";

const blocked = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blocked.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8], ["64:ff9b::", 96]] as const) blocked.addSubnet(net, bits, "ipv6");

/** Herkese açık (internete yönlendirilebilir) bir adres mi? IPv4'e eşlenmiş IPv6 da kontrol edilir. */
export function isPublicIp(ip: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return !blocked.check(mapped[1]!, "ipv4");
  const v = isIP(ip);
  if (v === 0) return false;
  return !blocked.check(ip, v === 4 ? "ipv4" : "ipv6");
}
