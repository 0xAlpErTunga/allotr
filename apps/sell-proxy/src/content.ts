// Is there anything in the seller's answer to pay for? A pure look at the parsed JSON, before the buyer is charged.
//
// Only two things are turned away, and only when they are beyond doubt: an answer without any content, and one that holds
// nothing but an error message although it came with HTTP 200. Everything else is the seller's product, right or wrong: zero,
// false and {"status":"failed"} (a transaction's state) are answers. A doubtful case is charged, as the seller would expect.

/** Is there anything in it? null, "", {}, [] and whatever holds nothing but those is nothing. 0 and false are something. */
export function hasContent(v: unknown): boolean {
  const open: unknown[] = [v]; // no recursion: an answer can be nested as deeply as its size allows
  while (open.length) {
    const x = open.pop();
    if (x === null || x === undefined) continue;
    if (typeof x === "string") {
      if (x.trim()) return true;
    } else if (typeof x !== "object") return true;
    else for (const y of Array.isArray(x) ? x : Object.values(x)) open.push(y);
  }
  return false;
}

// Keys that say how a request went and carry no data
const ENVELOPE = new Set(["error", "errors", "message", "msg", "status", "statuscode", "status_code", "code", "success", "ok", "detail", "details", "reason", "title", "type",
  "timestamp", "time", "path", "requestid", "request_id", "traceid", "trace_id", "instance", "documentation_url", "docs", "help"]);

/** An answer that says it failed and holds no data next to that. */
export function onlyAnError(v: unknown): boolean {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const e = Object.entries(v).filter(([, x]) => hasContent(x)).map(([k, x]) => [k.toLowerCase(), x] as const);
  const says = e.some(([k, x]) =>
    ((k === "error" || k === "errors") && x !== false && x !== 0) ||
    ((k === "success" || k === "ok") && x === false) ||
    (k === "status" && typeof x === "string" && /^(?:error|fail)$/i.test(x)));
  return says && e.every(([k]) => ENVELOPE.has(k));
}
