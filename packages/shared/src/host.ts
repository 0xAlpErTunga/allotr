// One spelling per host name, for everything keyed by host (blocklist, seller directory, reputation).
// "Example.com." (the fully qualified form with a trailing dot) reaches the same server as "example.com" and passes the same
// TLS check, so a ban or a directory entry recorded under one spelling must match the other.

/** Lowercases a host name and strips trailing dots ("Example.COM." → "example.com"). */
export function normalizeHost(host: string): string {
  // Counted from the end instead of a regular expression: callers pass on what somebody typed, however long it is.
  let end = host.length;
  while (end > 0 && host.charCodeAt(end - 1) === 46 /* "." */) end--;
  return host.slice(0, end).toLowerCase();
}

/**
 * A paid address as it's kept in records: without the part after "?" (or "#"). For an API called with GET that part is everything the
 * buyer asked for, and it can hold names, email addresses or keys. Which service was paid is known without it.
 */
export function withoutInputs(url: string): string {
  return url.replace(/[?#].*$/s, "");
}
