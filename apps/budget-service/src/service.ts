// 40two bütçe hizmeti: İSTEĞE BAĞLI ek hizmet. Facilitator'dan tamamen ayrı (kendi relayer cüzdanı).
//
// Agent'lar bize bağımlı değildir: doldurmayı kendileri de gönderebilir (selfTopUpper). Bu servis, ETH tutmak
// istemeyenler için doldurmayı ve kalan paranın iadesini onlar adına zincire yazar, gas'ı öder.
//
//   GET  /info    → relayer adresi ve sınırlar
//   POST /topup   → agent'ın tek seferlik yaprağıyla kullanıcının cüzdanından agent'a para (delegasyon)
//   POST /refund  → agent'ın harcama cüzdanındaki kalan parayı KULLANICIYA geri gönderir (EIP-3009)
//
// Gas'ı biz ödediğimiz için kötüye kullanıma karşı sıkı kurallar:
//   - /topup sadece "kullanıcı → yaprağı imzalayan agent'ın kendisi" transferini yapar; çağrıyı BİZ kurarız.
//   - /refund sadece "agent → zincirin kökündeki kullanıcı" transferini gönderir.
//   - Tutar sınırı, agent başına hız sınırı, önce simülasyon, açık gas sınırı.

import { Hono } from "hono";
import { decodeDelegations } from "@metamask/smart-accounts-kit/utils";
import { getAddress, isAddress, isHex, keccak256, type Address, type Hex } from "viem";
import { DELEGATION_MANAGER, SINGLE_DEFAULT_MODE, topUpExecution } from "@40two/delegation";

export type SimResult = { ok: true } | { ok: false; message: string };

export type Eip3009Auth = { from: Address; to: Address; value: bigint; validAfter: bigint; validBefore: bigint; nonce: Hex };

// Zincir erişimi (testlerde sahte uygulama verilir).
export interface RelayChain {
  simulateRedeem(contexts: Hex[], modes: Hex[], executions: Hex[]): Promise<SimResult>;
  sendRedeem(contexts: Hex[], modes: Hex[], executions: Hex[]): Promise<Hex>;
  simulateRefund(auth: Eip3009Auth, signature: Hex): Promise<SimResult>;
  sendRefund(auth: Eip3009Auth, signature: Hex): Promise<Hex>;
  // İşlem onaylandı mı ve makbuzda tam beklenen USDC transferi (from → to, amount) var mı?
  confirmTransfer(txHash: Hex, from: Address, to: Address, amount: bigint): Promise<boolean>;
}

export type BudgetServiceOptions = {
  relayer: Address;
  chain: RelayChain;
  maxTopUp: bigint; // tek doldurmada en fazla
  maxPerHour: number; // agent başına saatte en fazla doldurma/iade isteği
  now?: () => number;
  log?: (m: string) => void;
};

const DECIMAL = /^[1-9][0-9]{0,30}$/;

