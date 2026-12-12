// Sign-in and connection consent page (plain server-rendered HTML + a little inline JS; no build step).
//
// Steps: (1) sign in: email code / Google / wallet (SIWE) → (2) if the account has no wallet, link one (SIWE) →
// (3) "May app X spend from this account?" → EIP-712 signature with a linked wallet → back to the client.
// Wallet: a browser extension (EIP-1193). If there are several extensions, EIP-6963 finds them all and the user picks
// (not left to whichever extension claimed window.ethereum); the choice is remembered for the tab.
// Messages to sign are generated on the server (SIWE text, consent typed data); the page only asks for the signature.
// Security: every value from the server is either HTML-escaped or carried in a JSON data block (`<` escaped);
// the CSP only allows this page's nonce'd script; the page can't be framed by another site (clickjacking).
// Language: English by default, Turkish selectable (`?lang=tr`, remembered in the `allotr_lang` cookie the panel shares);
// otherwise the browser's Accept-Language decides. Server errors carry a code (@allotrxyz/shared api-errors): the page gets the
// catalog for its language and shows the translation; a code it doesn't know falls back to the English text.

import { API_ERRORS, ApiError, apiErrorsTr, formatApiError, type ApiErrorCatalog } from "@allotrxyz/shared";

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
  /** For wallet_addEthereumChain when the wallet doesn't know the network yet (from the network registry). */
  chain?: { name: string; rpc: string; explorer: string };
};

// The page languages are the keys of TEXT below (a new language = a new TEXT entry + its error catalog in ERRORS).
export type PageLang = keyof typeof TEXT;
export const LANG_COOKIE = "allotr_lang";
export const isPageLang = (v: unknown): v is PageLang => typeof v === "string" && Object.hasOwn(TEXT, v);
/** Page language: explicit choice (query) → saved choice (cookie) → browser preferences in order → English. */
export function pickLang(query?: string, cookie?: string, acceptLanguage?: string): PageLang {
  if (isPageLang(query)) return query;
  if (isPageLang(cookie)) return cookie;
  // "tr-TR,tr;q=0.9,en;q=0.8": by q (default 1), then order; matched by the primary tag
  const prefs = (acceptLanguage ?? "")
    .split(",")
    .map((part, i) => {
      const [tag, ...rest] = part.trim().toLowerCase().split(";");
      const q = Number(rest.find((r) => r.trim().startsWith("q="))?.split("=")[1] ?? 1);
      return { tag: (tag ?? "").split("-")[0], q: Number.isFinite(q) ? q : 0, i };
    })
    .filter((x) => x.tag && x.q > 0)
    .sort((a, b) => b.q - a.q || a.i - b.i);
  return prefs.map((x) => x.tag).find(isPageLang) ?? "en";
}

