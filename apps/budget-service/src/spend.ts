// SpendController relay uç noktaları (kendi kontratımız; MetaMask/Coinbase gerektirmez, her cüzdanla çalışır).
//
//   POST /spend/grant     kullanıcının imzalı izni (+ isteğe bağlı permit, aynı işlemde) → zincire yazar, grantId döner;
//                         izin ücreti (tarife `/info` → fee.grant) imzaya dahil, sahipten ücret alıcısına
//   POST /spend/subgrant  orkestratörün imzalı alt izni (ücret üst iznin limitinden düşer)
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
  functionName: "permit" | "createGrantWithSig" | "createGrantWithPermit" | "createSubGrantWithSig" | "topUpWithSig" | "revokeWithSig";
  args: readonly unknown[];
};

// Zincir erişimi (testlerde sahte uygulama verilir).
export interface SpendChain {
  readGrant(grantId: bigint): Promise<GrantView | null>;
  /** Sahibin USDC bakiyesi (ücretsiz izinlerde spam koruması). */
  usdcBalance?(owner: Address): Promise<bigint>;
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
  // Ücret tarifesi (yoksa ücretsiz): doldurma (min + bps) ve izin/alt izin oluşturma (grant, sabit).
  fee?: FeeSchedule & { recipient: Address; grant: bigint };
  maxPerHour: number; // imzalayan başına saatte en fazla istek
  maxGrantsPerHour: number; // tüm kullanıcılar için saatte en fazla yeni izin (yeni anahtarlarla spam'e karşı)
  // İzin ücreti alınmayan agent'lar (ör. barındırılan facilitator'ın ücret toplayıcısı: alıcı zaten Allotr). Ücret
  // spam korumasıydı; yerine sahibin en az `minBalance` USDC tutması şartı (USDC'siz anahtarlarla bedava izin yok).
  feeFreeAgents?: { agents: Address[]; minBalance: bigint };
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

  /**
   * Gövdedeki ücret: tarife varsa en az `want` ve alıcı bizim ücret adresimiz; tarife yoksa 0. Hata mesajı ya da
   * { fee, feeRecipient } döner. (Ücretsiz gönderim = relay'in gas'ını bedavaya harcatmak; spam koruması da bu.)
   */
  const checkFee = (raw: unknown, rawTo: unknown, want: bigint): { error: string; status: 400 | 402 } | { fee: bigint; feeRecipient: Address } => {
    if (raw !== undefined && !isUint(raw)) return { error: "fee sayı olmalı", status: 400 };
    const fee = BigInt((raw as string | number | undefined) ?? 0);
    const feeRecipient = rawTo ? (typeof rawTo === "string" && isAddress(rawTo) ? getAddress(rawTo) : null) : zeroAddress;
    if (feeRecipient === null) return { error: "feeRecipient adres olmalı", status: 400 };
    if (o.fee && want === 0n && fee === 0n) return { fee, feeRecipient: zeroAddress }; // ücretsiz işlem
    if (o.fee) {
      if (fee < want || feeRecipient !== getAddress(o.fee.recipient))
        return { error: `gönderim ücreti eksik: ${want}, alıcı ${o.fee.recipient} (tarife /info)`, status: 402 };
    } else if (fee !== 0n) return { error: "bu relay ücret almıyor (fee 0 olmalı)", status: 400 };
    return { fee, feeRecipient };
  };

