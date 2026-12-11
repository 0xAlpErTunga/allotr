// The Safe signing page (/app/safe-sign/), opened inside Safe{Wallet} as a custom Safe App. See safe-proof.ts for why it exists.
//
// It signs one `VerifySeller` message with the Safe through the Safe Apps SDK (Safe{Wallet} asks the owners to sign it
// off-chain) and shows the resulting proof code to paste into the panel. No session, no server calls: the server verifies the
// signature with ERC-1271 when the panel submits it. Plain DOM, no React: the page is tiny and loads outside the panel.

import SafeAppsSDK from "@safe-global/safe-apps-sdk";
import { encodeProof, readSignRequest, type SafeSignRequest } from "./safe-proof.ts";

const tr = (navigator.language || "").toLowerCase().startsWith("tr");
const T = tr
  ? {
      title: "Satıcı rehberi imzası",
      intro: "Bu Safe, aşağıdaki alan adı için ödeme adresi olarak Allotr satıcı rehberine ekleniyor. İmza para hareketi yapmaz; yalnızca bu adresin sana ait olduğunu kanıtlar.",
      domain: "Alan adı", account: "Allotr hesabı", safe: "Safe", network: "Ağ",
      sign: "Safe ile imzala", signing: "Safe{Wallet}'ta imzayı onayla…", waiting: "Diğer sahiplerin imzası bekleniyor…",
      done: "İmzalandı. Bu kodu kopyala ve paneldeki satıcı rehberi formunda bu adresin yanındaki kutuya yapıştır. Kod 50 dakika geçerli.",
      copy: "Kopyala", copied: "Kopyalandı",
      notInSafe: "Bu sayfa Safe{Wallet} içinde açılmalı. Paneldeki \"Safe ile imzala\" bağlantısını kullan.",
      badLink: "Bağlantı eksik ya da bozuk. Paneldeki \"Safe ile imzala\" bağlantısını yeniden aç.",
      wrongSafe: (a: string) => `Açık olan Safe ${a}; bu imza için ${"{p}"} adresli Safe gerekiyor. Safe{Wallet}'ta doğru Safe'e geç.`,
      wrongChain: "Safe başka bir ağda. Safe{Wallet}'ta doğru ağı seç.",
      onChain: "Safe{Wallet} imzayı zincirde göndermeye çalıştı. Ayarlar → Gelişmiş bölümünde zincir dışı (off-chain) imzalamayı aç ve tekrar dene.",
      failed: (e: string) => `İmza alınamadı: ${e}`,
    }
  : {
      title: "Seller directory signature",
      intro: "This Safe is being added to the Allotr seller directory as the payment address for the domain below. Signing moves no money; it only proves this address is yours.",
      domain: "Domain", account: "Allotr account", safe: "Safe", network: "Network",
      sign: "Sign with the Safe", signing: "Confirm the signature in Safe{Wallet}…", waiting: "Waiting for the other owners to sign…",
      done: "Signed. Copy this code and paste it into the box next to this address in the panel's seller directory form. It's valid for 50 minutes.",
      copy: "Copy", copied: "Copied",
      notInSafe: "Open this page inside Safe{Wallet}: use the \"Sign with Safe\" link in the panel.",
      badLink: "The link is incomplete or broken. Open the \"Sign with Safe\" link in the panel again.",
      wrongSafe: (a: string) => `The open Safe is ${a}; this signature needs the Safe {p}. Switch to the right Safe in Safe{Wallet}.`,
      wrongChain: "The Safe is on another network. Pick the right network in Safe{Wallet}.",
      onChain: "Safe{Wallet} tried to sign on-chain. Turn on off-chain signing under Settings → Advanced and try again.",
      failed: (e: string) => `Couldn't get the signature: ${e}`,
    };