const TEXT = {
  en: {
    errorTitle: "Allotr connection error",
    errorHeading: "Couldn't connect",
    errorBack: "Go back to the app you were connecting and try again.",
    googleOff: "Sign in with Google isn't enabled on this server",
    googleExpired: "The Google sign-in timed out or is invalid; try again",
    title: "Connect to Allotr",
    wants: "This app wants to connect to your Allotr account. Redirect address:",
    loopback: "This connection will return to an app running on this computer (e.g. Claude Code). If you didn't start it, deny.",
    signIn: "1. Sign in",
    emailPlaceholder: "your email address",
    sendCode: "Email me a code",
    codePlaceholder: "6-digit code",
    codeHint: "Enter the code in this browser; it only works where you asked for it.",
    verifyCode: "Verify code",
    google: "Sign in with Google",
    walletLogin: "Sign in with a wallet",
    linkTitle: "2. Link your wallet",
    linkBody: "To approve spending and grant a budget you need to link a wallet to your account (no ETH spent, just a signature).",
    linkWallet: "Link wallet",
    canDo: "on behalf of this account can:",
    abilities: "• start tasks and split a budget among sub-agents<br>• pay for paid services within the grants your wallets gave<br>• large payments and settings changes still need your wallet signature",
    account: "Account:",
    linkedWallets: "Linked wallets:",
    orchestrator: "Your orchestrator address (grants are given to this address):",
    approve: "Sign with wallet and allow",
    deny: "Deny",
    whichWallet: "Which wallet?",
    noWallet: "No wallet extension found in the browser (MetaMask, Rabby, Coinbase Wallet...)",
    noAccount: "no wallet account selected",
    whichAccount: "Which account?",
    otherAccount: "Another account…",
    pickLinked: "Pick an account that is linked to your Allotr account in your wallet:",
    name: "English", // this language's own name (language links)
    legal: "By continuing you agree to the {terms}. The {privacy} explains how we use your data.",
    termsName: "Terms of Service",
    privacyName: "Privacy Policy",
    legalBase: "https://allotr.xyz",
  },
  tr: {
    errorTitle: "Allotr bağlantı hatası",
    errorHeading: "Bağlanılamadı",
    errorBack: "Bağlamaya çalıştığın uygulamaya dön ve tekrar dene.",
    googleOff: "Bu sunucuda Google ile giriş açık değil",
    googleExpired: "Google girişinin süresi doldu ya da geçersiz; tekrar dene",
    title: "Allotr'a bağlan",
    wants: "Bu uygulama Allotr hesabına bağlanmak istiyor. Dönüş adresi:",
    loopback: "Bu bağlantı bu bilgisayarda çalışan bir uygulamaya dönecek (ör. Claude Code). Sen başlatmadıysan reddet.",
    signIn: "1. Giriş yap",
    emailPlaceholder: "e-posta adresin",
    sendCode: "E-postama kod gönder",
    codePlaceholder: "6 haneli kod",
    codeHint: "Kodu bu tarayıcıda gir; yalnızca istediğin tarayıcıda geçerlidir.",
    verifyCode: "Kodu doğrula",
    google: "Google ile giriş",
    walletLogin: "Cüzdanla giriş",
    linkTitle: "2. Cüzdanını bağla",
    linkBody: "Harcamaları onaylamak ve bütçe vermek için hesabına bir cüzdan bağlaman gerekiyor (ETH harcanmaz, sadece imza).",
    linkWallet: "Cüzdan bağla",
    canDo: "bu hesap adına şunları yapabilir:",
    abilities: "• görev başlatmak ve bütçeyi alt agent'lara bölmek<br>• cüzdanlarının verdiği izinler dahilinde ücretli servislere ödemek<br>• büyük ödemeler ve ayar değişiklikleri yine cüzdan imzanı ister",
    account: "Hesap:",
    linkedWallets: "Bağlı cüzdanlar:",
    orchestrator: "Orkestratör adresin (izinler bu adrese verilir):",
    approve: "Cüzdanla imzala ve izin ver",
    deny: "Reddet",
    whichWallet: "Hangi cüzdan?",
    noWallet: "Tarayıcıda cüzdan eklentisi bulunamadı (MetaMask, Rabby, Coinbase Wallet...)",
    noAccount: "cüzdan hesabı seçilmedi",
    whichAccount: "Hangi hesap?",
    otherAccount: "Başka bir hesap…",
    pickLinked: "Cüzdanında Allotr hesabına bağlı bir hesap seç:",
    name: "Türkçe",
    legal: "Devam ederek {terms} kabul etmiş olursun. Verilerini nasıl kullandığımızı {privacy} anlatıyoruz.",
    termsName: "Kullanım Koşulları'nı",
    privacyName: "Gizlilik Politikası'nda",
    legalBase: "https://allotr.xyz/tr",
  },
} satisfies Record<string, Record<string, string>>;
// Every language has every English key (a missing one is a compile error here)
const _complete: Record<PageLang, Record<keyof typeof TEXT.en, string>> = TEXT;
void _complete;
export const PAGE_LANGS = Object.keys(TEXT) as PageLang[];
export const pageText = (lang: PageLang) => TEXT[lang];
const ERRORS: Record<PageLang, ApiErrorCatalog> = { en: API_ERRORS, tr: apiErrorsTr };
/** An error's text in the page language (coded errors translated; anything else as is). */
export function localizedMessage(e: unknown, lang: PageLang): string {
  if (e instanceof ApiError) return formatApiError(ERRORS[lang][e.code], e.params);
  return e instanceof Error ? e.message : String(e);
}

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
.legal{margin:12px 0 0;font-size:12.5px;color:var(--mut)}.legal a{color:var(--mut)}
.lang{margin-top:14px;text-align:center;font-size:13px;color:var(--mut)}.lang a{color:var(--mut)}.lang b{font-weight:500;color:var(--fg)}
`;

export function errorPage(message: string, lang: PageLang = "en"): string {
  const t = TEXT[lang];
  return `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${t.errorTitle}</title><style>${STYLE}</style></head><body><main><div class="card"><h1>${t.errorHeading}</h1>
