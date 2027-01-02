// The owner's page, served by the signer itself: is signing open, how much of the limits is used, lock, open, change. Only for the owner of
// this service, so it is in their language. It loads nothing from anywhere; every button is one signature in the wallet (owner.ts).

import type { NetworkInfo } from "@allotrxyz/shared/networks";

const CSS = `
:root{color-scheme:light dark;--bg:#f6f5f2;--card:#fff;--ink:#191919;--soft:#65635d;--line:#dedbd3;--ok:#17713f;--bad:#b3261e;--fill:#191919}
@media(prefers-color-scheme:dark){:root{--bg:#131312;--card:#1d1d1b;--ink:#f1efe9;--soft:#a5a299;--line:#35342f;--ok:#63c98f;--bad:#ff8a80;--fill:#f1efe9}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,sans-serif}
main{max-width:560px;margin:0 auto;padding:32px 16px 64px}h1{font-size:16px;font-weight:600;margin:0 0 24px;color:var(--soft)}h2{font-size:16px;margin:0 0 4px}
section{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:20px;margin:0 0 16px}[hidden]{display:none!important}
#state{font-size:32px;line-height:1.2;font-weight:650;margin:0 0 8px}.ok{color:var(--ok)}.bad{color:var(--bad)}p{margin:0 0 12px}.soft{color:var(--soft);font-size:14px}
button{font:inherit;font-weight:600;min-height:44px;padding:8px 20px;border-radius:8px;border:1px solid var(--line);background:transparent;color:var(--ink);cursor:pointer}
button.main{background:var(--fill);color:var(--bg);border-color:var(--fill)}button:disabled{opacity:.5;cursor:default}button:focus-visible,input:focus-visible{outline:2px solid var(--ink);outline-offset:2px}
.bar{margin:16px 0 0}.bar span+span{white-space:nowrap}.bar div{display:flex;justify-content:space-between;gap:12px;font-variant-numeric:tabular-nums}.track{height:8px;border-radius:4px;background:var(--line);overflow:hidden;margin-top:4px}
.track i{display:block;height:100%;background:var(--fill)}label{display:flex;justify-content:space-between;align-items:center;gap:12px;margin:12px 0}
#looks{list-style:none;margin:0;padding:0}#looks li{border-top:1px solid var(--line);padding:12px 0;overflow-wrap:anywhere}#looks li:last-child{padding-bottom:0}
input{font:inherit;width:120px;min-height:44px;padding:8px 12px;border-radius:8px;border:1px solid var(--line);background:var(--bg);color:var(--ink);text-align:right}
#msg{min-height:24px;margin:16px 0}#msg,#who{overflow-wrap:anywhere}#look,#sends{display:flex;flex-wrap:wrap;gap:8px}#sends:not(:empty){margin-top:16px}#eye{font-weight:600}`;

