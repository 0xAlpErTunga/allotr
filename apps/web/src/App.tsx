// Cüzdanını bağla → agent'a limitli harcama izni ver → izinleri gör / iptal et.
// Varsayılan yol: Allotr SpendController (her cüzdanla, ETH'siz; src/spend.tsx).
// İsteğe bağlı adaptörler: MetaMask (7702 + ERC-7715) ve Coinbase Spend Permissions — cüzdanın kendi izin sistemi.

import { Fragment, useState } from "react";
import { formatEther, formatUnits, erc20Abi, isAddress, type Address, type EIP1193Provider, type Hex } from "viem";
import { baseSepolia } from "wagmi/chains";
import {
  useBalance, useBytecode, useConnect, useConnection, useDisconnect, useReadContract,
  useSendCalls, useSwitchChain, useWaitForCallsStatus,
} from "wagmi";
import { USDC } from "@allotr/shared";
import { DELEGATION_MANAGER, STATELESS_7702_IMPL, delegatedImplementation } from "@allotr/delegation";
import { encodeDisable, isKnownMetaMask4100, requestPeriodicPermission } from "./metamask.ts";
import { decodeGrant } from "./decode.ts";
import { useWalletConnectors, walletName } from "./wagmi.ts";
import { requestCoinbasePermission, revokeCall, type CoinbasePermission } from "./coinbase.ts";
import { SpendGrant, SpendGrants } from "./spend.tsx";
import { Approvals, AgentSettings } from "./approvals.tsx";

// Cüzdan hataları çoğu zaman genel bir ilk satırla gelir ("An error occurred."); asıl sebep kodda ve
// ayrıntıdadır. Hepsini gösteriyoruz ki neyin ters gittiği anlaşılsın.
function describeError(e: unknown): string {
  const err = e as { shortMessage?: string; details?: string; code?: number | string; message?: string; cause?: { code?: number; message?: string; data?: unknown } };
  const parts = [
    err.shortMessage ?? err.message?.split("\n")[0],
    err.details && err.details !== err.shortMessage ? `ayrıntı: ${err.details}` : undefined,
    err.code !== undefined ? `kod: ${err.code}` : err.cause?.code !== undefined ? `kod: ${err.cause.code}` : undefined,
    err.cause?.message && err.cause.message !== err.shortMessage ? `sebep: ${err.cause.message}` : undefined,
  ].filter(Boolean);
  console.error("[Allotr] cüzdan hatası:", e);
  return parts.join(" · ");
}

// kind yoksa MetaMask (ERC-7710 delegasyonu, context'te); "coinbase" ise Coinbase Spend Permission.
type StoredGrant = {
  context: Hex; agent: Address; dailyUsdc: string; days: number; grantedAt: number; revokedTx?: string;
  kind?: "coinbase"; coinbase?: CoinbasePermission;
};
const STORE = "allotr.grants";
const loadGrants = (): StoredGrant[] => {
  try {
    return JSON.parse(localStorage.getItem(STORE) ?? "[]") as StoredGrant[];
  } catch {
    return [];
  }
};
const saveGrants = (g: StoredGrant[]) => {
  try {
    localStorage.setItem(STORE, JSON.stringify(g));
  } catch {
    // tarayıcı depolaması kapalıysa sadece bu oturumda tutulur
  }
};

export function App() {
  const [grants, setGrants] = useState<StoredGrant[]>(loadGrants);
  const update = (g: StoredGrant[]) => {
    setGrants(g);
    saveGrants(g);
  };
  return (
    <main>
      <h1>Agent harcama izni</h1>
      <p className="sub">Paran kendi cüzdanında kalır. Agent'larına sadece zincirde uygulanan, limitli bir izin verirsin.</p>
      <Connect />
      <Account onGranted={(g) => update([g, ...grants])} />
      <Grants grants={grants} onChange={update} />
    </main>
  );
}

function Connect() {
  const { isConnected, address, connector } = useConnection();
  // Tipte sabit uzunlukta görünür ama EIP-6963 keşfi çalışma anında listeye cüzdan ekler.
  const connectors = useWalletConnectors();
  const { connect, isPending, error } = useConnect();
  const { disconnect } = useDisconnect();

  if (isConnected)
    return (
      <section>
        <h2>1. Cüzdan</h2>
        <div className="row">
          <span className="ok">● bağlı</span>
          <span>{connector ? walletName(connector) : ""}</span>
          <code>{address}</code>
          <button onClick={() => disconnect()}>Bağlantıyı kes</button>
        </div>
      </section>
    );

  return (
    <section>
      <h2>1. Cüzdanını bağla</h2>
      {connectors.length === 0 && <p className="muted">Tarayıcıda bir cüzdan bulunamadı. MetaMask gibi bir cüzdan eklentisi kur.</p>}
      <div className="row">
        {connectors.map((c) => (
          <button key={c.uid} disabled={isPending} onClick={() => connect({ connector: c })}>
            {walletName(c)}
          </button>
        ))}
      </div>
      <p className="muted">Herhangi bir cüzdanla bağlanabilirsin; izin vermek için sadece imza atman yeterli (ETH gerekmez).</p>
      {error && <p className="warn">{describeError(error)}</p>}
    </section>
  );
}