<p class="err">${esc(message)}</p><p class="mut">${t.errorBack}</p></div></main></body></html>`;
}

export function connectPage(s: ConnectPageState, nonce: string, lang: PageLang = "en"): string {
  const t = TEXT[lang];
  // Every language, each named in its own language; the current one isn't a link
  // Right under the buttons that sign in / approve: the notice must sit next to the action it applies to
  const legal = `<p class="legal">${esc(t.legal).replace("{terms}", `<a href="${t.legalBase}/terms/" target="_blank" rel="noopener">${esc(t.termsName)}</a>`).replace("{privacy}", `<a href="${t.legalBase}/privacy/" target="_blank" rel="noopener">${esc(t.privacyName)}</a>`)}</p>`;
  const langLinks = PAGE_LANGS.map((l) => (l === lang ? `<b lang="${l}">${esc(TEXT[l].name)}</b>` : `<a href="?lang=${l}" lang="${l}">${esc(TEXT[l].name)}</a>`)).join(" · ");
  return `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${t.title}</title><style nonce="${nonce}">${STYLE}</style></head><body><main><div class="card">
<h1>${esc(s.clientName)} → Allotr</h1>
<p class="mut">${t.wants} <b>${esc(s.redirectHost)}</b></p>
${s.loopback ? `<p class="warn">${t.loopback}</p>` : ""}
<hr>
<section id="login" class="${s.loggedIn ? "hidden" : ""}">
  <p><b>${t.signIn}</b></p>
  <input id="email" type="email" autocomplete="email" placeholder="${t.emailPlaceholder}">
  <button id="sendCode">${t.sendCode}</button>
  <div id="codeBox" class="hidden"><input id="code" inputmode="numeric" maxlength="6" placeholder="${t.codePlaceholder}"><button id="verifyCode" class="pri">${t.verifyCode}</button><p class="mut">${t.codeHint}</p></div>
  ${s.google ? `<button id="google">${t.google}</button>` : ""}
  <button id="walletLogin">${t.walletLogin}</button>
  ${legal}
</section>
<section id="link" class="${s.loggedIn && !s.wallets.length ? "" : "hidden"}">
  <p><b>${t.linkTitle}</b></p>
  <p class="mut">${t.linkBody}</p>
  <button id="linkWallet" class="pri">${t.linkWallet}</button>
</section>
<section id="consent" class="${s.loggedIn && s.wallets.length ? "" : "hidden"}">
  <p><b>${esc(s.clientName)}</b> ${t.canDo}</p>
  <p class="mut">${t.abilities}</p>
  ${s.email ? `<p class="mut">${t.account} ${esc(s.email)}</p>` : ""}
  ${s.wallets.length ? `<p class="mut">${t.linkedWallets} ${s.wallets.map((w) => `<code>${esc(w)}</code>`).join(", ")}</p>` : ""}
  ${s.orchestrator ? `<p class="mut">${t.orchestrator} <code>${esc(s.orchestrator)}</code></p>` : ""}
  <button id="approve" class="pri">${t.approve}</button>
  <button id="deny">${t.deny}</button>
  ${legal}
