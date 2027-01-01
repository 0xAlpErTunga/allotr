// The few Cloudflare types the Worker uses. (The full package redefines fetch, Request and more for the whole repository.)

interface DurableObjectState {
  storage: { sql: { exec(q: string, ...p: (string | number)[]): { toArray(): Record<string, unknown>[] } }; transactionSync<T>(fn: () => T): T };
  waitUntil(p: Promise<unknown>): void;
}
type DurableObjectStub<T> = { [K in keyof T]: T[K] extends (...a: infer A) => infer R ? (...a: A) => Promise<Awaited<R>> : never };
interface DurableObjectNamespace<T> {
  idFromName(name: string): unknown;
  get(id: unknown, o?: { locationHint?: string }): DurableObjectStub<T>;
}
type ExportedHandler<Env> = { fetch(req: Request, env: Env): Promise<Response> };

declare module "cloudflare:workers" {
  export abstract class DurableObject<Env> {
    protected ctx: DurableObjectState;
    protected env: Env;
    constructor(ctx: DurableObjectState, env: Env);
  }
}
