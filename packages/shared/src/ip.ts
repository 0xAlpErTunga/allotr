// IP addresses as text. No Node imports: net.ts (Node only) and the services' limits both use it.

// The WHATWG URL parser's spelling of an IPv6 address: lowercase hex groups, the longest zero run compressed, no dotted part.
// undefined for what it doesn't accept (e.g. a zone id like "fe80::1%eth0").
export function canonicalIpv6(ip: string): string | undefined {
  try {
    return new URL(`http://[${ip}]`).hostname.replace(/^\[|\]$/g, "");
  } catch {
    return undefined;
  }
}

// The eight 16-bit groups of a canonical IPv6 address.
export function ipv6Groups(canonical: string): number[] {
  const [head = "", tail] = canonical.split("::");
  const parse = (s: string) => (s ? s.split(":").map((g) => parseInt(g, 16)) : []);
  const a = parse(head);
  if (tail === undefined) return a;
  const b = parse(tail);
  return [...a, ...new Array<number>(Math.max(0, 8 - a.length - b.length)).fill(0), ...b];
}

/**
 * What a per-address limit counts by. A home or a server gets at least a whole IPv6 /64, 2^64 addresses, so counting single IPv6
 * addresses limits nobody: they are counted by their /64. IPv4 stays itself, also when it is written inside an IPv6 address.
 * Only for limits: a country or a log needs the full address.
 */
export function limitKey(ip: string): string {
  if (!ip.includes(":")) return ip;
  const canonical = canonicalIpv6(ip.replace(/%.*$/, ""));
  if (!canonical) return ip;
  const g = ipv6Groups(canonical);
  if (g[5] === 0xffff && g.slice(0, 5).every((x) => x === 0)) return [g[6]! >> 8, g[6]! & 255, g[7]! >> 8, g[7]! & 255].join(".");
  return `${g.slice(0, 4).map((x) => x.toString(16)).join(":")}::/64`;
}

/**
 * The same for a second, higher limit: one customer can hold up to a /48, 65,536 networks of the size limitKey counts by.
 * An IPv4 address stays itself.
 */
export function wideLimitKey(ip: string): string {
  const key = limitKey(ip);
  return key.endsWith("::/64") ? `${key.split(":").slice(0, 3).join(":")}::/48` : key;
}
