// SpendController relay uç noktaları (kendi kontratımız; MetaMask/Coinbase gerektirmez, her cüzdanla çalışır).
//
//   POST /spend/grant     kullanıcının imzalı permit'i (isteğe bağlı) + imzalı izni → zincire yazar, grantId döner
//   POST /spend/subgrant  orkestratörün imzalı alt izni
//   POST /spend/topup     agent'ın imzalı doldurması → para kullanıcıdan DOĞRUDAN agent'a (alıcı kontratta sabit);
//                         gönderim ücreti (tarife `/info`'da) imzaya dahil, sahipten ücret alıcısına gider
//   POST /spend/revoke    yetkili tarafın imzalı iptali (ETH'siz kullanıcı da iptal edebilsin)
//   POST /spend/refund    agent'ın EIP-3009 imzasıyla kalan para → SADECE iznin sahibine
//
// Güvenlik zincirde: her işlem imzalı, kontrat imzayı ve limitleri kendisi doğrular; relay hiçbir parayı
// yönlendiremez. Relay'in kendi kuralları gas'ı korumak için: tutar sınırı, hız sınırları, önce simülasyon,
// açık gas sınırı, aynı imzanın eşzamanlı ikinci gönderimini birleştirme.

import type { Hono } from "hono";
import { getAddress, isAddress, isHex, parseSignature, zeroAddress, type Address, type Hex } from "viem";
import { relayFee, type FeeSchedule } from "@allotr/spend-controller";
import type { Eip3009Auth, RelayChain, SimResult } from "./service.ts";

export type GrantView = { owner: Address; agent: Address; token: Address; revoked: boolean };

export type SpendCall = {
  target: "usdc" | "controller";
  functionName: "permit" | "createGrantWithSig" | "createSubGrantWithSig" | "topUpWithSig" | "revokeWithSig";
  args: readonly unknown[];
};

// Zincir erişimi (testlerde sahte uygulama verilir).
export interface SpendChain {
  readGrant(grantId: bigint): Promise<GrantView | null>;
  simulate(call: SpendCall): Promise<SimResult>;
  send(call: SpendCall): Promise<Hex>;
  /** İşlem başarılı mı ve GrantCreated olayındaki izin numarası. */
  confirmGrantCreated(txHash: Hex): Promise<bigint | null>;
}

export type SpendRouteOptions = {
  spend: SpendChain;
  chain: Pick<RelayChain, "simulateRefund" | "sendRefund" | "confirmTransfer" | "confirmSuccess">;
  usdc: Address;
  controller: Address; // SpendController adresi (permit'in harcayıcısı her zaman bu; istemciden alınmaz)
  maxTopUp: bigint;
  fee?: FeeSchedule & { recipient: Address }; // doldurma ücreti tarifesi (yoksa ücretsiz)
  maxPerHour: number; // imzalayan başına saatte en fazla istek
  maxGrantsPerHour: number; // tüm kullanıcılar için saatte en fazla yeni izin (yeni anahtarlarla spam'e karşı)
  now: () => number;
  log: (m: string) => void;
};

const UINT = /^(0|[1-9][0-9]{0,77})$/;
const isUint = (v: unknown): v is string | number => (typeof v === "string" && UINT.test(v)) || (typeof v === "number" && Number.isSafeInteger(v) && v >= 0);
const isBytes32 = (v: unknown): v is Hex => isHex(v) && (v as string).length === 66;

type ParamsIn = { agent?: string; periodLimit?: unknown; period?: unknown; totalLimit?: unknown; expiry?: unknown; canDelegate?: unknown };

function parseParams(p: ParamsIn | undefined) {
  if (!p || !isAddress(p.agent ?? "") || !isUint(p.periodLimit) || !isUint(p.period) || !isUint(p.totalLimit) || !isUint(p.expiry) || typeof p.canDelegate !== "boolean")
    return null;
  return {
    agent: getAddress(p.agent!),
    periodLimit: BigInt(p.periodLimit),
    period: Number(p.period),
    totalLimit: BigInt(p.totalLimit),
    expiry: Number(p.expiry),
    canDelegate: p.canDelegate,
  };
}

