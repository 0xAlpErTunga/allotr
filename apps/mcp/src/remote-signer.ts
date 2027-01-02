// The agents' keys when a separate signer has the say over them (apps/signer): this server keeps them sealed and can't open them. It asks
// for each signature, and the signer decides whether it gives it.
//
// For the rest of the server nothing changes: an agent is still an address with `signTypedData`. What is asked for at the same moment goes in
// one request, so signing a hundred things together is one round trip.
//
//   MCP_SIGNER_URL    the signer's address
//   MCP_SIGNER_KEY    shared with it (its SERVER_KEY)

import { randomUUID } from "node:crypto";
import { parseSignature, zeroAddress, type Address, type Hex, type LocalAccount } from "viem";
import { toAccount } from "viem/accounts";
import { ApiError } from "@allotrxyz/shared";
import { authHeaders } from "@allotrxyz/signer/auth";
import { plainNonce, type WireAsk } from "@allotrxyz/signer/asks";
import type { KeyVault } from "./keys.ts";

const PER_REQUEST = 100;
const TIMEOUT_MS = 8_000;
const READY = 200; // new agents kept ready, so that opening an account doesn't wait for the signer
export const SEALED = "s1:";

/** The signer said no, or its answer never came. Either way there is no signature anybody has: nothing can happen with the money. */
export class SignerError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "SignerError";
    this.code = code;
  }
}

type TypedData = { domain?: { verifyingContract?: string }; primaryType: string; message: Record<string, unknown> };
export type SignerHint = { grantId?: string | bigint; grants?: (string | bigint | number)[]; fee?: boolean };
export type Signed = { seq: number; agent: string; nonce: string; kind: string; to: string; amount: number; at: number };
export type SignerStatus = { now: number; lock: { at: number; why: string; by: string; theft?: true } | null; seq: number; used: Record<"all" | "new" | "fees", { hour: number; day: number }>; limits: Record<string, number>; feeAddresses: string[]; eye?: { ok: number; error?: string; wallets: number }; kept?: number };

export type Look = { seq: number; at: number; by: "command" | "panel"; who: string; what: string; why: string };

export class SignerClient {
  readonly #url: string;
  readonly #key: string;
  readonly #fetch: typeof fetch;
  #waiting: { ask: WireAsk; resolve: (s: Hex) => void; reject: (e: Error) => void }[] = [];

  constructor(o: { url: string; key: string; fetch?: typeof fetch }) {
    this.#url = o.url.replace(/\/+$/, "");
    this.#key = o.key;
    this.#fetch = o.fetch ?? fetch;
  }

