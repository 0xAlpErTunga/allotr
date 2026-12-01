// Allotr SpendController ile izin (varsayılan yol): HER cüzdanla çalışır, kullanıcının ETH tutması gerekmez.
//
//   1. permit (EIP-2612 imzası): allowance = aktif izinlerin kalan bütçeleri + bu iznin bütçesi (+ izin ücreti). USDC permit
//      allowance'ı EKLEMEZ, baştan yazar; sadece yeni bütçeyle imzalatmak kullanıcının diğer izinlerini aç bırakırdı.
//   2. izin (EIP-712 imzası): agent'a günlük + TOPLAM limit (= bütçe) + bitiş tarihi + relay'in izin ücreti (imzalı).
//      Toplam limit zorunlu: allowance bütün izinlerde ortak bir havuz; toplam limiti olmayan izin zamanla diğer
//      izinlerin payını da harcayabilirdi. Toplam limitle her izin kendi bütçesiyle sınırlı (kontrat uygular).
//   İki imza bütçe hizmetine (relay) gider; relay TEK işlemde zincire yazar ve gas'ı öder, karşılığında izin ücretini
//   alır (tarife relay'in /info'sunda). Relay paraya dokunamaz: kontrat imzaları ve limitleri kendisi doğrular, para
//   sadece izindeki agent'a, ücret sadece imzalanan alıcıya gidebilir.
//
// İzinler zincirden okunur (Multicall3 ile toplu getGrant); tarayıcı depolamasına güvenilmez.

import { useEffect, useState } from "react";
import { erc20Abi, formatUnits, getAddress, isAddress, parseUnits, type Address, type Hex } from "viem";
import { usePublicClient, useReadContract, useSignTypedData } from "wagmi";
import { USDC, randomNonce } from "@allotr/shared";
import {
  SPEND_CONTROLLER, allowanceBase, createGrantTypedData, parseRelayFee, readOwnerGrants, revokeTypedData, spendControllerAbi, usdcPermitAbi, usdcPermitTypedData,
  type Grant, type GrantParams, type RelayFee,
} from "@allotr/spend-controller";

// Panelde (aynı köken) relay "/relay" altından yönlendirilir; yerel sayfada doğrudan.
const RELAY = import.meta.env.MODE === "hosted" ? "/relay" : ((import.meta.env.VITE_BUDGET_URL as string | undefined) ?? "http://localhost:4030");
const EXPLORER = "https://sepolia.basescan.org";
const fmt = (v: bigint) => formatUnits(v, USDC.decimals);
const toJson = (b: unknown) => JSON.stringify(b, (_k, v) => (typeof v === "bigint" ? v.toString() : v));

