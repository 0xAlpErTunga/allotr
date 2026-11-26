// Giriş ve bağlantı onayı sayfası (sunucuda üretilen sade HTML + küçük satır içi JS; derleme adımı yok).
//
// Adımlar: (1) giriş: e-posta kodu / Google / cüzdan (SIWE) → (2) hesapta cüzdan yoksa cüzdan bağla (SIWE) →
// (3) "X uygulaması bu hesaptan harcama yapabilsin mi?" → bağlı bir cüzdanla EIP-712 imzası → istemciye dönüş.
// Cüzdan: tarayıcı eklentisi (EIP-1193). Birden çok eklenti varsa EIP-6963 ile hepsi bulunur ve kullanıcı seçer
// (window.ethereum'u hangi eklentinin sahiplendiğine bırakılmaz); seçim sekme boyunca hatırlanır.
// İmzalanacak mesajlar sunucuda üretilir (SIWE metni, onay typed data); sayfa sadece imzalatır.
// Güvenlik: sunucudan gelen her değer ya HTML-escape edilir ya da JSON veri bloğunda (`<` kaçışlı) taşınır;
// CSP yalnızca bu sayfanın nonce'lu betiğine izin verir; sayfa başka sitenin çerçevesine konamaz (tıklama tuzağı).

export const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const jsonBlock = (v: unknown) => JSON.stringify(v).replace(/</g, "\\u003c");

export type ConnectPageState = {
  request: string;
  clientName: string;
  clientId: string;
  redirectHost: string;
  loopback: boolean;
  loggedIn: boolean;
  email?: string;
  wallets: string[];
  orchestrator?: string;
  csrf?: string;
  google: boolean;
  chainId: number;
};

const STYLE = `
:root{--bg:#f6f6f4;--card:#fff;--fg:#1d1d1b;--mut:#6b6b66;--line:#e2e2dd;--acc:#2f5bd3;--warn:#a5520b;--err:#b3261e}
@media (prefers-color-scheme:dark){:root{--bg:#141413;--card:#1e1e1c;--fg:#ececea;--mut:#9a9a94;--line:#33332f;--acc:#7d9cff;--warn:#e8a25a;--err:#ff8a80}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,Segoe UI,sans-serif}
main{max-width:440px;margin:48px auto;padding:0 16px}.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:24px}
h1{font-size:20px;margin:0 0 4px}p{margin:8px 0}.mut{color:var(--mut);font-size:13px}.warn{color:var(--warn);font-size:13px}.err{color:var(--err);min-height:1.2em;font-size:14px}
button{font:inherit;width:100%;padding:10px 12px;margin-top:10px;border-radius:8px;border:1px solid var(--line);background:var(--card);color:var(--fg);cursor:pointer}
button.pri{background:var(--acc);border-color:var(--acc);color:#fff}button:disabled{opacity:.5;cursor:default}
input{font:inherit;width:100%;padding:10px 12px;margin-top:10px;border-radius:8px;border:1px solid var(--line);background:var(--bg);color:var(--fg)}
hr{border:0;border-top:1px solid var(--line);margin:18px 0}code{font-size:12px;word-break:break-all}.hidden{display:none}
`;

export function errorPage(message: string): string {
  return `<!doctype html><html lang="tr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Allotr bağlantı hatası</title><style>${STYLE}</style></head><body><main><div class="card"><h1>Bağlantı kurulamadı</h1>
<p class="err">${esc(message)}</p><p class="mut">Bağlanmaya çalıştığın uygulamaya dönüp yeniden dene.</p></div></main></body></html>`;
}