export function createBudgetService(opts: BudgetServiceOptions) {
  const app = new Hono();
  const now = opts.now ?? (() => Math.floor(Date.now() / 1000));
  const log = opts.log ?? (() => {});
  const hits = new Map<string, number[]>(); // agent → istek zamanları (hız sınırı)
  const inflight = new Map<Hex, Promise<{ status: number; body: unknown }>>(); // aynı yaprak iki kez gönderilmesin

  function rateLimited(agent: Address): boolean {
    const t = now();
    const recent = (hits.get(agent) ?? []).filter((x) => x > t - 3600);
    if (recent.length >= opts.maxPerHour) {
      hits.set(agent, recent);
      return true;
    }
    recent.push(t);
    hits.set(agent, recent);
    return false;
  }

  app.get("/info", (c) =>
    c.json({ relayer: opts.relayer, delegationManager: DELEGATION_MANAGER, maxTopUp: opts.maxTopUp.toString(), maxPerHour: opts.maxPerHour }),
  );

  app.post("/topup", async (c) => {
    const body = (await c.req.json().catch(() => null)) as
      | { delegationManager?: string; permissionContext?: string; delegator?: string; amount?: string }
      | null;
    if (!body || !isHex(body.permissionContext) || !isAddress(body.delegator ?? "") || !DECIMAL.test(body.amount ?? ""))
      return c.json({ error: "gövde { delegationManager, permissionContext, delegator, amount } olmalı" }, 400);
    if (getAddress(body.delegationManager ?? "0x0000000000000000000000000000000000000000") !== getAddress(DELEGATION_MANAGER))
      return c.json({ error: "desteklenmeyen DelegationManager" }, 400);

    const amount = BigInt(body.amount!);
    if (amount > opts.maxTopUp) return c.json({ error: `tek doldurma en fazla ${opts.maxTopUp}` }, 400);

    let chain;
    try {
      chain = decodeDelegations(body.permissionContext);
    } catch {
      return c.json({ error: "permissionContext çözülemedi" }, 400);
    }
    if (chain.length < 2) return c.json({ error: "zincir en az yaprak + kök içermeli" }, 400);
    const leaf = chain[0];
    if (getAddress(leaf.delegate) !== getAddress(opts.relayer)) return c.json({ error: "yaprak bu relay'e verilmemiş" }, 400);
    if (getAddress(chain[chain.length - 1].delegator) !== getAddress(body.delegator!))
      return c.json({ error: "delegator zincirin köküyle uyuşmuyor" }, 400);

    // Para SADECE yaprağı imzalayan agent'ın kendisine gider; çağrıyı istemciden almıyor, biz kuruyoruz.
    const agent = getAddress(leaf.delegator);
    if (rateLimited(agent)) return c.json({ error: "hız sınırı: biraz sonra tekrar dene" }, 429);

    const key = keccak256(body.permissionContext);
    const existing = inflight.get(key);
    if (existing) {
      const r = await existing;
      return c.json(r.body as object, r.status as 200);
    }
    const job = (async () => {
      const args: [Hex[], Hex[], Hex[]] = [[body.permissionContext as Hex], [SINGLE_DEFAULT_MODE], [topUpExecution(agent, amount)]];
      const sim = await opts.chain.simulateRedeem(...args);
      if (!sim.ok) return { status: 422, body: { error: `zincir reddetti: ${sim.message}` } };
      const txHash = await opts.chain.sendRedeem(...args);
      const ok = await opts.chain.confirmTransfer(txHash, getAddress(body.delegator!), agent, amount);
      if (!ok) return { status: 502, body: { error: "işlem onaylanmadı ya da beklenen transfer yok", txHash } };
      log(`doldurma: ${agent} ← ${amount} (${txHash})`);
      return { status: 200, body: { txHash, agent, amount: amount.toString() } };
    })();
    inflight.set(key, job);
    const r = await job;
    if (r.status !== 200) inflight.delete(key); // başarısızsa tekrar denenebilsin
    return c.json(r.body as object, r.status as 200);
  });

  app.post("/refund", async (c) => {
    const body = (await c.req.json().catch(() => null)) as
      | { authorization?: Record<string, string>; signature?: string; agentChain?: string }
      | null;
    const a = body?.authorization;
    if (!a || !isHex(body?.signature) || !isHex(body?.agentChain) || !isAddress(a.from ?? "") || !isAddress(a.to ?? "") || !isHex(a.nonce))
      return c.json({ error: "gövde { authorization, signature, agentChain } olmalı" }, 400);

    let chain;
    try {
      chain = decodeDelegations(body!.agentChain as Hex);
    } catch {
      return c.json({ error: "agentChain çözülemedi" }, 400);
    }
    // İade SADECE agent'tan, zincirinin kökündeki kullanıcıya gidebilir.
    const agent = getAddress(chain[0].delegate);
    const owner = getAddress(chain[chain.length - 1].delegator);
    if (getAddress(a.from) !== agent) return c.json({ error: "iade agent'ın kendi cüzdanından olmalı" }, 400);
    if (getAddress(a.to) !== owner) return c.json({ error: "iade sadece kullanıcının (zincirin kökü) cüzdanına yapılabilir" }, 400);
    if (rateLimited(agent)) return c.json({ error: "hız sınırı" }, 429);

    const auth: Eip3009Auth = {
      from: agent, to: owner, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore), nonce: a.nonce as Hex,
    };
    const sim = await opts.chain.simulateRefund(auth, body!.signature as Hex);
    if (!sim.ok) return c.json({ error: `zincir reddetti: ${sim.message}` }, 422);
    const txHash = await opts.chain.sendRefund(auth, body!.signature as Hex);
    if (!(await opts.chain.confirmTransfer(txHash, agent, owner, auth.value)))
      return c.json({ error: "işlem onaylanmadı", txHash }, 502);
    log(`iade: ${agent} → ${owner} ${auth.value} (${txHash})`);
    return c.json({ txHash, to: owner, amount: auth.value.toString() });
  });

  return app;
}
