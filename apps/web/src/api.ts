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

/**
 * An error response from our services: the English `error` text plus, for errors meant for people, a `code` + `params`
 * that describeError (errors.ts) translates with the panel's dictionary (`serverErrors`).
 */
export class RequestError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly params?: Record<string, string | number>;
  constructor(status: number, body: { error?: string; code?: string; params?: Record<string, string | number> }, fallback: string) {
    super(body.error ?? fallback);
    this.name = "RequestError";
    this.status = status;
    this.code = body.code;
    this.params = body.params;
  }
}

/** Throws a RequestError if the response isn't OK; otherwise returns the JSON body. */
export async function readJson<T>(r: Response, fallback = `HTTP ${r.status}`): Promise<T> {
  const j = (await r.json().catch(() => ({}))) as T & { error?: string; code?: string; params?: Record<string, string | number> };
  if (!r.ok) throw new RequestError(r.status, j, fallback);
  return j;
}

/** JSON POST; throws a RequestError (with the code from the error body, if any). */
export async function mcpPost<T>(path: string, body: unknown): Promise<T> {
  const r = await mcpFetch(path, { method: "POST", body: JSON.stringify(body) });
  return readJson<T>(r);
}