export function connectPage(s: ConnectPageState, nonce: string): string {
  return `<!doctype html><html lang="tr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Allotr'a bağlan</title><style nonce="${nonce}">${STYLE}</style></head><body><main><div class="card">
<h1>${esc(s.clientName)} → Allotr</h1>
<p class="mut">Bu uygulama Allotr hesabına bağlanmak istiyor. Dönüş adresi: <b>${esc(s.redirectHost)}</b></p>
${s.loopback ? `<p class="warn">Bu bağlantı bu bilgisayarda çalışan bir uygulamaya (ör. Claude Code) dönecek. Bağlantıyı sen başlatmadıysan reddet.</p>` : ""}
<hr>
<section id="login" class="${s.loggedIn ? "hidden" : ""}">
  <p><b>1. Giriş yap</b></p>
  <input id="email" type="email" autocomplete="email" placeholder="e-posta adresin">
  <button id="sendCode">E-postama kod gönder</button>
  <div id="codeBox" class="hidden"><input id="code" inputmode="numeric" maxlength="6" placeholder="6 haneli kod"><button id="verifyCode" class="pri">Kodu doğrula</button></div>
  ${s.google ? `<button id="google">Google ile giriş</button>` : ""}
  <button id="walletLogin">Cüzdanla giriş</button>
</section>
<section id="link" class="${s.loggedIn && !s.wallets.length ? "" : "hidden"}">
  <p><b>2. Cüzdanını bağla</b></p>
  <p class="mut">Harcamaları onaylamak ve bütçe izni vermek için hesabına bir cüzdan bağlamalısın (ETH harcamaz, sadece imza).</p>
  <button id="linkWallet" class="pri">Cüzdan bağla</button>
</section>
<section id="consent" class="${s.loggedIn && s.wallets.length ? "" : "hidden"}">
  <p><b>${esc(s.clientName)}</b> bu hesabın adına:</p>
  <p class="mut">• görev başlatıp alt agent'lara bütçe dağıtabilir<br>• cüzdanlarının verdiği izin dahilinde ücretli servislere ödeme yapabilir<br>• büyük ödemeler ve ayar değişiklikleri yine senin cüzdan imzanı ister</p>
  ${s.email ? `<p class="mut">Hesap: ${esc(s.email)}</p>` : ""}
  ${s.wallets.length ? `<p class="mut">Bağlı cüzdanlar: ${s.wallets.map((w) => `<code>${esc(w)}</code>`).join(", ")}</p>` : ""}
  ${s.orchestrator ? `<p class="mut">Orkestratör adresin (izinler bu adrese verilir): <code>${esc(s.orchestrator)}</code></p>` : ""}
  <button id="approve" class="pri">Cüzdanla imzala ve izin ver</button>
  <button id="deny">Reddet</button>
</section>
<div id="picker" class="hidden"><p><b>Hangi cüzdanla?</b></p><div id="pickerList"></div></div>
<p id="err" class="err"></p>
</div></main>
<script type="application/json" id="state">${jsonBlock(s)}</script>
<script nonce="${nonce}">
(function(){
  var S = JSON.parse(document.getElementById("state").textContent);
  var $ = function(id){ return document.getElementById(id); };
  var err = function(m){ $("err").textContent = m || ""; };
  async function post(path, body){
    var h = { "content-type": "application/json" };
    if (S.csrf) h["x-csrf-token"] = S.csrf;
    var r = await fetch(path, { method: "POST", headers: h, body: JSON.stringify(body || {}), credentials: "same-origin" });
    var j = await r.json().catch(function(){ return {}; });
    if (!r.ok) throw new Error(j.error || ("HTTP " + r.status));
    return j;
  }
  function busy(btn, on){ if (btn) btn.disabled = on; }
  async function run(btn, fn){ err(); busy(btn, true); try { await fn(); } catch (e) { err(e && e.message ? e.message : String(e)); } finally { busy(btn, false); } }
  // EIP-6963: eklentiler kendini "eip6963:announceProvider" olayıyla duyurur.
  var wallets = [];
  window.addEventListener("eip6963:announceProvider", function(ev){
    var d = ev.detail;
    if (d && d.info && d.provider && !wallets.some(function(w){ return w.info.uuid === d.info.uuid; })) wallets.push(d);
  });
  window.dispatchEvent(new Event("eip6963:requestProvider"));
  var chosen = null;
  function remembered(){ try { return sessionStorage.getItem("allotr_wallet"); } catch (e) { return null; } }
  function remember(rdns){ try { sessionStorage.setItem("allotr_wallet", rdns); } catch (e) {} }
  async function provider(){
    if (chosen) return chosen;
    await new Promise(function(r){ setTimeout(r, 150); }); // duyuruların gelmesi için kısa bekleme
    var rd = remembered();
    var hit = rd && wallets.find(function(w){ return w.info.rdns === rd; });
    if (hit) return (chosen = hit.provider);
    if (wallets.length === 1) { remember(wallets[0].info.rdns); return (chosen = wallets[0].provider); }
    if (!wallets.length) {
      if (window.ethereum) return (chosen = window.ethereum); // EIP-6963 desteklemeyen eski eklenti
      throw new Error("Tarayıcıda cüzdan eklentisi bulunamadı (MetaMask, Rabby, Coinbase Wallet...)");
    }
    var list = $("pickerList");
    list.textContent = "";
    $("picker").classList.remove("hidden");
    return new Promise(function(resolve){
      wallets.forEach(function(w){
        var b = document.createElement("button");
        if (w.info.icon && w.info.icon.indexOf("data:image/") === 0) { var i = document.createElement("img"); i.src = w.info.icon; i.width = 18; i.height = 18; i.style.verticalAlign = "middle"; i.style.marginRight = "8px"; b.appendChild(i); }
        b.appendChild(document.createTextNode(w.info.name));
        b.onclick = function(){ remember(w.info.rdns); chosen = w.provider; $("picker").classList.add("hidden"); resolve(chosen); };
        list.appendChild(b);
      });
    });
  }
  async function account(){
    var eth = await provider();
    var a = await eth.request({ method: "eth_requestAccounts" });
    if (!a || !a.length) throw new Error("cüzdan hesabı seçilmedi");
    return a[0];
  }
  async function siwe(endpoint){
    var addr = await account();
    var m = await fetch("/login/siwe/message?address=" + encodeURIComponent(addr), { credentials: "same-origin" }).then(function(r){ return r.json(); });
    if (m.error) throw new Error(m.error);
    var hex = "0x" + Array.from(new TextEncoder().encode(m.message)).map(function(b){ return b.toString(16).padStart(2, "0"); }).join("");
    var sig = await (await provider()).request({ method: "personal_sign", params: [hex, addr] });
    return post(endpoint, { message: m.message, signature: sig });
  }
  async function ensureChain(){
    var hex = "0x" + S.chainId.toString(16);
    var eth = await provider();
    var cur = await eth.request({ method: "eth_chainId" });
    if (cur === hex) return;
    try { await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: hex }] }); }
    catch (e) {
      if (e && e.code === 4902) await eth.request({ method: "wallet_addEthereumChain", params: [{ chainId: hex, chainName: "Base Sepolia", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: ["https://sepolia.base.org"], blockExplorerUrls: ["https://sepolia.basescan.org"] }] });
      else throw e;
    }
  }
  var reload = function(){ location.reload(); };
  if ($("sendCode")) $("sendCode").onclick = function(){ run(this, async function(){ await post("/login/email/start", { email: $("email").value }); $("codeBox").classList.remove("hidden"); $("code").focus(); }); };
  if ($("verifyCode")) $("verifyCode").onclick = function(){ run(this, async function(){ await post("/login/email/verify", { email: $("email").value, code: $("code").value }); reload(); }); };
  if ($("google")) $("google").onclick = function(){ location.href = "/login/google?req=" + encodeURIComponent(S.request); };
  if ($("walletLogin")) $("walletLogin").onclick = function(){ run(this, async function(){ await siwe("/login/siwe"); reload(); }); };
  if ($("linkWallet")) $("linkWallet").onclick = function(){ run(this, async function(){ await siwe("/account/wallets"); reload(); }); };
  if ($("approve")) $("approve").onclick = function(){ run(this, async function(){
    var addr = await account();
    var td = await post("/connect/" + encodeURIComponent(S.request) + "/typed-data", {});
    await ensureChain();
    var sig = await (await provider()).request({ method: "eth_signTypedData_v4", params: [addr, JSON.stringify(td.typedData)] });
    var r = await post("/connect/" + encodeURIComponent(S.request) + "/approve", { address: addr, deadline: td.typedData.message.deadline, signature: sig });
    location.href = r.redirect;
  }); };
  if ($("deny")) $("deny").onclick = function(){ run(this, async function(){ var r = await post("/connect/" + encodeURIComponent(S.request) + "/deny", {}); location.href = r.redirect; }); };
})();
</script></body></html>`;
}