const JS = `
const $=(id)=>document.getElementById(id);let cur,net;
const fmt=(n)=>(n/1e6).toLocaleString("tr-TR",{maximumFractionDigits:2});
const say=(t,bad)=>{$("msg").textContent=t;$("msg").className=bad?"bad":""};
let eth;const found=[]; // every wallet extension announces itself (EIP-6963); window.ethereum is whichever came first
function wallets(){$("look").replaceChildren(...(found.length?found:[{info:{name:""},provider:window.ethereum}]).map((w)=>{const b=document.createElement("button");b.className="main";
  b.textContent=w.info.name?w.info.name.slice(0,40)+" ile aç":"Cüzdanla aç";b.onclick=()=>{eth=w.provider;go(0,()=>order("status"),"")};return b}))}
addEventListener("eip6963:announceProvider",(e)=>{const d=e.detail;if(!d||!d.info||!d.provider||found.some((w)=>w.info.uuid===d.info.uuid))return;found.push(d);wallets()});
async function order(action,value){
  if(!eth)throw new Error("Bu tarayıcıda cüzdan yok. Sayfayı cüzdan eklentisi olan tarayıcıda ya da telefondaki cüzdan uygulamasının içinde aç.");
  const [from]=await eth.request({method:"eth_requestAccounts"});$("who").textContent="Bağlı hesap: "+from;$("other").hidden=false;
  const {number,chainId}=await(await fetch("/owner",{cache:"no-store"})).json();
  net="0x"+chainId.toString(16);await eth.request({method:"wallet_switchEthereumChain",params:[{chainId:net}]}).catch(()=>{});
  const o={action,value:value||"",number,until:Math.floor(Date.now()/1000)+300};
  const td={domain:{name:"Allotr signer",version:"1",chainId},primaryType:"Order",message:o,types:{EIP712Domain:[{name:"name",type:"string"},{name:"version",type:"string"},{name:"chainId",type:"uint256"}],Order:[{name:"action",type:"string"},{name:"value",type:"string"},{name:"number",type:"uint256"},{name:"until",type:"uint256"}]}};
  const signature=await eth.request({method:"eth_signTypedData_v4",params:[from,JSON.stringify(td)]});
  const r=await fetch("/owner",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({order:o,signature})});
  const b=await r.json();
  if(!r.ok)throw new Error(b.error.code==="signature"?"Bu hesap kilit cüzdanı değil: "+from+". Başka hesap seç'e basıp doğru hesabı seç ya da başka bir cüzdanla aç.":b.error.code==="late"||b.error.code==="used"?"İmzanın süresi geçti, yeniden dene.":b.error.message);
  return b;
}
function bar(name,used,limit){const d=document.createElement("div");d.className="bar";const row=document.createElement("div");const a=document.createElement("span"),b=document.createElement("span");
  a.textContent=name;b.textContent=fmt(used)+" / "+fmt(limit)+" USDC";row.append(a,b);const t=document.createElement("div");t.className="track";const i=document.createElement("i");i.style.width=Math.min(100,limit?used/limit*100:100)+"%";t.append(i);d.append(row,t);return d}
function show(s){cur=s;$("in").hidden=true;$("all").hidden=false;
  $("state").textContent=s.lock?"Kilitli":"Açık";$("state").className=s.lock?"bad":"ok";
  $("why").textContent=s.lock?"Ödeme ve para yükleme imzalanmıyor. İzin iptali ve iade çalışıyor.":"Ödemeler sınırların içinde imzalanıyor.";
  $("reason").textContent=s.lock?new Date(s.lock.at*1000).toLocaleString("tr-TR")+" · "+({server:"sunucu ya da güvenlik motoru kilitledi",signer:"imza servisi kendisi kilitledi",owner:"sen kilitledin"})[s.lock.by]+(s.lock.by==="owner"?"":" · "+s.lock.why):"";
  $("lock").hidden=!!s.lock;$("open").hidden=!s.lock;$("renewed").hidden=!s.lock||s.lock.by==="owner"&&!s.lock.theft;$("theft").hidden=!(s.lock&&s.lock.theft);$("open").textContent=s.lock&&s.lock.theft?"Hırsızlık değildi, kilidi aç":"Kilidi aç";$("open").className=s.lock&&s.lock.theft?"":"main";
  const l=s.limits,u=s.used;$("bars").replaceChildren(bar("Yeni adreslere, son bir saat",u.new.hour,l.newHour),bar("Yeni adreslere, son bir gün",u.new.day,l.newDay),bar("Herkese, son bir saat",u.all.hour,l.allHour),bar("Herkese, son bir gün",u.all.day,l.allDay),bar("Bizim ücretlerimiz, son bir gün",u.fees.day,s.feesPerDay));
  const none=document.createElement("li");none.textContent="Henüz kimse bakmadı.";
  $("looks").replaceChildren(...(s.looks.length?s.looks.map((x)=>{const li=document.createElement("li"),a=document.createElement("div"),b=document.createElement("div");b.className="soft";
    a.textContent=x.who+": "+x.why;b.textContent=new Date(x.at*1000).toLocaleString("tr-TR")+" · "+(x.by==="panel"?"Yönetim sayfası":"komutla")+" · "+x.what;li.append(a,b);return li}):[none]));
  const e=s.eye,old=s.now-e.ok>1200;$("eye").textContent=!e.ok?"Henüz bakmadı.":old?"Zinciri göremiyor.":"Her şey yolunda.";$("eye").className=old?"bad":"ok";
  $("eyes").textContent=e.ok?e.wallets.toLocaleString("tr-TR")+" agent cüzdanını izliyor. Son bakış: "+new Date(e.ok*1000).toLocaleString("tr-TR")+(e.error?" · Son hata: "+e.error:""):"İlk bakış birkaç dakika sürer.";
  $("kept").textContent=s.kept.toLocaleString("tr-TR")+" izin için iptal imzası hazır.";$("end").disabled=!s.kept;
  const t=s.endings;if(t){$("sends").replaceChildren(...t.map((x,i)=>{const b=document.createElement("button");b.type="button";b.textContent=(t.length>1?(i+1)+". işlem: ":"")+x.grants+" izni iptal et";
    b.onclick=async()=>{b.disabled=true;say("Cüzdanında onayla.");try{const [from]=await eth.request({method:"eth_requestAccounts"});
      await eth.request({method:"wallet_switchEthereumChain",params:[{chainId:net}]}).catch(()=>{});if(Number(await eth.request({method:"eth_chainId"}))!==Number(net))throw new Error("Cüzdanın başka bir ağda. Cüzdanda ağı "+NAME+" yap, sonra yeniden bas.");
      const h=await eth.request({method:"eth_sendTransaction",params:[{from,chainId:net,to:x.to,data:x.data,gas:"0x"+x.gas.toString(16)}]});b.textContent=x.grants+" izin için gönderildi";say("Gönderildi: "+h)}
      catch(e){b.disabled=false;say(e&&e.code===4001?"Cüzdanda iptal ettin, bu işlem gönderilmedi.":(e&&e.message)||"Gönderilemedi, yeniden dene.",true)}};return b}))}
  else $("sends").replaceChildren();
  for(const k of ["newHour","newDay","allHour","allDay"])$(k).value=l[k]/1e6}
async function go(b,f,done){for(const x of document.querySelectorAll("button"))x.disabled=true;say("Cüzdanında onayla.");
  try{show(await f());say(done)}catch(e){say(e&&e.code===4001?"Cüzdanda iptal ettin, bir şey değişmedi.":(e&&e.message)||"Olmadı, yeniden dene.",true)}
  for(const x of document.querySelectorAll("button"))x.disabled=false;if(cur)$("end").disabled=!cur.kept}
wallets();dispatchEvent(new Event("eip6963:requestProvider"));
$("other").onclick=()=>go(0,async()=>{await eth.request({method:"wallet_requestPermissions",params:[{eth_accounts:{}}]});return order("status")},"");$("again").onclick=()=>go(0,()=>order("status"),"Yenilendi.");
$("lock").onclick=()=>go(0,()=>order("lock","sahibi kilitledi"),"Kilitlendi.");
$("open").onclick=()=>go(0,()=>order("open"),"Açıldı. Güvenlik motoru da kilitliyse onu Yönetim sayfasından ayrıca aç.");
$("back").onclick=()=>confirm("Agent'ların anahtarları gerçekten sunucuya geri döndü mü? Bundan sonra bu servis onların cüzdanlarındaki hırsızlığı yalnızca haber verir, kilitlemez.")&&go(0,()=>order("open","back"),"Tamam. Anahtarlar yeniden buraya gelip bir şey imzalanana kadar bu servis agent cüzdanlarında gördüklerini yalnızca haber verir.");
$("renewed").onclick=()=>confirm("Sunucuda bütün agent'ların anahtarları değişti mi? Şimdiki bütün agent'lar bırakılır: onlar için bir daha ödeme imzalanmaz, bu geri alınamaz.")&&go(0,()=>order("open","renewed"),"Açıldı. Eski agent'lar için artık yalnızca iptal ve iade imzalanır. Güvenlik motoru da kilitliyse onu Yönetim sayfasından ayrıca aç.");
$("end").onclick=()=>go(0,async()=>{const r=await order("revokes");r.asked=true;return r},"").then(()=>{if(cur&&cur.asked)say((cur.endings.length?"Hazır. Aşağıdaki her düğme cüzdanından bir işlem gönderir, ağ ücretini o cüzdan öder.":"Bu yolla bitirilecek izin yok.")+(cur.left?" Geriye "+cur.left+" izin daha kalıyor: bunlar gönderilince düğmeye yeniden bas.":"")+(cur.taken?" Hırsız "+cur.taken+" iznin cüzdanını bir sözleşmeye devretmiş, onlar böyle bitmez: sunucudaki kurtarma ya da izni veren kullanıcının kendisi bitirebilir.":""))});
$("form").onsubmit=(e)=>{e.preventDefault();const l={};for(const k of ["newHour","newDay","allHour","allDay"]){const v=Number($(k).value);if(!(v>=0&&v<=1e6))return say("Sınırlar 0 ile 1.000.000 arasında olmalı.",true);l[k]=Math.round(v*1e6)}
  if(l.newHour>l.allHour||l.newDay>l.allDay)return say("Yeni adreslerin sınırı herkesinkinden büyük olamaz.",true);
  go(0,()=>order("limits",JSON.stringify(l)),"Yeni sınırlar geçerli.")};`;