  // ── izin ──────────────────────────────────────────────────────────────
  app.post("/spend/grant", async (c) => {
    const b = (await c.req.json().catch(() => null)) as
      | { owner?: string; params?: ParamsIn; fee?: unknown; feeRecipient?: string | null; nonce?: string; deadline?: unknown; signature?: string; permit?: { value?: unknown; deadline?: unknown; signature?: string } }
      | null;
    const params = parseParams(b?.params);
    if (!b || !isAddress(b.owner ?? "") || !params || !isBytes32(b.nonce) || !isUint(b.deadline) || !isHex(b.signature))
      return c.json({ error: "gövde { owner, params, fee, feeRecipient, nonce, deadline, signature, permit? } olmalı" }, 400);
    if (b.permit && (!isUint(b.permit.value) || !isUint(b.permit.deadline) || !isHex(b.permit.signature)))
      return c.json({ error: "permit { value, deadline, signature } olmalı" }, 400);
    const free = !!o.feeFreeAgents?.agents.some((a) => getAddress(a) === params.agent);
    if (free && params.canDelegate) return c.json({ error: "ücretsiz izin alt izin veremez (canDelegate false olmalı)" }, 400);
    const f = checkFee(b.fee, b.feeRecipient, free ? 0n : (o.fee?.grant ?? 0n));
    if ("error" in f) return c.json({ error: f.error }, f.status);
    const owner = getAddress(b.owner!);
    if (limited(`grant:${owner}`, o.maxPerHour) || limited("grant:*", o.maxGrantsPerHour)) return c.json({ error: "hız sınırı" }, 429);
    if (free && f.fee === 0n) {
      const bal = o.spend.usdcBalance ? await o.spend.usdcBalance(owner) : 0n;
      if (bal < o.feeFreeAgents!.minBalance)
        return c.json({ error: `bu izin ücretsiz ama sahibin en az ${o.feeFreeAgents!.minBalance} (µUSDC) bakiyesi olmalı` }, 402);
    }

    return reply(c, await once(`grant:${b.signature}`, async () => {
      // Permit varsa izinle AYNI işlemde (createGrantWithPermit): simülasyon, ücret ödenemiyorsa (bakiye/izin yok)
      // başarısız olur ve hiçbir işlem gönderilmez. Ayrı permit işlemi göndermiyoruz: karşılıksız permit'lerle
      // relay'in gas'ı tüketilebilirdi. Permit'in harcayıcısı her zaman kontrat (imzadaki spender), token USDC.
      const base = [owner, o.usdc, params, f.fee, f.feeRecipient, b.nonce, BigInt(b.deadline as string), b.signature] as const;
      let call: SpendCall;
      if (b.permit) {
        const { v, r, s, yParity } = parseSignature(b.permit.signature as Hex);
        const permit = { value: BigInt(b.permit.value as string), deadline: BigInt(b.permit.deadline as string), v: Number(v ?? BigInt(yParity + 27)), r, s };
        call = { target: "controller", functionName: "createGrantWithPermit", args: [...base, permit] };
      } else call = { target: "controller", functionName: "createGrantWithSig", args: base };
      const r = await run(call);
      if (!r.ok) return { status: r.status, body: { error: r.error } };
      const grantId = await o.spend.confirmGrantCreated(r.txHash);
      if (grantId === null) return { status: 502, body: { error: "izin işlemi onaylanmadı", txHash: r.txHash } };
      o.log(`izin #${grantId}: ${owner} → ${params.agent}${f.fee ? ` + ücret ${f.fee}` : ""} (${r.txHash})`);
      return { status: 200, body: { grantId: grantId.toString(), txHash: r.txHash, fee: f.fee.toString() } };
    }));
  });

  // ── alt izin ──────────────────────────────────────────────────────────
  app.post("/spend/subgrant", async (c) => {
    const b = (await c.req.json().catch(() => null)) as { parentId?: unknown; params?: ParamsIn; fee?: unknown; feeRecipient?: string | null; nonce?: string; deadline?: unknown; signature?: string } | null;
    const params = parseParams(b?.params);
    if (!b || !isUint(b.parentId) || !params || !isBytes32(b.nonce) || !isUint(b.deadline) || !isHex(b.signature))
      return c.json({ error: "gövde { parentId, params, fee, feeRecipient, nonce, deadline, signature } olmalı" }, 400);
    const f = checkFee(b.fee, b.feeRecipient, o.fee?.grant ?? 0n);
    if ("error" in f) return c.json({ error: f.error }, f.status);
    const parent = await o.spend.readGrant(BigInt(b.parentId));
    if (!parent) return c.json({ error: "böyle bir izin yok" }, 404);
    if (limited(`grant:${parent.agent}`, o.maxPerHour) || limited("grant:*", o.maxGrantsPerHour)) return c.json({ error: "hız sınırı" }, 429);

    return reply(c, await once(`sub:${b.signature}`, async () => {
      const r = await run({ target: "controller", functionName: "createSubGrantWithSig", args: [BigInt(b.parentId as string), params, f.fee, f.feeRecipient, b.nonce, BigInt(b.deadline as string), b.signature] });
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
    const tf = checkFee(b.fee, b.feeRecipient, o.fee ? relayFee(amount, o.fee) : 0n);
    if ("error" in tf) return c.json({ error: tf.error }, tf.status);
    const { fee, feeRecipient } = tf;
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
