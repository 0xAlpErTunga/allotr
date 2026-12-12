// The Safe signing page (/app/safe-sign/<token>), opened inside Safe{Wallet} as a custom Safe App. See safe-proof.ts for why it exists.
//
// It signs one `VerifySeller` message with the Safe through the Safe Apps SDK (Safe{Wallet} asks the owners to sign it
// off-chain) and shows the resulting proof code to paste into the panel. No session, no server calls: the server verifies the
// signature with ERC-1271 when the panel submits it. Plain DOM, no React: the page is tiny and loads outside the panel.
//
// What a link can and can't choose: the seller domain, the Allotr account id, the Safe and the network come from the link and
// are shown before signing. The EIP-712 domain (name, version), the type (VerifySeller) and the allowed networks are fixed
// here, so no link can turn this page into a signer for another Allotr action or another protocol.

import SafeAppsSDK from "@safe-global/safe-apps-sdk";
import { SAFE_CHAINS, SIGN_DOMAIN, encodeProof, readSignRequest, signToken, type SafeSignRequest } from "./safe-proof.ts";

const TEXTS = {
  en: {
    title: "Seller directory signature",
    intro: "This Safe is being added to the Allotr seller directory as the payment address for the domain below. Signing moves no money; it only proves this address is yours.",
    check: "Sign only if you opened this page from your own Allotr panel and the account below is yours.",
    domain: "Domain", account: "Allotr account", safe: "Safe", network: "Network",
    sign: "Sign with the Safe", signing: "Confirm the signature in Safe{Wallet}…", waiting: "Waiting for the other owners to sign. Keep this page open.",
    done: (min: number) => `Signed. Copy this code and paste it into the box next to this address in the panel's seller directory form. It's valid for about ${min} more minutes.`,
    copy: "Copy", copied: "Copied",
    notInSafe: "Open this page inside Safe{Wallet}: use the \"Sign with Safe\" link in the panel.",
    badLink: "The link is incomplete or broken. Open the \"Sign with Safe\" link in the panel again.",
    wrongSafe: (open: string, need: string) => `The open Safe is ${open}; this signature needs the Safe ${need}. Switch to the right Safe in Safe{Wallet}.`,
    wrongChain: "The Safe is on another network. Pick the right network in Safe{Wallet}.",
    onChain: "Safe{Wallet} proposed an on-chain transaction instead of an off-chain signature. Reject that transaction, turn off \"always sign on-chain\" in the Safe's settings (or update the Safe), then try again.",
    timedOut: "Not enough owners signed in time. Start again and have the owners sign within 50 minutes.",
    failed: (e: string) => `Couldn't get the signature: ${e}`,
  },
  tr: {
    title: "Satıcı dizini imzası",
    intro: "Bu Safe, aşağıdaki alan adının ödeme adresi olarak Allotr satıcı dizinine ekleniyor. İmza para hareketi yapmaz; yalnızca bu adresin sana ait olduğunu kanıtlar.",
    check: "Yalnızca bu sayfayı kendi Allotr panelinden açtıysan ve aşağıdaki hesap seninse imzala.",
    domain: "Alan adı", account: "Allotr hesabı", safe: "Safe", network: "Ağ",
    sign: "Safe ile imzala", signing: "Safe{Wallet}'ta imzayı onayla…", waiting: "Diğer sahiplerin imzası bekleniyor. Bu sayfayı açık tut.",
    done: (min: number) => `İmzalandı. Bu kodu kopyala ve paneldeki satıcı dizini formunda bu adresin yanındaki kutuya yapıştır. Yaklaşık ${min} dakika daha geçerli.`,
    copy: "Kopyala", copied: "Kopyalandı",
    notInSafe: "Bu sayfa Safe{Wallet} içinde açılmalı. Paneldeki \"Safe ile imzala\" bağlantısını kullan.",
    badLink: "Bağlantı eksik ya da bozuk. Paneldeki \"Safe ile imzala\" bağlantısını yeniden aç.",
    wrongSafe: (open: string, need: string) => `Açık olan Safe ${open}; bu imza için ${need} adresli Safe gerekiyor. Safe{Wallet}'ta doğru Safe'e geç.`,
    wrongChain: "Safe başka bir ağda. Safe{Wallet}'ta doğru ağı seç.",
    onChain: "Safe{Wallet} zincir dışı imza yerine zincirde bir işlem önerdi. O işlemi reddet, Safe ayarlarında \"her zaman zincirde imzala\" seçeneğini kapat (ya da Safe'i güncelle), sonra yeniden dene.",
    timedOut: "Yeterli sayıda sahip zamanında imzalamadı. Baştan başla; sahipler 50 dakika içinde imzalamalı.",
    failed: (e: string) => `İmza alınamadı: ${e}`,
  },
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
const MARGIN_SECONDS = 120; // a signature this close to its deadline would expire before the panel submits it
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const nowS = () => Math.floor(Date.now() / 1000);

// A signature in progress (a Safe with several owners collects them over minutes): kept for this tab so a reload resumes the
// same message instead of asking every owner again. Storage can be unavailable inside a third-party frame: then nothing is kept.
type Pending = { messageHash: string; deadline: string };
const pendingKey = `allotr.safe-sign.${signToken(location.pathname)}`;
const readPending = (): Pending | undefined => {
  try {
    const v = JSON.parse(sessionStorage.getItem(pendingKey) ?? "null") as Partial<Pending> | null;
    if (v && typeof v.messageHash === "string" && typeof v.deadline === "string" && Number(v.deadline) - nowS() > MARGIN_SECONDS) return v as Pending;
  } catch {}
  return undefined;
};
const writePending = (p: Pending | null) => {
  try {
    if (p) sessionStorage.setItem(pendingKey, JSON.stringify(p));
    else sessionStorage.removeItem(pendingKey);
  } catch {}
};

async function main() {
  const r = readSignRequest(location.pathname);
  const lang = r?.lang ?? (navigator.language || "").slice(0, 2).toLowerCase();
  const T = lang === "tr" ? TEXTS.tr : TEXTS.en;
  document.documentElement.lang = T === TEXTS.tr ? "tr" : "en";
  root.append(el("h1", { textContent: T.title }));
  if (!r) return root.append(say(T.badLink, "warn"));
  if (window.parent === window) return root.append(say(T.notInSafe, "warn"));

  const sdk = new SafeAppsSDK({ allowedDomains: [/^https:\/\/app\.safe\.global$/] });
  // getInfo never answers outside a Safe frame: give up after a few seconds
  const info = await Promise.race([sdk.safe.getInfo(), sleep(4000).then(() => undefined)]);
  if (!info) return root.append(say(T.notInSafe, "warn"));

  const dl = document.createElement("dl");
  for (const [k, v] of [[T.domain, r.domain], [T.account, r.account], [T.safe, r.payTo], [T.network, SAFE_CHAINS[r.chainId]!.name]] as const) {
    dl.append(el("dt", { textContent: k }), el("dd", { textContent: v }));
  }
  root.append(say(T.intro), dl, say(T.check));
  if (info.safeAddress.toLowerCase() !== r.payTo.toLowerCase()) return root.append(say(T.wrongSafe(info.safeAddress, r.payTo), "warn"));
  if (Number(info.chainId) !== r.chainId) return root.append(say(T.wrongChain, "warn"));

  const status = el("div");
  const button = el<HTMLButtonElement>("button", { textContent: T.sign });

  /** Asks the Safe for the signature; resolves with the pending message once Safe{Wallet} has accepted it. */
  const request = async (req: SafeSignRequest): Promise<Pending> => {
    const deadline = String(nowS() + PROOF_SECONDS);
    status.replaceChildren(say(T.signing));
    // Off-chain signing has to be asked for; a Safe{Wallet} that can't (or a Safe set to always sign on-chain) is caught below.
    await sdk.eth.setSafeSettings([{ offChainSigning: true }]).catch(() => undefined);
    const res = await sdk.txs.signTypedMessage({
      domain: { ...SIGN_DOMAIN, chainId: req.chainId },
      types: { VerifySeller: VERIFY_SELLER },
      primaryType: "VerifySeller",
      message: { domain: req.domain, account: req.account, payTo: req.payTo, deadline },
    });
    if (!("messageHash" in res)) throw new Error(T.onChain);
    return { messageHash: res.messageHash, deadline };
  };

  /** Waits until enough owners have signed (at once for a 1-of-1 Safe), then shows the proof code. */
  const collect = async (p: Pending) => {
    writePending(p);
    for (let i = 0; ; i++) {
      const signature = await sdk.safe.getOffChainSignature(p.messageHash).catch(() => "");
      if (signature && signature !== "0x") {
        const code = encodeProof({ domain: r.domain, address: r.payTo, deadline: p.deadline, signature: signature as `0x${string}` });
        const box = el<HTMLTextAreaElement>("textarea", { value: code, readOnly: true });
        const copy = el("button", { textContent: T.copy });
        copy.onclick = async () => {
          box.select();
          await navigator.clipboard.writeText(code).catch(() => document.execCommand("copy"));
          copy.textContent = T.copied;
        };
        button.remove();
        const minutes = Math.max(1, Math.floor((Number(p.deadline) - nowS() - 60) / 60));
        status.replaceChildren(say(T.done(minutes), "ok"), box, el("div", { className: "row" }, copy));
        return;
      }
      if (Number(p.deadline) - nowS() < MARGIN_SECONDS) {
        writePending(null);
        throw new Error(T.timedOut);
      }
      if (i === 0) status.replaceChildren(say(T.waiting));
      await sleep(3000);
    }
  };

  const run = async (start: () => Promise<Pending>) => {
    button.disabled = true;
    try {
      await collect(await start());
    } catch (e) {
      button.disabled = false;
      status.replaceChildren(say(T.failed(e instanceof Error ? e.message : String(e)), "warn"));
    }
  };
  button.onclick = () => void run(() => request(r));
  root.append(el("div", { className: "row" }, button), status);
  const pending = readPending();
  if (pending) void run(async () => pending);
}

void main();