async function relay<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`${RELAY}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: toJson(body) });
  const json = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(json.error ?? `relay HTTP ${res.status}`);
  return json;
}

const usdcInput = (s: string) => (/^\d+(\.\d{1,6})?$/.test(s.trim()) ? parseUnits(s.trim(), USDC.decimals) : null);

export function SpendGrant({ address, describeError, onGranted, fixedAgent, title, defaults, allowDelegate = true, intro }: {
  address: Address; describeError: (e: unknown) => string; onGranted: (grantId: string) => void;
  fixedAgent?: Address; // panelde: hesabın orkestratörü ya da facilitator ücret toplayıcısı (kullanıcı değiştiremez)
  title?: string;
  defaults?: { daily?: string; budget?: string; days?: number };
  allowDelegate?: boolean; // "alt agent'lara pay verebilir" seçeneği gösterilsin mi (ücret izninde hayır)
  intro?: React.ReactNode;
}) {
  const pub = usePublicClient();
  const { signTypedDataAsync } = useSignTypedData();
  const allowance = useReadContract({ address: USDC.address, abi: erc20Abi, functionName: "allowance", args: [address, SPEND_CONTROLLER] });

  const [agent, setAgent] = useState<string>(fixedAgent ?? import.meta.env.VITE_DEFAULT_AGENT ?? "");
  const [daily, setDaily] = useState(defaults?.daily ?? "1");
  const [days, setDays] = useState(defaults?.days ?? 30);
  const [budget, setBudget] = useState(defaults?.budget ?? "5");
  const [canDelegate, setCanDelegate] = useState(false);
  const [step, setStep] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ grantId: string; txHash: string } | null>(null);
  // Relay'in ücret tarifesi (undefined: yükleniyor, null: ücret yok). İzin ücreti imzaya girer, kullanıcı imzalamadan görür.
  const [fee, setFee] = useState<RelayFee | null | undefined>(undefined);
  const [freeAgents, setFreeAgents] = useState<string[]>([]);
  useEffect(() => {
    fetch(`${RELAY}/info`)
      .then((r) => r.json())
      .then((j: { fee?: Parameters<typeof parseRelayFee>[0]; feeFreeAgents?: { agents: string[] } | null }) => {
        setFee(parseRelayFee(j.fee));
        setFreeAgents((j.feeFreeAgents?.agents ?? []).map((a) => a.toLowerCase()));
      })
      .catch((e) => setError(`relay tarifesi okunamadı: ${describeError(e)}`));
  }, []);
  // Relay'in ücretsiz listesindeki agent'lara (ör. facilitator ücret toplayıcısı) izin ücreti alınmaz.
  const free = isAddress(agent) && freeAgents.includes(agent.toLowerCase());
  const grantFee = free ? 0n : (fee?.grant ?? 0n);
  const feeTo = free ? undefined : fee?.recipient;

  const dailyV = usdcInput(daily);
  const budgetV = usdcInput(budget);
  const valid = fee !== undefined && isAddress(agent) && dailyV !== null && budgetV !== null && budgetV > 0n && days > 0 && allowance.data !== undefined;

  async function grant() {
    if (!valid || !pub) return;
    setError(null);
    setDone(null);
    try {
      const now = Math.floor(Date.now() / 1000);
      const deadline = BigInt(now + 900);

      setStep("1/2 · Cüzdanında permit imzası bekleniyor (para hareket etmez)…");
      const permitNonce = await pub.readContract({ address: USDC.address, abi: usdcPermitAbi, functionName: "nonces", args: [address] });
      // Permit tabanı imza anında zincirden: aktif kök izinlerin kalan bütçeleri (iptal edilmiş izinlerin artığı sayılmaz,
      // allowance şişmez). Toplam limitsiz eski bir izin varsa taban bilinemez → mevcut allowance korunur.
      // Permit = taban + bu iznin bütçesi + izin ücreti (ücret izin oluşturulurken allowance'tan çekilir).
      const { base, unbounded } = allowanceBase(await readOwnerGrants(pub, address), now);
      const current = await pub.readContract({ address: USDC.address, abi: erc20Abi, functionName: "allowance", args: [address, SPEND_CONTROLLER] });
      const permitValue = (unbounded.length ? current : base) + budgetV! + grantFee;
      const permitSig = await signTypedDataAsync(usdcPermitTypedData({ owner: address, value: permitValue, nonce: permitNonce, deadline }));

      setStep("2/2 · Cüzdanında izin imzası bekleniyor…");
      const params: GrantParams = {
        agent: getAddress(agent), periodLimit: dailyV!, period: dailyV! > 0n ? 86400 : 0, totalLimit: budgetV!,
        expiry: now + days * 86400, canDelegate: allowDelegate && canDelegate,
      };
      const nonce = randomNonce();
      const feeTerms = { fee: grantFee, feeRecipient: feeTo };
      const signature = await signTypedDataAsync(createGrantTypedData({ owner: address, params, ...feeTerms, nonce, deadline }));

      setStep("Relay zincire yazıyor (gas'ı relay öder)…");
      const r = await relay<{ grantId: string; txHash: string }>("/spend/grant", {
        owner: address, params, fee: grantFee, feeRecipient: feeTo ?? null, nonce, deadline, signature,
        permit: { value: permitValue, deadline, signature: permitSig },
      });
      setDone(r);
      allowance.refetch();
      onGranted(r.grantId);
    } catch (e) {
      setError(describeError(e));
    } finally {
      setStep(null);
    }
  }

  return (
    <section>
      {title !== "" && <h2>{title ?? "3. Agent'a harcama izni ver"}</h2>}
      {intro ?? (
        <p className="muted">
          Allotr kontratı (<a href={`${EXPLORER}/address/${SPEND_CONTROLLER}`} target="_blank" rel="noreferrer"><code>{SPEND_CONTROLLER.slice(0, 10)}…</code></a>)
          her cüzdanla çalışır. Sadece iki imza atarsın; ETH gerekmez. Paran cüzdanında kalır, agent sadece limit dahilinde doldurma yapabilir.
        </p>
      )}
      <label>{fixedAgent ? "İznin verileceği adres" : "Agent (ya da orkestratör) adresi"}</label>
      <input value={agent} onChange={(e) => setAgent(e.target.value.trim())} placeholder="0x…" readOnly={!!fixedAgent} />
      <div className="row" style={{ marginTop: 4 }}>
        <div style={{ flex: 1 }}>
          <label>Bütçe = toplam limit (USDC)</label>
          <input value={budget} onChange={(e) => setBudget(e.target.value)} inputMode="decimal" />
        </div>
        <div style={{ flex: 1 }}>
          <label>Günlük limit (USDC, 0 = yok)</label>
          <input value={daily} onChange={(e) => setDaily(e.target.value)} inputMode="decimal" />
        </div>
        <div style={{ flex: 1 }}>
          <label>Süre (gün)</label>
          <input value={days} onChange={(e) => setDays(Number(e.target.value))} inputMode="numeric" />
        </div>
      </div>
      {allowDelegate && (
        <label style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 8 }}>
          <input type="checkbox" checked={canDelegate} onChange={(e) => setCanDelegate(e.target.checked)} style={{ width: "auto" }} />
          Orkestratör: alt agent'lara pay verebilir
        </label>
      )}
      <p className="muted">
        Bu izin toplamda en fazla <b>{budgetV !== null ? fmt(budgetV) : "?"} USDC</b> harcayabilir (kontrat uygular). Kontratın cüzdanından
        alabileceği toplam (bütün izinlerin ortak üst sınırı, allowance):{" "}
        {allowance.data !== undefined ? <>şu an <b>{fmt(allowance.data)} USDC</b>; imzalarken aktif izinlerinin kalan bütçeleri + bu bütçe olarak yeniden yazılır</> : "okunuyor…"}
        {grantFee > 0n ? ` (+ ${fmt(grantFee)} izin ücreti, hemen çekilir)` : ""}. Diğer izinlerin etkilenmez.
      </p>
      <p className="muted">
        {fee === undefined
          ? "Relay ücretleri okunuyor…"
          : free
            ? <>Bu izin için relay izin ücreti <b>alınmaz</b> (cüzdanında en az 0.10 USDC olmalı).</>
            : fee
              ? <>Relay ücretleri: izin verme <b>{fmt(fee.grant)} USDC</b> (bir kez, cüzdanından; izin limitinden düşmez) ·{" "}
                  {fee.basis === "spent"
                    ? <>kullanım ücreti agent'ın harcadığının <b>%{fee.bps / 100}'i</b>; cüzdanda bekleyen ya da sana dönen paraya ücret yok, bir sonraki doldurmada izinden ya da iadede alınır.</>
                    : <>her doldurmada tutarın %{fee.bps / 100}'i, en az {fmt(fee.min)} USDC (izin limitinden düşer).</>}
                  {" "}İptal ve iade ücretsiz.</>
              : "Bu relay ücret almıyor."}
      </p>
      <button className="primary" disabled={!valid || !!step} onClick={grant}>
        {step ?? (grantFee > 0n ? `İzin ver (2 imza · ücret ${fmt(grantFee)} USDC)` : "İzin ver (2 imza)")}
      </button>
      {!isAddress(agent) && agent && <p className="warn">Geçerli bir adres gir.</p>}
      {error && <p className="warn">{error}</p>}
      {done && (
        <p className="ok">
          İzin #{done.grantId} verildi ·{" "}
          <a href={`${EXPLORER}/tx/${done.txHash}`} target="_blank" rel="noreferrer">işlem</a>
        </p>
      )}
    </section>
  );
}

type Row = { id: bigint; grant: Grant; available: bigint };

export function SpendGrants({ address, describeError, refreshKey }: { address: Address; describeError: (e: unknown) => string; refreshKey: number }) {
  const pub = usePublicClient();
  const { signTypedDataAsync } = useSignTypedData();
  const [rows, setRows] = useState<Row[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<bigint | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!pub) return;
    let cancelled = false;
    (async () => {
      try {
        // Tüm izinleri numarayla toplu oku (Multicall3) ve bu kullanıcınınkileri süz. Olay taraması (eth_getLogs) genel
        // RPC'lerde blok aralığı sınırına takılıyor (ör. 200 blok). İzin sayısı büyüyünce yerini bir indeksleyiciye bırakacak.
        const count = await pub.readContract({ address: SPEND_CONTROLLER, abi: spendControllerAbi, functionName: "grantCount" });
        const out: Row[] = [];
        for (let start = 1n; start <= count; start += 100n) {
          const ids: bigint[] = [];
          for (let id = start; id <= count && id < start + 100n; id++) ids.push(id);
          const res = await pub.multicall({
            allowFailure: true,
            contracts: ids.flatMap((id) => [
              { address: SPEND_CONTROLLER, abi: spendControllerAbi, functionName: "getGrant", args: [id] } as const,
              { address: SPEND_CONTROLLER, abi: spendControllerAbi, functionName: "available", args: [id] } as const,
            ]),
          });
          ids.forEach((id, i) => {
            const g = res[2 * i];
            const a = res[2 * i + 1];
            if (g.status !== "success" || a.status !== "success") return;
            const v = g.result as Grant;
            if (v.owner.toLowerCase() !== address.toLowerCase()) return;
            out.push({ id, grant: { ...v, depth: Number(v.depth), period: Number(v.period), expiry: Number(v.expiry), periodStart: Number(v.periodStart) }, available: a.result as bigint });
          });
        }
        if (!cancelled) setRows(out.reverse());
      } catch (e) {
        if (!cancelled) setError(describeError(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [pub, address, refreshKey, tick, describeError]);

  async function revoke(id: bigint) {
    setError(null);
    setBusy(id);
    try {
      const deadline = BigInt(Math.floor(Date.now() / 1000) + 900);
      const nonce = randomNonce();
      const signature: Hex = await signTypedDataAsync(revokeTypedData({ grantId: id, signer: address, nonce, deadline }));
      await relay("/spend/revoke", { grantId: id, signer: address, nonce, deadline, signature });
      setTick((t) => t + 1);
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(null);
    }
  }

  function download(r: Row) {
    // MCP sunucusunun ve agent script'lerinin okuduğu biçim (data/spend-grant.json).
    const body = { grantId: r.id.toString(), owner: r.grant.owner, agent: r.grant.agent, controller: SPEND_CONTROLLER };
    const blob = new Blob([JSON.stringify(body, null, 2)], { type: "application/json" });
    const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: `spend-grant-${r.id}.json` });
    a.click();
    URL.revokeObjectURL(a.href);
  }

  if (rows === null) return error ? <section><p className="warn">{error}</p></section> : null;
  if (!rows.length) return null;
  const now = Math.floor(Date.now() / 1000);

  // Aktifler üstte; iptal edilmiş / süresi dolmuşlar kapalı "Geçmiş izinler" bölümünde.
  const live = rows.filter((r) => !r.grant.revoked && now <= r.grant.expiry);
  const past = rows.filter((r) => r.grant.revoked || now > r.grant.expiry);
  const card = (r: (typeof rows)[number], i: number) => {
    const g = r.grant;
    const expired = now > g.expiry;
    return (
      <div key={r.id.toString()} style={{ borderTop: i ? "1px solid var(--line)" : "none", paddingTop: i ? 12 : 0, marginTop: i ? 12 : 0 }}>
        <dl className="kv">
          <dt>İzin</dt>
          <dd>#{r.id.toString()}{g.parent ? ` (üst izin #${g.parent})` : ""}{g.canDelegate ? " · alt izin verebilir" : ""}</dd>
          <dt>Agent</dt>
          <dd><code>{g.agent}</code></dd>
          <dt>Limitler</dt>
          <dd>
            {g.periodLimit ? `günde ${fmt(g.periodLimit)} USDC` : ""}{g.periodLimit && g.totalLimit ? " · " : ""}
            {g.totalLimit ? `toplam ${fmt(g.totalLimit)} USDC` : ""} · {new Date(g.expiry * 1000).toLocaleString("tr")} tarihine kadar
          </dd>
          <dt>Kullanım</dt>
          <dd>toplam doldurulan {fmt(g.spent)} USDC · şu an doldurulabilir {fmt(r.available)} USDC</dd>
          <dt>Durum</dt>
          <dd>{g.revoked ? <span className="warn">iptal edildi</span> : expired ? <span className="warn">süresi doldu</span> : <span className="ok">aktif</span>}</dd>
        </dl>
        <div className="row" style={{ marginTop: 10 }}>
          <button onClick={() => download(r)}>Agent için indir (JSON)</button>
          {!g.revoked && !expired && (
            <button disabled={busy === r.id} onClick={() => revoke(r.id)}>
              {busy === r.id ? "İptal ediliyor…" : "İptal et (imza, ETH'siz)"}
            </button>
          )}
        </div>
      </div>
    );
  };

  return (
    <section>
      <h2>Bu cüzdanın izinleri (zincirden)</h2>
      {live.length ? live.map(card) : <p className="muted">Bu cüzdanın aktif izni yok.</p>}
      {past.length > 0 && (
        <details style={{ marginTop: 16 }}>
          <summary>Geçmiş izinler ({past.length}): iptal edilmiş ya da süresi dolmuş</summary>
          <div style={{ marginTop: 12 }}>{past.map(card)}</div>
        </details>
      )}
      {error && <p className="warn">{error}</p>}
    </section>
  );
}