  /** Asking again is safe: the signer counts the same request once. */
  async #post<T>(path: string, body: unknown): Promise<T> {
    const text = JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
    for (let attempt = 0; ; attempt++) {
      try {
        const r = await this.#fetch(`${this.#url}${path}`, {
          method: "POST", headers: { "content-type": "application/json", ...(await authHeaders(this.#key, "POST", path, text)) }, body: text, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        const b = (await r.json()) as T & { error?: { code: string; message: string } };
        if (r.ok) return b;
        if (r.status < 500) throw new SignerError(b.error?.code ?? "refused", b.error?.message ?? `HTTP ${r.status}`);
        throw new Error(`HTTP ${r.status}`);
      } catch (e) {
        if (e instanceof SignerError) throw e;
        if (attempt === 0) continue;
        throw new SignerError("unreachable", `the signing service doesn't answer (${(e as Error).name}); no payment was made, try again in a minute`);
      }
    }
  }

  sign(ask: WireAsk): Promise<Hex> {
    return new Promise((resolve, reject) => {
      this.#waiting.push({ ask, resolve, reject });
      if (this.#waiting.length === 1) setTimeout(() => this.#send(), 0);
    });
  }
  #send() {
    const all = this.#waiting;
    this.#waiting = [];
    // Ending a permission needs nothing from the chain, so it doesn't wait in one request with refunds, which do
    const revokes = all.filter((p) => p.ask.type === "Revoke"), others = all.filter((p) => p.ask.type !== "Revoke");
    for (const part of [revokes, others].flatMap((l) => Array.from({ length: Math.ceil(l.length / PER_REQUEST) }, (_, i) => l.slice(i * PER_REQUEST, (i + 1) * PER_REQUEST)))) {
      this.#post<{ results: { signature?: Hex; error?: { code: string; message: string } }[] }>("/sign", { asks: part.map((p) => p.ask) }).then(
        ({ results }) => part.forEach((p, j) => (results[j]?.signature ? p.resolve(results[j].signature) : p.reject(new SignerError(results[j]?.error?.code ?? "refused", results[j]?.error?.message ?? "no answer")))),
        (e: Error) => part.forEach((p) => p.reject(e)),
      );
    }
  }

  async agents(count: number): Promise<{ address: Address; key: string }[]> {
    return (await this.#post<{ agents: { address: Address; key: string }[] }>("/agents", { count })).agents;
  }
  async adopt(keys: Hex[]): Promise<{ address: Address; key: string }[]> {
    return (await this.#post<{ agents: { address: Address; key: string }[] }>("/adopt", { keys })).agents;
  }
  async renew(agents: { address: string; key: string }[]): Promise<{ address: string; key: string }[]> {
    return (await this.#post<{ agents: { address: string; key: string }[] }>("/renew", { agents })).agents;
  }
  /** No more payments and top-ups for anybody, until the owner opens it with their wallet on the signer's page. */
  async lock(why: string): Promise<void> {
    await this.#post("/lock", { why });
  }
  /** Our agents' open grants: it signs the end of each for the day it is needed without this server, and keeps it. How many were new to it. */
  async keep(grants: { agent: string; key: string; grant: number }[]): Promise<number> {
    let kept = 0;
    for (let i = 0; i < grants.length; i += PER_REQUEST) kept += (await this.#post<{ kept: number }>("/keep", { grants: grants.slice(i, i + PER_REQUEST) })).kept;
    return kept;
  }
  /** What it signed after `seq`, oldest first (at most 1000). */
  async signed(after: number): Promise<Signed[]> {
    return (await this.#post<{ signed: Signed[] }>("/signed", { after })).signed;
  }
  /** `version`: what runs here. The signer tells its owner when that changes, and when nobody asks any more. */
  status(version?: string): Promise<SignerStatus> {
    return this.#post("/status", version === undefined ? {} : { version });
  }
  /** Writes down who is about to look at a customer's payments, where nobody on this server can change it. Its number, or an error: then don't show them. */
  async looked(l: { by: "command" | "panel"; who: string; what: string; why: string }): Promise<number> {
    const { seq } = await this.#post<{ seq: number }>("/looked", { id: randomUUID(), ...l });
    if (!Number.isSafeInteger(seq) || seq < 1) throw new SignerError("refused", "the signer gave no number for it");
    return seq;
  }
  /** The last ones, the newest first. */
  async looks(limit = 100): Promise<Look[]> {
    return (await this.#post<{ looks: Look[] }>("/looks", { limit })).looks;
  }
}

export class RemoteVault implements KeyVault {
  readonly #client: SignerClient;
  readonly #before: KeyVault | undefined;
  readonly #grantsOf: (agent: string, owner: string) => number[];
  readonly #log: (line: string) => void;
  #ready: { address: Address; key: string }[] = [];
  #filling: Promise<void> | undefined;
  #fees: Set<string> | undefined; // where the signer lets fees go
  readonly #asked = new Map<string, number>(); // single-use numbers this process asked signatures for, and when

  /**
   * `grantsOf`: the grants a wallet gave this agent, from our index. They go along with a transfer to that wallet, so that the signer can look
   * them up and see that the money goes home. `before`: opens keys that haven't moved to the signer yet.
   */
  constructor(o: { client: SignerClient; grantsOf: (agent: string, owner: string) => number[]; before?: KeyVault; log?: (line: string) => void }) {
    this.#client = o.client;
    this.#grantsOf = o.grantsOf;
    this.#before = o.before;
    this.#log = o.log ?? (() => {});
  }

  /** Makes sure `count` new agents are ready. Kept in memory only: a restored database can never hand one out a second time. */
  async fill(count = READY): Promise<void> {
    while (this.#ready.length < count) {
      const got = await this.#client.agents(Math.min(100, count - this.#ready.length));
      if (!got.length) return;
      this.#ready.push(...got);
    }
  }
  #refill() {
    this.#filling ??= this.fill().catch((e: Error) => this.#log(`!!! no new agents from the signing service, ${this.#ready.length} left: ${e.message}`)).finally(() => (this.#filling = undefined));
  }

  create(): { address: Address; keyEnc: string } {
    const a = this.#ready.pop();
    if (this.#ready.length < READY / 2) this.#refill();
    if (!a) throw new ApiError("rate_limited", {}, 503);
    return { address: a.address, keyEnc: a.key };
  }

  /** Asked here first: the signer takes a fee to a strange address for the work of a thief, and locks. */
  async #feeGoesTo(to: string): Promise<boolean> {
    if (!this.#fees?.has(to.toLowerCase())) this.#fees = new Set((await this.#client.status()).feeAddresses.map((a) => a.toLowerCase()));
    return this.#fees.has(to.toLowerCase());
  }

  /** Was it this process that asked for it? Each is told once; what was refused is forgotten after an hour. */
  asked(nonce: string): boolean {
    return this.#asked.delete(nonce.toLowerCase());
  }
  forget(before = Date.now() - 3_600_000): void {
    for (const [n, at] of this.#asked) if (at < before) this.#asked.delete(n);
    else break;
  }

  signer(address: Address, keyEnc: string, account: string): LocalAccount {
    if (!keyEnc.startsWith(SEALED)) {
      if (!this.#before) throw new SignerError("key", "this agent's key was never moved to the signing service");
      return this.#before.signer(address, keyEnc, account);
    }
    const no = async (): Promise<never> => {
      throw new SignerError("unknown_message", "agents only sign typed data");
    };
    const acc = toAccount({ address, signMessage: no, signTransaction: no, signTypedData: no });
    const signTypedData = async (td: unknown, hint?: SignerHint) => {
      const m = (td as TypedData).message;
      if ((td as TypedData).primaryType === "TopUp" && BigInt(m.fee as bigint) > 0n && !(await this.#feeGoesTo(String(m.feeRecipient)))) {
        this.#log(`!!! top-ups can't be signed: the relay wants its fee at ${String(m.feeRecipient)}, which the signer doesn't know as ours. Put it in the signer's OWN_FEE_ADDRESSES, or set BUDGET_FEE_RECIPIENT to one that is there`);
        throw new SignerError("fee_address", "the fee would go to an address the signer doesn't know");
      }
      return this.#client.sign(this.#ask(address, keyEnc, td as TypedData, hint));
    };
    // Only to take back what a thief signed (apps/signer/src/asks.ts, "plain"): to any other contract it is refused there
    const signAuthorization = async (a: { address?: string; contractAddress?: string; chainId: number; nonce: number }) => {
      if ((a.address ?? a.contractAddress) !== zeroAddress) throw new SignerError("unknown_message", "an agent's wallet is never signed over to a contract");
      this.#asked.set(plainNonce(a.nonce), Date.now());
      return { address: zeroAddress, chainId: a.chainId, nonce: a.nonce, ...parseSignature(await this.#client.sign({ agent: address, key: keyEnc, type: "Plain", contract: zeroAddress, message: { number: String(a.nonce) } })) };
    };
    return { ...acc, signTypedData: signTypedData as LocalAccount["signTypedData"], signAuthorization: signAuthorization as NonNullable<LocalAccount["signAuthorization"]> };
  }

  #ask(agent: Address, key: string, td: TypedData, hint?: SignerHint): WireAsk {
    const m = td.message;
    this.#asked.set(String(m.nonce ?? (m.spec as { salt?: string } | undefined)?.salt).toLowerCase(), Date.now());
    // Circle's burn intent has no contract in its domain; it names Circle's contract inside
    const contract = td.domain?.verifyingContract ?? `0x${String((m.spec as { sourceContract?: string } | undefined)?.sourceContract ?? "").slice(-40)}`;
    const grants = td.primaryType !== "TransferWithAuthorization" ? [] : [...new Set([...(hint?.grantId !== undefined ? [hint.grantId] : []), ...(hint?.grants ?? []), ...this.#grantsOf(agent, String(m.to)).slice(-20)].map(String))];
    return { agent, key, type: td.primaryType, contract, message: m, ...(grants.length ? { grants } : {}), ...(hint?.fee ? { fee: true } : {}) };
  }
}

export type MovableKeys = {
  /** Every agent key, those put aside too. `account` is what the key is bound to in the database. */
  every(): { address: string; account: string; keyEnc: string }[];
  /** Puts the sealed keys in place and keeps the ones before beside them, all or nothing. */
  moved(rows: { address: string; keyEnc: string }[]): void;
};

/** Hands every key this server can still open to the signer, once. A key is only replaced after the signer answered with the same address. */
export async function moveKeys(o: { keys: MovableKeys; open: (keyEnc: string, account: string) => Hex; client: SignerClient }): Promise<{ moved: number; left: string[] }> {
  const left: string[] = [];
  const todo = o.keys.every().flatMap((k) => {
    if (k.keyEnc.startsWith(SEALED)) return [];
    try {
      return [{ address: k.address, key: o.open(k.keyEnc, k.account) }];
    } catch {
      left.push(k.address);
      return [];
    }
  });
  let moved = 0;
  for (let i = 0; i < todo.length; i += PER_REQUEST) {
    const part = todo.slice(i, i + PER_REQUEST);
    const got = await o.client.adopt(part.map((p) => p.key));
    if (got.length !== part.length || got.some((g, j) => g.address.toLowerCase() !== part[j]!.address.toLowerCase() || !g.key.startsWith(SEALED))) throw new SignerError("refused", "the signing service answered with other agents than it was given");
    o.keys.moved(got.map((g) => ({ address: g.address.toLowerCase(), keyEnc: g.key })));
    moved += got.length;
  }
  return { moved, left };
}
