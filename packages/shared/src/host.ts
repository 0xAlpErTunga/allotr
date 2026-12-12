// One spelling per host name, for everything keyed by host (blocklist, seller directory, reputation).
// "Example.com." (the fully qualified form with a trailing dot) reaches the same server as "example.com" and passes the same
// TLS check, so a ban or a directory entry recorded under one spelling must match the other.

/** Lowercases a host name and strips trailing dots ("Example.COM." → "example.com"). */
export function normalizeHost(host: string): string {
  return host.replace(/\.+$/, "").toLowerCase();
}