const root = document.getElementById("root")!;
function el<E extends HTMLElement = HTMLElement>(tag: string, props: Record<string, unknown> = {}, ...kids: (Node | string)[]): E {
  const e = Object.assign(document.createElement(tag), props) as unknown as E;
  e.append(...kids);
  return e;
}
const say = (text: string, cls = "") => el("p", { className: cls, textContent: text });

const VERIFY_SELLER = [
  { name: "domain", type: "string" },
  { name: "account", type: "string" },
  { name: "payTo", type: "address" },
  { name: "deadline", type: "uint256" },
];
const PROOF_SECONDS = 3000; // the server accepts a deadline at most 1 hour ahead; 50 min leaves time to paste it
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function sign(sdk: SafeAppsSDK, r: SafeSignRequest, status: HTMLElement): Promise<string> {
  const deadline = String(Math.floor(Date.now() / 1000) + PROOF_SECONDS);
  status.replaceChildren(say(T.signing));
  const res = await sdk.txs.signTypedMessage({
    domain: { name: r.name, version: r.version, chainId: r.chainId },
    types: { VerifySeller: VERIFY_SELLER },
    primaryType: "VerifySeller",
    message: { domain: r.domain, account: r.account, payTo: r.payTo, deadline },
  });
  if (!("messageHash" in res)) throw new Error(T.onChain);
  // Off-chain Safe message: the signature is ready once enough owners have signed (at once for a 1-of-1 Safe).
  for (let i = 0; ; i++) {
    const signature = await sdk.safe.getOffChainSignature(res.messageHash).catch(() => "");
    if (signature && signature !== "0x") return encodeProof({ domain: r.domain, address: r.payTo, deadline, signature: signature as `0x${string}` });
    if (i === 0) status.replaceChildren(say(T.waiting));
    if (Number(deadline) - Date.now() / 1000 < 120) throw new Error(T.waiting);
    await sleep(3000);
  }
}

async function main() {
  root.append(el("h1", { textContent: T.title }));
  const r = readSignRequest(location.pathname);
  if (!r) return root.append(say(T.badLink, "warn"));
  if (window.parent === window) return root.append(say(T.notInSafe, "warn"));

  const sdk = new SafeAppsSDK({ allowedDomains: [/^https:\/\/app\.safe\.global$/] });
  // getInfo never answers outside a Safe frame: give up after a few seconds
  const info = await Promise.race([sdk.safe.getInfo(), sleep(4000).then(() => undefined)]);
  if (!info) return root.append(say(T.notInSafe, "warn"));

  const dl = document.createElement("dl");
  for (const [k, v] of [[T.domain, r.domain], [T.account, r.account], [T.safe, r.payTo], [T.network, String(r.chainId)]] as const) {
    dl.append(Object.assign(document.createElement("dt"), { textContent: k }), Object.assign(document.createElement("dd"), { textContent: v }));
  }
  root.append(say(T.intro), dl);
  if (info.safeAddress.toLowerCase() !== r.payTo.toLowerCase()) return root.append(say(T.wrongSafe(info.safeAddress).replace("{p}", r.payTo), "warn"));
  if (Number(info.chainId) !== r.chainId) return root.append(say(T.wrongChain, "warn"));

  const status = el("div");
  const button = el<HTMLButtonElement>("button", { textContent: T.sign });
  button.onclick = async () => {
    button.disabled = true;
    try {
      const code = await sign(sdk, r, status);
      const box = el<HTMLTextAreaElement>("textarea", { value: code, readOnly: true });
      const copy = el("button", { textContent: T.copy });
      copy.onclick = async () => {
        box.select();
        await navigator.clipboard.writeText(code).catch(() => document.execCommand("copy"));
        copy.textContent = T.copied;
      };
      button.remove();
      status.replaceChildren(say(T.done, "ok"), box, el("div", { className: "row" }, copy));
    } catch (e) {
      button.disabled = false;
      status.replaceChildren(say(T.failed(e instanceof Error ? e.message : String(e)), "warn"));
    }
  };
  root.append(el("div", { className: "row" }, button), status);
}

void main();