function Account({ onGranted }: { onGranted: (g: StoredGrant) => void }) {
  // Cüzdanın GERÇEKTEN bağlı olduğu ağ. (useChainId, cüzdan desteklenmeyen bir ağdayken de yapılandırmadaki
  // varsayılanı döndürür; bu yüzden ağ kontrolü için kullanılamaz.)
  const { address, isConnected, connector, chainId } = useConnection();
  const { switchChain, isPending } = useSwitchChain();
  const eth = useBalance({ address, query: { enabled: !!address } });
  const usdc = useReadContract({
    address: USDC.address, abi: erc20Abi, functionName: "balanceOf", args: address ? [address] : undefined, query: { enabled: !!address },
  });
  const code = useBytecode({ address, query: { enabled: !!address } });
  const [refresh, setRefresh] = useState(0);

  if (!isConnected || !address) return null;

  if (chainId !== baseSepolia.id)
    return (
      <section>
        <h2>2. Ağ</h2>
        <p className="warn">Cüzdanın başka bir ağda. Bu sayfa Base Sepolia (test ağı) kullanıyor.</p>
        <button className="primary" disabled={isPending} onClick={() => switchChain({ chainId: baseSepolia.id })}>
          Base Sepolia'ya geç
        </button>
      </section>
    );

  const impl = delegatedImplementation(code.data ?? undefined);
  const upgraded = impl?.toLowerCase() === STATELESS_7702_IMPL.toLowerCase();
  const isMetaMask = /metamask/i.test(connector?.name ?? "");
  const isCoinbase = /base account|coinbase/i.test(connector?.name ?? "");

  return (
    <>
      <section>
        <h2>2. Hesap durumu</h2>
        <dl className="kv">
          <dt>Ağ</dt>
          <dd>Base Sepolia ({baseSepolia.id})</dd>
          <dt>USDC</dt>
          <dd>{usdc.data !== undefined ? `${formatUnits(usdc.data, USDC.decimals)} USDC` : "…"}</dd>
          <dt>ETH (gas)</dt>
          <dd>{eth.data ? `${formatEther(eth.data.value)} ETH` : "…"}</dd>
          <dt>Akıllı cüzdan (7702)</dt>
          <dd>
            {code.isLoading ? "…" : upgraded ? (
              <span className="ok">MetaMask akıllı cüzdanına yükseltilmiş</span>
            ) : impl ? (
              <span className="warn">Başka bir akıllı cüzdana yükseltilmiş: <code>{impl}</code></span>
            ) : code.data && code.data !== "0x" ? (
              <span className="ok">Akıllı kontrat cüzdanı{isCoinbase ? " (Coinbase)" : ""}</span>
            ) : (
              <span className="muted">Normal hesap (henüz yükseltilmemiş)</span>
            )}
          </dd>
        </dl>
      </section>
      <Approvals address={address} describeError={describeError} />
      <AgentSettings address={address} describeError={describeError} />
      <SpendGrant address={address} describeError={describeError} onGranted={() => setRefresh((n) => n + 1)} />
      <SpendGrants address={address} describeError={describeError} refreshKey={refresh} />
      <details style={{ marginTop: 8 }}>
        <summary className="muted">Alternatif: cüzdanın kendi izin sistemi (MetaMask / Coinbase, isteğe bağlı)</summary>
        {isCoinbase ? (
          <CoinbaseGrant address={address} provider={connector} onGranted={onGranted} isSmartWallet={!!code.data && code.data !== "0x"} />
        ) : !isMetaMask ? (
          <section>
            <p className="warn">Bu cüzdan ({connector?.name}) için kendi izin sistemi desteklenmiyor. Yukarıdaki Allotr izni her cüzdanla çalışır.</p>
          </section>
        ) : !upgraded ? (
          <Upgrade address={address} hasEth={(eth.data?.value ?? 0n) > 0n} onDone={() => code.refetch()} />
        ) : (
          <Grant address={address} provider={connector} onGranted={onGranted} />
        )}
      </details>
    </>
  );
}