const html = (n: NetworkInfo) => `<!doctype html><html lang="tr"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Allotr imza servisi</title><style nonce="NONCE">${CSS}</style>
<main><h1>Allotr imza servisi · ${n.name}</h1>
<section id="in"><h2>Durumu görmek için cüzdanınla imzala</h2><p class="soft">Yalnızca bu servisin sahibi görebilir. İmza ücretsizdir, para hareketi olmaz.</p><div id="look"></div></section>
<div id="all" hidden>
<section><p id="state"></p><p id="why"></p><p id="reason" class="soft"></p><p id="theft" class="soft" hidden>Anahtarlar çalındıysa önce sunucuda agent'ların anahtarlarını değiştir (acil durum kâğıdı, bölüm A; docs/self-hosting.md), sonra soldaki düğmeye bas. Böylece hırsız elindeki eski anahtarlarla servisi yeniden kilitleyemez.</p><button id="lock">Kilitle</button> <button id="renewed" class="main" hidden>Anahtarlar değişti, kilidi aç</button> <button id="open" class="main" hidden>Kilidi aç</button> <button id="again">Yenile</button></section>
<section><h2>Ne kadar çıktı</h2><p class="soft">Yeni adres: henüz az sayıda agent'ın ödediği ya da ilk ödemesi yakın zamanda olan adres.</p><div id="bars"></div></section>
<section><h2>Sınırlar (USDC)</h2><p class="soft">Sınır dolunca ödeme reddedilir, servis kilitlenmez. İadeler sınıra girmez.</p><form id="form">
<label>Yeni adreslere, bir saatte<input id="newHour" inputmode="decimal" type="number" min="0" step="any" required></label>
<label>Yeni adreslere, bir günde<input id="newDay" inputmode="decimal" type="number" min="0" step="any" required></label>
<label>Herkese, bir saatte<input id="allHour" inputmode="decimal" type="number" min="0" step="any" required></label>
<label>Herkese, bir günde<input id="allDay" inputmode="decimal" type="number" min="0" step="any" required></label>
<button>Sınırları değiştir</button></form></section>
<section><h2>Kendi gözüyle izleme</h2><p class="soft">Bu servis zinciri sunucudan bağımsız izler. Kendi imzalamadığı bir çıkış görürse kendini kilitler.</p><p id="eye"></p><p id="eyes" class="soft"></p></section>
<section><h2>Acil durum: bütün izinleri iptal et</h2><p class="soft">Sunucu cevap vermiyorsa ya da başkasının elindeyse kullan. Kullanıcıların bütün harcama izinleri zincirde biter, sonra her kullanıcının yeniden izin vermesi gerekir. Önce kaç izin olduğunu gösterir, sen basmadan hiçbir şey gönderilmez.</p><p id="kept" class="soft"></p><button id="end">İptal işlemlerini hazırla</button><div id="sends"></div></section>
<section><h2>Anahtarlar sunucuya döndüyse</h2><p class="soft">Yalnızca imza servisini bırakıp anahtarları sunucuya geri aldıysan (signer:keys, back) bas. Sunucu artık kendi imzaladığı için bu servis ödemeleri hırsızlık sanmaz.</p><button id="back">Anahtarlar sunucuya döndü</button></section>
<section><h2>Harcama geçmişine kim baktı</h2><p class="soft">Komutla bakılan son 20 kayıt, altında Yönetim sayfasından son 10. Buradan da sunucudan da silinemez.</p><ul id="looks"></ul></section></div>
<p id="msg" role="status"></p><p id="who" class="soft"></p><button id="other" hidden>Başka hesap seç</button></main><script nonce="NONCE">const NAME=${JSON.stringify(n.name)};${JS}</script></html>`;

export function ownerPage(n: NetworkInfo): Response {
  const nonce = crypto.randomUUID().replaceAll("-", "");
  return new Response(html(n).replaceAll("NONCE", nonce), {
    headers: {
      "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "x-frame-options": "DENY",
      "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      "strict-transport-security": "max-age=31536000",
    },
  });
}