</section>
<div id="picker" class="hidden"><p><b>${t.whichWallet}</b></p><div id="pickerList"></div></div>
<div id="accountPicker" class="hidden"><p><b>${t.whichAccount}</b></p><div id="accountList"></div></div>
<p id="err" class="err"></p>
</div>
<p class="lang">${langLinks}</p>
</main>
<script type="application/json" id="state">${jsonBlock({ ...s, text: { noWallet: t.noWallet, noAccount: t.noAccount, otherAccount: t.otherAccount, pickLinked: t.pickLinked }, errors: ERRORS[lang] })}</script>
<script nonce="${nonce}">
(function(){
  var S = JSON.parse(document.getElementById("state").textContent);
  var $ = function(id){ return document.getElementById(id); };
  var err = function(m){ $("err").textContent = m || ""; };
  // A coded server error in the page language (same {name} placeholders as @allotrxyz/shared api-errors)
  function message(j, fallback){
    var t = j && j.code && S.errors[j.code];
    if (!t) return (j && j.error) || fallback;
    var p = j.params || {};
    return t.replace(/\\{(\\w+)\\}/g, function(m, k){ return k in p ? String(p[k]) : m; });
  }
  async function post(path, body){
    var h = { "content-type": "application/json" };
    if (S.csrf) h["x-csrf-token"] = S.csrf;
    var r = await fetch(path, { method: "POST", headers: h, body: JSON.stringify(body || {}), credentials: "same-origin" });
    var j = await r.json().catch(function(){ return {}; });
    if (!r.ok) throw new Error(message(j, "HTTP " + r.status));
    return j;
  }
  function busy(btn, on){ if (btn) btn.disabled = on; }
  async function run(btn, fn){ err(); busy(btn, true); try { await fn(); } catch (e) { err(e && e.message ? e.message : String(e)); } finally { busy(btn, false); } }
  // EIP-6963: extensions announce themselves with the "eip6963:announceProvider" event.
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
    await new Promise(function(r){ setTimeout(r, 150); }); // short wait for the announcements to arrive
    var rd = remembered();
    var hit = rd && wallets.find(function(w){ return w.info.rdns === rd; });
    if (hit) return (chosen = hit.provider);
    if (wallets.length === 1) { remember(wallets[0].info.rdns); return (chosen = wallets[0].provider); }
    if (!wallets.length) {
      if (window.ethereum) return (chosen = window.ethereum); // old extension without EIP-6963 support
      throw new Error(S.text.noWallet);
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
  // Which account signs. A site only sees the accounts the wallet has connected to it, and the first of them isn't
  // necessarily the one the user means (e.g. the linked wallet is the wallet's second account). So: with "linked" (the
  // approval) a connected account that is linked to the Allotr account is used, and if none is, the wallet's own account
  // picker is opened; without it (sign-in, linking) the user picks from the connected accounts or opens the picker.
  var short = function(a){ return a.slice(0, 6) + "…" + a.slice(-4); };
  var same = function(a, b){ return a.toLowerCase() === b.toLowerCase(); };
  async function connected(eth, ask){
    if (ask) await eth.request({ method: "wallet_requestPermissions", params: [{ eth_accounts: {} }] }).catch(function(){});
    return (await eth.request({ method: ask ? "eth_accounts" : "eth_requestAccounts" })) || [];
  }
  function choose(eth, accounts){
    var list = $("accountList");
    $("accountPicker").classList.remove("hidden");
    return new Promise(function(resolve, reject){
      var draw = function(xs){
        list.textContent = "";
        xs.forEach(function(a){
          var b = document.createElement("button");
          b.textContent = short(a);
          b.title = a;
          b.onclick = function(){ $("accountPicker").classList.add("hidden"); resolve(a); };
          list.appendChild(b);
        });
        var o = document.createElement("button");
        o.textContent = S.text.otherAccount;
        o.onclick = function(){ connected(eth, true).then(draw, reject); };
        list.appendChild(o);
      };
      draw(accounts);
    });
  }
  async function account(linked){
    var eth = await provider();
    var a = await connected(eth, false);
    if (!a.length) throw new Error(S.text.noAccount);
    if (!linked) return choose(eth, a);
    var ok = function(x){ return linked.some(function(w){ return same(w, x); }); };
    var hit = a.find(ok);
    if (!hit) hit = (await connected(eth, true)).find(ok);
    if (!hit) throw new Error(S.text.pickLinked + " " + linked.map(short).join(", "));
    return hit;
  }
  async function siwe(endpoint){
    var addr = await account();
    var m = await fetch("/login/siwe/message?address=" + encodeURIComponent(addr), { credentials: "same-origin" }).then(function(r){ return r.json(); });
    if (m.error) throw new Error(message(m, m.error));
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
      if (e && e.code === 4902) await eth.request({ method: "wallet_addEthereumChain", params: [{ chainId: hex, chainName: S.chain.name, nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: [S.chain.rpc], blockExplorerUrls: [S.chain.explorer] }] });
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
    var addr = await account(S.wallets && S.wallets.length ? S.wallets : null);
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