// EIP-5792: MetaMask'a boş bir toplu çağrı gönderiyoruz. Hesap henüz yükseltilmemişse MetaMask
// kendi penceresinde "akıllı hesaba yükselt" önerir ve çağrıyı 7702 işlemiyle gönderir.
function Upgrade({ address, hasEth, onDone }: { address: Address; hasEth: boolean; onDone: () => void }) {
  const { sendCalls, data, isPending, error } = useSendCalls();
  const status = useWaitForCallsStatus({ id: data?.id, query: { enabled: !!data?.id } });
  if (status.data?.status === "success") setTimeout(onDone, 0);
  return (
    <section>
      <h2>3. Hesabını akıllı cüzdana yükselt</h2>
      <p>
        İzin verebilmek için hesabının MetaMask akıllı cüzdanına yükseltilmesi gerekiyor (EIP-7702). <b>Adresin ve bakiyen aynı kalır.</b>{" "}
        MetaMask bir onay penceresi açacak. Bu tek seferlik bir işlem ve biraz Base Sepolia ETH'si gerektirir.
      </p>
      {!hasEth && <p className="warn">Hesabında ETH görünmüyor; yükseltme işleminin gas'ı için faucet'ten biraz test ETH'si al.</p>}
      <button className="primary" disabled={isPending || status.isLoading} onClick={() => sendCalls({ chainId: baseSepolia.id, calls: [{ to: address, value: 0n }] })}>
        {isPending ? "MetaMask'ta onay bekleniyor…" : status.isLoading ? "İşlem zincire yazılıyor…" : "Yükselt"}
      </button>
      {error && <p className="warn">{describeError(error)}</p>}
      {status.data?.status === "success" && <p className="ok">Yükseltildi.</p>}
    </section>
  );
}

function Grant({ address, provider, onGranted }: { address: Address; provider: { getProvider: () => Promise<unknown> } | undefined; onGranted: (g: StoredGrant) => void }) {
  const [agent, setAgent] = useState<string>(import.meta.env.VITE_DEFAULT_AGENT ?? "");
  const [dailyUsdc, setDaily] = useState("0.05");
  const [days, setDays] = useState(30);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [knownBug, setKnownBug] = useState(false);

  const valid = isAddress(agent) && Number(dailyUsdc) > 0 && days > 0;
  async function grant() {
    setBusy(true);
    setError(null);
    try {
      const p = (await provider!.getProvider()) as EIP1193Provider;
      const granted = await requestPeriodicPermission(p, address, {
        agent: agent as Address, dailyUsdc, days, justification: `Allotr: agent bütçesi, günde ${dailyUsdc} USDC`,
      });
      onGranted({ context: granted.context, agent: agent as Address, dailyUsdc, days, grantedAt: Math.floor(Date.now() / 1000) });
    } catch (e) {
      setKnownBug(isKnownMetaMask4100(e));
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section>
      <h2>3. Agent'a harcama izni ver</h2>
      <label>Agent (ya da orkestratör) adresi</label>
      <input value={agent} onChange={(e) => setAgent(e.target.value.trim())} placeholder="0x…" />
      <div className="row" style={{ marginTop: 4 }}>
        <div style={{ flex: 1 }}>
          <label>Günlük limit (USDC)</label>
          <input value={dailyUsdc} onChange={(e) => setDaily(e.target.value)} inputMode="decimal" />
        </div>
        <div style={{ flex: 1 }}>
          <label>Süre (gün)</label>
          <input value={days} onChange={(e) => setDays(Number(e.target.value))} inputMode="numeric" />
        </div>
      </div>
      <p className="muted">MetaMask kendi penceresinde izni gösterecek; ne onayladığını orada da kontrol et.</p>
      <button className="primary" disabled={!valid || busy} onClick={grant}>
        {busy ? "MetaMask'ta onay bekleniyor…" : "İzin ver"}
      </button>
      {!isAddress(agent) && agent && <p className="warn">Geçerli bir adres gir.</p>}
      {error && <p className="warn">{error}</p>}
      {knownBug && (
        <div className="warn" style={{ border: "1px solid var(--line)", borderRadius: 8, padding: 12, marginTop: 8 }}>
          <b>Bu, MetaMask'ın bilinen bir hatası (13.55 – 13.58 sürümleri).</b> İzin penceresinde onay verdikten sonra MetaMask'ın kendi
          içindeki izin bileşeni bu ağ için hesap yetkisi bulamıyor. Sitenin kodu bunu düzeltemez; düzeltme MetaMask'ın sonraki
          sürümünde bekleniyor.{" "}
          <a href="https://github.com/MetaMask/metamask-extension/issues/47707" target="_blank" rel="noreferrer">Hata kaydı</a>
        </div>
      )}
      <Diagnostics address={address} provider={provider} />
    </section>
  );
}

// Coinbase / Base Account: 7702 yükseltmesi gerekmez (zaten akıllı cüzdan). İzin doğrudan agent'a verilir.
function CoinbaseGrant({ address, provider, onGranted, isSmartWallet }: { address: Address; provider: { getProvider: () => Promise<unknown> } | undefined; onGranted: (g: StoredGrant) => void; isSmartWallet: boolean }) {
  const [agent, setAgent] = useState<string>(import.meta.env.VITE_DEFAULT_AGENT ?? "");
  const [dailyUsdc, setDaily] = useState("0.05");
  const [days, setDays] = useState(30);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const valid = isAddress(agent) && Number(dailyUsdc) > 0 && days > 0;

  async function grant() {
    setBusy(true);
    setError(null);
    try {
      const p = (await provider!.getProvider()) as Parameters<typeof requestCoinbasePermission>[0];
      const perm = await requestCoinbasePermission(p, address, { agent: agent as Address, dailyUsdc, days });
      onGranted({ kind: "coinbase", coinbase: perm, context: "0x", agent: agent as Address, dailyUsdc, days, grantedAt: Math.floor(Date.now() / 1000) });
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section>
      <h2>3. Agent'a harcama izni ver (Coinbase)</h2>
      <p className="muted">
        Coinbase'in kendi "Spend Permissions" sistemi: limit zincirde uygulanır. Agent parayı günlük limit dahilinde kendi adresine
        çeker; agent'ın ETH tutması gerekmez (işlemleri bütçe hizmeti gönderir, paraya dokunamaz).
      </p>
      {!isSmartWallet && (
        <p className="warn">
          Bu hesap bir <b>akıllı cüzdan değil</b> (normal hesap). Coinbase harcama izinleri sadece Coinbase akıllı cüzdanı
          (Base Account) ile çalışır; normal hesapta imzalanan izin zincirde reddedilir. Bağlantıyı kesip "Base Account" ile bağlan.
        </p>
      )}
      <label>Agent (ya da orkestratör) adresi</label>
      <input value={agent} onChange={(e) => setAgent(e.target.value.trim())} placeholder="0x…" />
      <div className="row" style={{ marginTop: 4 }}>
        <div style={{ flex: 1 }}>
          <label>Günlük limit (USDC)</label>
          <input value={dailyUsdc} onChange={(e) => setDaily(e.target.value)} inputMode="decimal" />
        </div>
        <div style={{ flex: 1 }}>
          <label>Süre (gün)</label>
          <input value={days} onChange={(e) => setDays(Number(e.target.value))} inputMode="numeric" />
        </div>
      </div>
      <button className="primary" style={{ marginTop: 10 }} disabled={!valid || busy || !isSmartWallet} onClick={grant}>
        {busy ? "Coinbase'te onay bekleniyor…" : "İzin ver"}
      </button>
      {!isAddress(agent) && agent && <p className="warn">Geçerli bir adres gir.</p>}
      {error && <p className="warn">{error}</p>}
    </section>
  );
}

// Tanılama: MetaMask'a doğrudan sorar; her cevabı ya da hata kodunu ayrı gösterir. Hiçbir şey imzalatmaz.
function Diagnostics({ address, provider }: { address: Address; provider: { getProvider: () => Promise<unknown> } | undefined }) {
  const [rows, setRows] = useState<[string, string][] | null>(null);
  async function run() {
    const p = (await provider!.getProvider()) as EIP1193Provider;
    const ask = async (label: string, method: string, params?: unknown[]): Promise<[string, string]> => {
      try {
        const r = await (p.request as (a: { method: string; params?: unknown[] }) => Promise<unknown>)({ method, params });
        return [label, JSON.stringify(r)];
      } catch (e) {
        const err = e as { code?: number; message?: string };
        return [label, `HATA ${err.code ?? ""}: ${err.message ?? String(e)}`];
      }
    };
    setRows([
      await ask("MetaMask sürümü (web3_clientVersion)", "web3_clientVersion"),
      await ask("Siteye yetkili hesaplar (eth_accounts)", "eth_accounts"),
      await ask("Desteklenen izin türleri (wallet_getSupportedExecutionPermissions)", "wallet_getSupportedExecutionPermissions", []),
      await ask("Verilmiş izinler (wallet_getGrantedExecutionPermissions)", "wallet_getGrantedExecutionPermissions", []),
      await ask("Cüzdan yetenekleri (wallet_getCapabilities)", "wallet_getCapabilities", [address, ["0x14a34"]]),
    ]);
  }
  return (
    <details style={{ marginTop: 14 }}>
      <summary className="muted">Tanılama (sorun çıkarsa)</summary>
      <button style={{ marginTop: 8 }} onClick={run}>MetaMask'ı kontrol et</button>
      {rows && (
        <dl className="kv" style={{ marginTop: 10 }}>
          {rows.map(([k, v]) => (
            <Fragment key={k}><dt>{k}</dt><dd><code>{v.length > 600 ? `${v.slice(0, 600)}…` : v}</code></dd></Fragment>
          ))}
        </dl>
      )}
    </details>
  );
}

function Grants({ grants, onChange }: { grants: StoredGrant[]; onChange: (g: StoredGrant[]) => void }) {
  const { isConnected } = useConnection();
  const { sendCallsAsync } = useSendCalls();
  const [error, setError] = useState<string | null>(null);
  if (!grants.length) return null;

  function download(g: StoredGrant) {
    // Agent tarafındaki script'lerin okuduğu biçim:
    //   MetaMask → { userGrant: Delegation[] } (scripts/topup-demo.ts)
    //   Coinbase → { coinbasePermission } (scripts/coinbase-topup-demo.ts)
    const body = g.kind === "coinbase" ? { coinbasePermission: g.coinbase } : { userGrant: decodeGrant(g.context).chain };
    const blob = new Blob([JSON.stringify(body, null, 2)], { type: "application/json" });
    const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: `izin-${g.agent.slice(0, 8)}.json` });
    a.click();
    URL.revokeObjectURL(a.href);
  }

  async function revoke(g: StoredGrant, i: number) {
    setError(null);
    try {
      let call: { to: Address; data: Hex };
      if (g.kind === "coinbase") {
        const c = await revokeCall(g.coinbase!);
        call = { to: c.to, data: c.data };
      } else {
        const { chain } = decodeGrant(g.context);
        call = { to: DELEGATION_MANAGER, data: encodeDisable(chain[chain.length - 1]) };
      }
      const res = await sendCallsAsync({ chainId: baseSepolia.id, calls: [call] });
      const next = [...grants];
      next[i] = { ...g, revokedTx: res.id };
      onChange(next);
    } catch (e) {
      setError(describeError(e));
    }
  }

  return (
    <section>
      <h2>Cüzdan izinleri (MetaMask / Coinbase)</h2>
      {grants.map((g, i) => {
        let decoded: ReturnType<typeof decodeGrant> | null = null;
        if (g.kind !== "coinbase") {
          try {
            decoded = decodeGrant(g.context);
          } catch {
            decoded = null;
          }
        }
        const cp = g.coinbase?.permission;
        return (
          <div key={g.context.slice(0, 80) + i} style={{ borderTop: i ? "1px solid var(--line)" : "none", paddingTop: i ? 12 : 0, marginTop: i ? 12 : 0 }}>
            <dl className="kv">
              <dt>Agent</dt>
              <dd><code>{g.agent}</code></dd>
              <dt>İstenen</dt>
              <dd>günde {g.dailyUsdc} USDC, {g.days} gün</dd>
              <dt>{g.kind === "coinbase" ? "Coinbase izni" : "MetaMask'ın eklediği kurallar"}</dt>
              <dd>
                {cp ? (
                  <span>
                    her {cp.period === 86400 ? "gün" : `${cp.period} sn`} en fazla {formatUnits(BigInt(cp.allowance), USDC.decimals)} USDC,{" "}
                    {new Date(cp.end * 1000).toLocaleString("tr")} tarihine kadar · spender <code>{cp.spender}</code>
                  </span>
                ) : decoded ? (
                  <ul style={{ margin: 0, paddingLeft: 18 }}>
                    {decoded.caveats.map((c, j) => (
                      <li key={j}><b>{c.name}</b>: {c.summary}</li>
                    ))}
                  </ul>
                ) : (
                  <span className="warn">izin çözülemedi</span>
                )}
              </dd>
              <dt>Durum</dt>
              <dd>{g.revokedTx ? <span className="warn">iptal işlemi gönderildi</span> : <span className="ok">aktif</span>}</dd>
            </dl>
            <div className="row" style={{ marginTop: 10 }}>
              <button onClick={() => download(g)}>Agent için indir (JSON)</button>
              {!g.revokedTx && (
                <button disabled={!isConnected} onClick={() => revoke(g, i)}>
                  İptal et (zincirde)
                </button>
              )}
            </div>
          </div>
        );
      })}
      {error && <p className="warn">{error}</p>}
    </section>
  );
}
