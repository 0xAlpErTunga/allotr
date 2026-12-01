// SpendController relay uç noktaları (kendi kontratımız; MetaMask/Coinbase gerektirmez, her cüzdanla çalışır).
//
//   POST /spend/grant     kullanıcının imzalı izni (+ isteğe bağlı permit, aynı işlemde) → zincire yazar, grantId döner;
//                         izin ücreti (tarife `/info` → fee.grant) imzaya dahil, sahipten ücret alıcısına
//   POST /spend/subgrant  orkestratörün imzalı alt izni (ücret üst iznin limitinden düşer)
//   GET  /spend/fee       agent'ın birikmiş kullanım ücreti (borç = %bps × harcanan − ödenen; harcanan zincirdeki çıkan transferlerden, `fee-ledger`)
//   POST /spend/topup     agent'ın imzalı doldurması → para kullanıcıdan DOĞRUDAN agent'a (alıcı kontratta sabit);
//                         ücret = agent'ın birikmiş borcu (harcadığının %bps'i), imzaya dahil, sahipten ücret alıcısına
//                         gider. Defter yoksa eski tarife: doldurulan tutarın %bps'i.
//   POST /spend/revoke    yetkili tarafın imzalı iptali (ETH'siz kullanıcı da iptal edebilsin)
//   POST /spend/refund    agent'ın EIP-3009 imzasıyla kalan para → SADECE iznin sahibine; birikmiş borç varsa ayrı bir
//                         EIP-3009 imzasıyla (agent → ücret alıcısı) önce o gönderilir. İade kendisi ücretsiz.
//
// Güvenlik zincirde: her işlem imzalı, kontrat imzayı ve limitleri kendisi doğrular; relay hiçbir parayı
// yönlendiremez. Relay'in kendi kuralları gas'ı korumak için: tutar sınırı, hız sınırları, önce simülasyon,
// açık gas sınırı, aynı imzanın eşzamanlı ikinci gönderimini birleştirme.