export function registerSpendRoutes(app: Hono, o: SpendRouteOptions) {
  const hits = new Map<string, number[]>();
  const inflight = new Map<string, Promise<{ status: number; body: unknown }>>();

  function limited(key: string, max: number): boolean {
    const t = o.now();
    const recent = (hits.get(key) ?? []).filter((x) => x > t - 3600);
    const over = recent.length >= max;
    if (!over) recent.push(t);
    hits.set(key, recent);
    return over;
  }

  // Aynı imza aynı anda iki kez gelirse tek işlem gönderilir, ikinci istek ilkinin sonucunu alır.
  async function once(key: string, job: () => Promise<{ status: number; body: unknown }>) {
    const existing = inflight.get(key);
    if (existing) return existing;
    const p = job().finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
  }

  async function run(call: SpendCall): Promise<{ ok: true; txHash: Hex } | { ok: false; status: number; error: string }> {
    const sim = await o.spend.simulate(call);
    if (!sim.ok) return { ok: false, status: 422, error: `zincir reddetti: ${sim.message}` };
    return { ok: true, txHash: await o.spend.send(call) };
  }

  const reply = (c: { json: (b: unknown, s: number) => Response }, r: { status: number; body: unknown }) => c.json(r.body, r.status);

  // ── izin ──────────────────────────────────────────────────────────────
  app.post("/spend/grant", async (c) => {
    const b = (await c.req.json().catch(() => null)) as
      | { owner?: string; params?: ParamsIn; nonce?: string; deadline?: unknown; signature?: string; permit?: { value?: unknown; deadline?: unknown; signature?: string } }
      | null;
    const params = parseParams(b?.params);
    if (!b || !isAddress(b.owner ?? "") || !params || !isBytes32(b.nonce) || !isUint(b.deadline) || !isHex(b.signature))
      return c.json({ error: "gövde { owner, params, nonce, deadline, signature, permit? } olmalı" }, 400);
    if (b.permit && (!isUint(b.permit.value) || !isUint(b.permit.deadline) || !isHex(b.permit.signature)))
      return c.json({ error: "permit { value, deadline, signature } olmalı" }, 400);
    const owner = getAddress(b.owner!);
    if (limited(`grant:${owner}`, o.maxPerHour) || limited("grant:*", o.maxGrantsPerHour)) return c.json({ error: "hız sınırı" }, 429);

    return reply(c, await once(`grant:${b.signature}`, async () => {
      let permitTx: Hex | undefined;
      if (b.permit) {
        const { v, r, s, yParity } = parseSignature(b.permit.signature as Hex);
        const permitCall: SpendCall = {
          target: "usdc", functionName: "permit",
          args: [owner, o.controller, BigInt(b.permit.value as string), BigInt(b.permit.deadline as string), Number(v ?? BigInt(yParity + 27)), r, s],
        };
        const pr = await run(permitCall);
        if (!pr.ok) return { status: pr.status, body: { error: `permit: ${pr.error}` } };
        if (!(await o.chain.confirmSuccess(pr.txHash))) return { status: 502, body: { error: "permit işlemi onaylanmadı", txHash: pr.txHash } };
        permitTx = pr.txHash;
      }
      const call: SpendCall = {
        target: "controller", functionName: "createGrantWithSig",
        args: [owner, o.usdc, params, b.nonce, BigInt(b.deadline as string), b.signature],
      };
      const r = await run(call);
      if (!r.ok) return { status: r.status, body: { error: r.error, permitTx } };
      const grantId = await o.spend.confirmGrantCreated(r.txHash);
      if (grantId === null) return { status: 502, body: { error: "izin işlemi onaylanmadı", txHash: r.txHash, permitTx } };
      o.log(`izin #${grantId}: ${owner} → ${params.agent} (${r.txHash})`);
      return { status: 200, body: { grantId: grantId.toString(), txHash: r.txHash, permitTx } };
    }));
  });

  // ── alt izin ──────────────────────────────────────────────────────────
  app.post("/spend/subgrant", async (c) => {
    const b = (await c.req.json().catch(() => null)) as { parentId?: unknown; params?: ParamsIn; nonce?: string; deadline?: unknown; signature?: string } | null;
    const params = parseParams(b?.params);
    if (!b || !isUint(b.parentId) || !params || !isBytes32(b.nonce) || !isUint(b.deadline) || !isHex(b.signature))
      return c.json({ error: "gövde { parentId, params, nonce, deadline, signature } olmalı" }, 400);
    const parent = await o.spend.readGrant(BigInt(b.parentId));
    if (!parent) return c.json({ error: "böyle bir izin yok" }, 404);
    if (limited(`grant:${parent.agent}`, o.maxPerHour) || limited("grant:*", o.maxGrantsPerHour)) return c.json({ error: "hız sınırı" }, 429);

    return reply(c, await once(`sub:${b.signature}`, async () => {
      const r = await run({ target: "controller", functionName: "createSubGrantWithSig", args: [BigInt(b.parentId as string), params, b.nonce, BigInt(b.deadline as string), b.signature] });
      if (!r.ok) return { status: r.status, body: { error: r.error } };
      const grantId = await o.spend.confirmGrantCreated(r.txHash);
      if (grantId === null) return { status: 502, body: { error: "alt izin işlemi onaylanmadı", txHash: r.txHash } };
      o.log(`alt izin #${grantId} (üst #${b.parentId}) → ${params.agent} (${r.txHash})`);
      return { status: 200, body: { grantId: grantId.toString(), txHash: r.txHash } };
    }));
  });

  // ── doldurma ──────────────────────────────────────────────────────────
  app.post("/spend/topup", async (c) => {
    const b = (await c.req.json().catch(() => null)) as { grantId?: unknown; amount?: unknown; fee?: unknown; feeRecipient?: string | null; nonce?: string; deadline?: unknown; signature?: string } | null;
    if (!b || !isUint(b.grantId) || !isUint(b.amount) || !isBytes32(b.nonce) || !isUint(b.deadline) || !isHex(b.signature))
      return c.json({ error: "gövde { grantId, amount, fee, feeRecipient, nonce, deadline, signature } olmalı" }, 400);
    const amount = BigInt(b.amount);
    if (amount === 0n || amount > o.maxTopUp) return c.json({ error: `tek doldurma 0'dan büyük ve en fazla ${o.maxTopUp} olmalı` }, 400);
    // Ücret: tarife varsa en az tarife kadar ve alıcı bizim ücret adresimiz olmalı (yoksa gas'ı bedavaya gönderirdik).
    if (b.fee !== undefined && !isUint(b.fee)) return c.json({ error: "fee sayı olmalı" }, 400);
    const fee = BigInt(b.fee ?? 0);
    const feeRecipient = b.feeRecipient ? (isAddress(b.feeRecipient) ? getAddress(b.feeRecipient) : null) : zeroAddress;
    if (feeRecipient === null) return c.json({ error: "feeRecipient adres olmalı" }, 400);
    if (o.fee) {
      const want = relayFee(amount, o.fee);
      if (fee < want || feeRecipient !== getAddress(o.fee.recipient))
        return c.json({ error: `gönderim ücreti eksik: bu doldurma için ${want}, alıcı ${o.fee.recipient} (tarife /info)` }, 402);
    } else if (fee !== 0n) return c.json({ error: "bu relay ücret almıyor (fee 0 olmalı)" }, 400);
    const grant = await o.spend.readGrant(BigInt(b.grantId));
    if (!grant) return c.json({ error: "böyle bir izin yok" }, 404);
    if (getAddress(grant.token) !== getAddress(o.usdc)) return c.json({ error: "bu relay sadece USDC izinlerini taşır" }, 400);
    if (limited(`agent:${grant.agent}`, o.maxPerHour)) return c.json({ error: "hız sınırı: biraz sonra tekrar dene" }, 429);

    return reply(c, await once(`topup:${b.signature}`, async () => {
      const r = await run({ target: "controller", functionName: "topUpWithSig", args: [BigInt(b.grantId as string), amount, fee, feeRecipient, b.nonce, BigInt(b.deadline as string), b.signature] });
      if (!r.ok) return { status: r.status, body: { error: r.error } };
      if (!(await o.chain.confirmTransfer(r.txHash, grant.owner, grant.agent, amount)))
        return { status: 502, body: { error: "işlem onaylanmadı ya da beklenen transfer yok", txHash: r.txHash } };
      o.log(`doldurma #${b.grantId}: ${grant.agent} ← ${amount}${fee ? ` + ücret ${fee}` : ""} (${r.txHash})`);
      return { status: 200, body: { txHash: r.txHash, agent: grant.agent, amount: amount.toString(), fee: fee.toString() } };
    }));
  });

  // ── iptal ─────────────────────────────────────────────────────────────
  app.post("/spend/revoke", async (c) => {
    const b = (await c.req.json().catch(() => null)) as { grantId?: unknown; signer?: string; nonce?: string; deadline?: unknown; signature?: string } | null;
    if (!b || !isUint(b.grantId) || !isAddress(b.signer ?? "") || !isBytes32(b.nonce) || !isUint(b.deadline) || !isHex(b.signature))
      return c.json({ error: "gövde { grantId, signer, nonce, deadline, signature } olmalı" }, 400);
    const signer = getAddress(b.signer!);
    if (limited(`revoke:${signer}`, o.maxPerHour)) return c.json({ error: "hız sınırı" }, 429);
    return reply(c, await once(`revoke:${b.signature}`, async () => {
      const r = await run({ target: "controller", functionName: "revokeWithSig", args: [BigInt(b.grantId as string), signer, b.nonce, BigInt(b.deadline as string), b.signature] });
      if (!r.ok) return { status: r.status, body: { error: r.error } };
      if (!(await o.chain.confirmSuccess(r.txHash))) return { status: 502, body: { error: "iptal işlemi onaylanmadı", txHash: r.txHash } };
      o.log(`iptal #${b.grantId} (${signer}, ${r.txHash})`);
      return { status: 200, body: { txHash: r.txHash } };
    }));
  });

  // ── iade ──────────────────────────────────────────────────────────────
  app.post("/spend/refund", async (c) => {
    const b = (await c.req.json().catch(() => null)) as { grantId?: unknown; authorization?: Record<string, unknown>; signature?: string } | null;
    const a = b?.authorization;
    if (!b || !isUint(b.grantId) || !a || !isAddress(String(a.from)) || !isAddress(String(a.to)) || !isUint(a.value) || !isUint(a.validAfter) || !isUint(a.validBefore) || !isBytes32(a.nonce) || !isHex(b.signature))
      return c.json({ error: "gövde { grantId, authorization, signature } olmalı" }, 400);
    const grant = await o.spend.readGrant(BigInt(b.grantId));
    if (!grant) return c.json({ error: "böyle bir izin yok" }, 404);
    // İade SADECE iznin agent'ından iznin sahibine gidebilir.
    if (getAddress(String(a.from)) !== getAddress(grant.agent)) return c.json({ error: "iade iznin agent'ının cüzdanından olmalı" }, 400);
    if (getAddress(String(a.to)) !== getAddress(grant.owner)) return c.json({ error: "iade sadece iznin sahibine yapılabilir" }, 400);
    if (limited(`agent:${grant.agent}`, o.maxPerHour)) return c.json({ error: "hız sınırı" }, 429);

    const auth: Eip3009Auth = {
      from: grant.agent, to: grant.owner, value: BigInt(a.value as string), validAfter: BigInt(a.validAfter as string),
      validBefore: BigInt(a.validBefore as string), nonce: a.nonce as Hex,
    };
    return reply(c, await once(`refund:${b.signature}`, async () => {
      const sim = await o.chain.simulateRefund(auth, b.signature as Hex);
      if (!sim.ok) return { status: 422, body: { error: `zincir reddetti: ${sim.message}` } };
      const txHash = await o.chain.sendRefund(auth, b.signature as Hex);
      if (!(await o.chain.confirmTransfer(txHash, grant.agent, grant.owner, auth.value))) return { status: 502, body: { error: "işlem onaylanmadı", txHash } };
      o.log(`iade #${b.grantId}: ${grant.agent} → ${grant.owner} ${auth.value} (${txHash})`);
      return { status: 200, body: { txHash, to: grant.owner, amount: auth.value.toString() } };
    }));
  });
}
