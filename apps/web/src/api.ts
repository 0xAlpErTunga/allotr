// Talking to the MCP server: two modes.
//   local (npm run web)    : to the local MCP (default http://127.0.0.1:4040) over CORS, unauthenticated.
//   hosted (panel)         : same origin (relative path) with the session cookie; CSRF token in a header on mutating requests.

export const HOSTED = import.meta.env.MODE === "hosted";
export const MCP = HOSTED ? "" : ((import.meta.env.VITE_MCP_URL as string | undefined) ?? "http://127.0.0.1:4040");

let csrf = "";
export const setCsrf = (t: string) => {
  csrf = t;
};

export function mcpFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  const method = (init.method ?? "GET").toUpperCase();
  if (init.body !== undefined && !headers.has("content-type")) headers.set("content-type", "application/json");
  if (HOSTED && method !== "GET" && csrf) headers.set("x-csrf-token", csrf);
  return fetch(`${MCP}${path}`, { ...init, headers, credentials: HOSTED ? "same-origin" : "omit" });
}

/** JSON POST; throws with the `error` message from the error body. */
export async function mcpPost<T>(path: string, body: unknown): Promise<T> {
  const r = await mcpFetch(path, { method: "POST", body: JSON.stringify(body) });
  const j = (await r.json().catch(() => ({}))) as T & { error?: string };
  if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
  return j;
}