import type { Hono } from "hono";
import { getAddress, isAddress, isHex, parseSignature, zeroAddress, type Address, type Hex } from "viem";
import { relayFee, type FeeSchedule, type UsageFeeLedger } from "@allotr/spend-controller";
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
  // Kullanım ücreti defteri: verilirse doldurma ücreti tutardan değil agent'ın harcadığından (borç), iadede de kesilir.
  // Kayıt okunamazsa (RPC hatası) ücret istenmez: borç toplamlı olduğu için silinmez, sonraki işleme devreder.
  usage?: UsageFeeLedger;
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

  // Agent'ın borcu; defter okunamazsa 0 (kullanıcı aleyhine hata yapma: borç silinmez, sonra alınır).
  async function owedOf(agent: Address): Promise<bigint> {
    try {
      return (await o.usage!.owed(agent)).owed;
    } catch (e) {
      o.log(`kullanım ücreti okunamadı (${agent}), bu işlemde ücret istenmiyor: ${(e as Error).message}`);
      return 0n;
    }
  }

  // ── kullanım ücreti ───────────────────────────────────────────────────
  // Herkese açık (agent adresi zaten zincirde görünür). İstemci imzalamadan önce buradan okur.
  app.get("/spend/fee", async (c) => {
    const agent = c.req.query("agent") ?? "";
    if (!isAddress(agent)) return c.json({ error: "agent adresi gerekli" }, 400);
    if (!o.fee) return c.json({ basis: "none", owed: "0", spent: "0", paid: "0", bps: 0, recipient: null });
    if (!o.usage) return c.json({ error: "bu relay ücreti doldurulan tutardan alır (tarife /info)" }, 404);
    if (limited(`fee:${getAddress(agent)}`, o.maxPerHour * 10)) return c.json({ error: "hız sınırı" }, 429);
    try {
      const u = await o.usage.owed(getAddress(agent));
      return c.json({ basis: "spent", owed: u.owed.toString(), spent: u.spent.toString(), paid: u.paid.toString(), bps: o.usage.bps, recipient: o.usage.recipient });
    } catch (e) {
      return c.json({ error: `ücret zincirden okunamadı: ${(e as Error).message}` }, 503);
    }
  });

  // ── doldurma ──────────────────────────────────────────────────────────
  app.post("/spend/topup", async (c) => {
    const b = (await c.req.json().catch(() => null)) as { grantId?: unknown; amount?: unknown; fee?: unknown; feeRecipient?: string | null; nonce?: string; deadline?: unknown; signature?: string } | null;
    if (!b || !isUint(b.grantId) || !isUint(b.amount) || !isBytes32(b.nonce) || !isUint(b.deadline) || !isHex(b.signature))
      return c.json({ error: "gövde { grantId, amount, fee, feeRecipient, nonce, deadline, signature } olmalı" }, 400);
    const amount = BigInt(b.amount);
    if (amount === 0n || amount > o.maxTopUp) return c.json({ error: `tek doldurma 0'dan büyük ve en fazla ${o.maxTopUp} olmalı` }, 400);
    const grant = await o.spend.readGrant(BigInt(b.grantId));
    if (!grant) return c.json({ error: "böyle bir izin yok" }, 404);
    if (getAddress(grant.token) !== getAddress(o.usdc)) return c.json({ error: "bu relay sadece USDC izinlerini taşır" }, 400);
    const want = !o.fee ? 0n : o.usage ? await owedOf(grant.agent) : relayFee(amount, o.fee);
    const tf = checkFee(b.fee, b.feeRecipient, want);
    if ("error" in tf) return c.json({ error: tf.error, owed: want.toString() }, tf.status);
    const { fee, feeRecipient } = tf;
    if (limited(`agent:${grant.agent}`, o.maxPerHour)) return c.json({ error: "hız sınırı: biraz sonra tekrar dene" }, 429);

    return reply(c, await once(`topup:${b.signature}`, async () => {
      const r = await run({ target: "controller", functionName: "topUpWithSig", args: [BigInt(b.grantId as string), amount, fee, feeRecipient, b.nonce, BigInt(b.deadline as string), b.signature] });
      if (!r.ok) return { status: r.status, body: { error: r.error } };
      if (!(await o.chain.confirmTransfer(r.txHash, grant.owner, grant.agent, amount)))
        return { status: 502, body: { error: "işlem onaylanmadı ya da beklenen transfer yok", txHash: r.txHash } };
      o.usage?.recordTopUp(grant.agent, grant.owner, fee);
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
    const b = (await c.req.json().catch(() => null)) as { grantId?: unknown; authorization?: Record<string, unknown>; signature?: string; fee?: { authorization?: Record<string, unknown>; signature?: string } } | null;
    const a = b?.authorization;
    const validAuth = (x: Record<string, unknown> | undefined, sig: unknown): x is Record<string, unknown> =>
      !!x && isAddress(String(x.from)) && isAddress(String(x.to)) && isUint(x.value) && isUint(x.validAfter) && isUint(x.validBefore) && isBytes32(x.nonce) && isHex(sig);
    if (!b || !isUint(b.grantId) || !validAuth(a, b.signature) || (b.fee !== undefined && !validAuth(b.fee.authorization, b.fee.signature)))
      return c.json({ error: "gövde { grantId, authorization, signature, fee?: { authorization, signature } } olmalı" }, 400);
    const grant = await o.spend.readGrant(BigInt(b.grantId));
    if (!grant) return c.json({ error: "böyle bir izin yok" }, 404);
    // İade SADECE iznin agent'ından iznin sahibine gidebilir.
    if (getAddress(String(a.from)) !== getAddress(grant.agent)) return c.json({ error: "iade iznin agent'ının cüzdanından olmalı" }, 400);
    if (getAddress(String(a.to)) !== getAddress(grant.owner)) return c.json({ error: "iade sadece iznin sahibine yapılabilir" }, 400);
    if (limited(`agent:${grant.agent}`, o.maxPerHour)) return c.json({ error: "hız sınırı" }, 429);

    const toAuth = (x: Record<string, unknown>, to: Address): Eip3009Auth => ({
      from: grant.agent, to, value: BigInt(x.value as string), validAfter: BigInt(x.validAfter as string),
      validBefore: BigInt(x.validBefore as string), nonce: x.nonce as Hex,
    });
    const auth = toAuth(a, grant.owner);

    // Birikmiş kullanım ücreti: iadeden önce, cüzdandaki paradan. İade + ücret bakiyeyi aşamaz; borç varsa ücret
    // imzası en az min(borç, bakiye) olmalı (yoksa ücretten kaçmak için bütün bakiye iade edilebilirdi).
    let feeAuth: Eip3009Auth | undefined;
    if (o.fee && o.usage) {
      const owed = await owedOf(grant.agent);
      const balance = o.spend.usdcBalance ? await o.spend.usdcBalance(grant.agent) : auth.value;
      const need = owed < balance ? owed : balance;
      if (b.fee) {
        if (getAddress(String(b.fee.authorization!.from)) !== getAddress(grant.agent) || getAddress(String(b.fee.authorization!.to)) !== o.usage.recipient)
          return c.json({ error: `ücret imzası agent'tan ${o.usage.recipient} adresine olmalı` }, 400);
        feeAuth = toAuth(b.fee.authorization!, o.usage.recipient);
      }
      const paying = feeAuth?.value ?? 0n;
      if (paying < need) return c.json({ error: `birikmiş kullanım ücreti ${need} iadeden önce ödenmeli (GET /spend/fee)`, owed: need.toString() }, 402);
      if (auth.value + paying > balance) return c.json({ error: "iade + ücret cüzdan bakiyesini aşıyor" }, 400);
    } else if (b.fee) return c.json({ error: "bu relay iadede ücret almıyor" }, 400);

    return reply(c, await once(`refund:${b.signature}`, async () => {
      let feeTx: Hex | undefined;
      if (feeAuth && feeAuth.value > 0n) {
        const fs = await o.chain.simulateRefund(feeAuth, b.fee!.signature as Hex);
        if (!fs.ok) return { status: 422, body: { error: `ücret işlemini zincir reddetti: ${fs.message}` } };
        feeTx = await o.chain.sendRefund(feeAuth, b.fee!.signature as Hex);
        if (!(await o.chain.confirmTransfer(feeTx, grant.agent, feeAuth.to, feeAuth.value)))
          return { status: 502, body: { error: "ücret işlemi onaylanmadı", txHash: feeTx } };
        o.usage!.recordRefund(grant.agent, grant.owner, feeAuth.value);
        o.log(`iade öncesi kullanım ücreti: ${grant.agent} → ${feeAuth.to} ${feeAuth.value} (${feeTx})`);
      }
      // Borç bakiyeye eşit ya da büyükse bakiyenin tamamı ücrete gider: iade edilecek bir şey kalmaz.
      if (auth.value === 0n) {
        if (!feeTx) return { status: 400, body: { error: "iade tutarı 0" } };
        return { status: 200, body: { txHash: feeTx, to: grant.owner, amount: "0", fee: feeAuth!.value.toString() } };
      }
      const sim = await o.chain.simulateRefund(auth, b.signature as Hex);
      if (!sim.ok) return { status: 422, body: { error: `zincir reddetti: ${sim.message}` } };
      const txHash = await o.chain.sendRefund(auth, b.signature as Hex);
      if (!(await o.chain.confirmTransfer(txHash, grant.agent, grant.owner, auth.value))) return { status: 502, body: { error: "işlem onaylanmadı", txHash } };
      o.usage?.recordRefund(grant.agent, grant.owner, 0n);
      o.log(`iade #${b.grantId}: ${grant.agent} → ${grant.owner} ${auth.value} (${txHash})`);
      return { status: 200, body: { txHash, to: grant.owner, amount: auth.value.toString(), fee: (feeAuth?.value ?? 0n).toString() } };
    }));
  });
}
