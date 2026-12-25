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
    rejected: "The signature was declined in Safe{Wallet}; nothing was signed.",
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
    rejected: "İmza Safe{Wallet}'ta reddedildi; hiçbir şey imzalanmadı.",
  },
  de: {
    title: "Signatur für das Verkäuferverzeichnis",
    intro: "Dieser Safe wird als Zahlungsadresse für die Domain unten ins Allotr-Verkäuferverzeichnis eingetragen. Die Signatur bewegt kein Geld; sie beweist nur, dass diese Adresse dir gehört.",
    check: "Signiere nur, wenn du diese Seite aus deinem eigenen Allotr-Panel geöffnet hast und das Konto unten deins ist.",
    domain: "Domain", account: "Allotr-Konto", safe: "Safe", network: "Netzwerk",
    sign: "Mit dem Safe signieren", signing: "Bestätige die Signatur in Safe{Wallet}…", waiting: "Warte auf die Signaturen der anderen Inhaber. Lass diese Seite offen.",
    done: (min: number) => `Signiert. Kopier diesen Code und füg ihn im Verkäuferverzeichnis-Formular des Panels in das Feld neben dieser Adresse ein. Er gilt noch etwa ${min} Minuten.`,
    copy: "Kopieren", copied: "Kopiert",
    notInSafe: "Öffne diese Seite in Safe{Wallet}: Nutze den Link \"Mit Safe signieren\" im Panel.",
    badLink: "Der Link ist unvollständig oder kaputt. Öffne den Link \"Mit Safe signieren\" im Panel noch einmal.",
    wrongSafe: (open: string, need: string) => `Geöffnet ist der Safe ${open}; diese Signatur braucht den Safe ${need}. Wechsle in Safe{Wallet} zum richtigen Safe.`,
    wrongChain: "Der Safe ist in einem anderen Netzwerk. Wähl in Safe{Wallet} das richtige Netzwerk.",
    onChain: "Safe{Wallet} hat statt einer Off-chain-Signatur eine On-chain-Transaktion vorgeschlagen. Lehn diese Transaktion ab, schalte in den Safe-Einstellungen \"immer on-chain signieren\" aus (oder aktualisiere den Safe) und versuch es noch einmal.",
    timedOut: "Nicht genug Inhaber haben rechtzeitig signiert. Fang neu an; die Inhaber müssen innerhalb von 50 Minuten signieren.",
    failed: (e: string) => `Die Signatur konnte nicht eingeholt werden: ${e}`,
    rejected: "Die Signatur wurde in Safe{Wallet} abgelehnt; es wurde nichts signiert.",
  },
  es: {
    title: "Firma para el directorio de vendedores",
    intro: "Este Safe se está añadiendo al directorio de vendedores de Allotr como dirección de pago del dominio de abajo. Firmar no mueve dinero; solo demuestra que esta dirección es tuya.",
    check: "Firma solo si abriste esta página desde tu propio panel de Allotr y la cuenta de abajo es tuya.",
    domain: "Dominio", account: "Cuenta de Allotr", safe: "Safe", network: "Red",
    sign: "Firmar con el Safe", signing: "Confirma la firma en Safe{Wallet}…", waiting: "Esperando a que firmen los demás dueños. Deja esta página abierta.",
    done: (min: number) => `Firmado. Copia este código y pégalo en la casilla junto a esta dirección en el formulario del directorio de vendedores del panel. Vale unos ${min} minutos más.`,
    copy: "Copiar", copied: "Copiado",
    notInSafe: "Abre esta página dentro de Safe{Wallet}: usa el enlace \"Firmar con Safe\" del panel.",
    badLink: "El enlace está incompleto o roto. Vuelve a abrir el enlace \"Firmar con Safe\" del panel.",
    wrongSafe: (open: string, need: string) => `El Safe abierto es ${open}; esta firma necesita el Safe ${need}. Cambia al Safe correcto en Safe{Wallet}.`,
    wrongChain: "El Safe está en otra red. Elige la red correcta en Safe{Wallet}.",
    onChain: "Safe{Wallet} propuso una transacción en la cadena en lugar de una firma fuera de la cadena. Rechaza esa transacción, desactiva \"firmar siempre en la cadena\" en los ajustes del Safe (o actualiza el Safe) y vuelve a intentarlo.",
    timedOut: "No firmaron suficientes dueños a tiempo. Empieza de nuevo; los dueños deben firmar en menos de 50 minutos.",
    failed: (e: string) => `No se pudo obtener la firma: ${e}`,
    rejected: "La firma se rechazó en Safe{Wallet}; no se firmó nada.",
  },
  ru: {
    title: "Подпись для каталога продавцов",
    intro: "Этот Safe добавляется в каталог продавцов Allotr как платёжный адрес для домена ниже. Подпись не перемещает деньги; она только доказывает, что этот адрес ваш.",
    check: "Подписывайте, только если открыли эту страницу из своей панели Allotr и аккаунт ниже ваш.",
    domain: "Домен", account: "Аккаунт Allotr", safe: "Safe", network: "Сеть",
    sign: "Подписать через Safe", signing: "Подтвердите подпись в Safe{Wallet}…", waiting: "Ждём подписей других владельцев. Не закрывайте эту страницу.",
    done: (min: number) => `Подписано. Скопируйте этот код и вставьте его в поле рядом с этим адресом в форме каталога продавцов в панели. Он действует ещё примерно ${min} минут.`,
    copy: "Копировать", copied: "Скопировано",
    notInSafe: "Откройте эту страницу внутри Safe{Wallet}: воспользуйтесь ссылкой «Подписать через Safe» в панели.",
    badLink: "Ссылка неполная или повреждена. Откройте ссылку «Подписать через Safe» в панели ещё раз.",
    wrongSafe: (open: string, need: string) => `Открыт Safe ${open}; для этой подписи нужен Safe ${need}. Переключитесь на нужный Safe в Safe{Wallet}.`,
    wrongChain: "Safe находится в другой сети. Выберите нужную сеть в Safe{Wallet}.",
    onChain: "Safe{Wallet} предложил транзакцию в блокчейне вместо подписи вне блокчейна. Отклоните эту транзакцию, отключите в настройках Safe «всегда подписывать в блокчейне» (или обновите Safe) и попробуйте снова.",
    timedOut: "Недостаточно владельцев подписали вовремя. Начните заново; владельцы должны подписать в течение 50 минут.",
    failed: (e: string) => `Не удалось получить подпись: ${e}`,
    rejected: "Подпись отклонена в Safe{Wallet}; ничего не подписано.",
  },
  ja: {
    title: "販売者ディレクトリの署名",
    intro: "この Safe を、下のドメインの支払いアドレスとして Allotr の販売者ディレクトリに追加します。署名でお金は動きません。このアドレスがあなたのものであることを証明するだけです。",
    check: "自分の Allotr パネルからこのページを開き、下のアカウントが自分のものである場合だけ署名してください。",
    domain: "ドメイン", account: "Allotr アカウント", safe: "Safe", network: "ネットワーク",
    sign: "Safe で署名", signing: "Safe{Wallet} で署名を確認してください…", waiting: "ほかの所有者の署名を待っています。このページは開いたままにしてください。",
    done: (min: number) => `署名しました。このコードをコピーし、パネルの販売者ディレクトリのフォームで、このアドレスの横の欄に貼り付けてください。あと約${min}分有効です。`,
    copy: "コピー", copied: "コピーしました",
    notInSafe: "このページは Safe{Wallet} の中で開いてください。パネルの「Safe で署名」リンクを使います。",
    badLink: "リンクが不完全か壊れています。パネルの「Safe で署名」リンクをもう一度開いてください。",
    wrongSafe: (open: string, need: string) => `開いている Safe は ${open} です。この署名には Safe ${need} が必要です。Safe{Wallet} で正しい Safe に切り替えてください。`,
    wrongChain: "Safe が別のネットワークにあります。Safe{Wallet} で正しいネットワークを選んでください。",
    onChain: "Safe{Wallet} がオフチェーン署名ではなくオンチェーンのトランザクションを提案しました。そのトランザクションを拒否し、Safe の設定で「常にオンチェーンで署名」をオフにして（または Safe を更新して）、もう一度お試しください。",
    timedOut: "時間内に署名した所有者が足りませんでした。最初からやり直し、所有者は50分以内に署名してください。",
    failed: (e: string) => `署名を取得できませんでした：${e}`,
    rejected: "Safe{Wallet}で署名が拒否されました。何も署名されていません。",
  },
  ko: {
    title: "판매자 디렉터리 서명",
    intro: "이 Safe를 아래 도메인의 결제 주소로 Allotr 판매자 디렉터리에 추가하고 있어요. 서명으로 돈이 움직이지는 않아요. 이 주소가 내 것임을 증명할 뿐이에요.",
    check: "내 Allotr 패널에서 이 페이지를 열었고 아래 계정이 내 것일 때만 서명하세요.",
    domain: "도메인", account: "Allotr 계정", safe: "Safe", network: "네트워크",
    sign: "Safe로 서명", signing: "Safe{Wallet}에서 서명을 확인하세요…", waiting: "다른 소유자의 서명을 기다리고 있어요. 이 페이지를 열어 두세요.",
    done: (min: number) => `서명했어요. 이 코드를 복사해 패널의 판매자 디렉터리 양식에서 이 주소 옆 칸에 붙여 넣으세요. 약 ${min}분 더 유효해요.`,
    copy: "복사", copied: "복사했어요",
    notInSafe: "이 페이지는 Safe{Wallet} 안에서 열어야 해요. 패널의 \"Safe로 서명\" 링크를 쓰세요.",
    badLink: "링크가 불완전하거나 깨졌어요. 패널의 \"Safe로 서명\" 링크를 다시 여세요.",
    wrongSafe: (open: string, need: string) => `열린 Safe는 ${open}이에요. 이 서명에는 Safe ${need}가 필요해요. Safe{Wallet}에서 올바른 Safe로 바꾸세요.`,
    wrongChain: "Safe가 다른 네트워크에 있어요. Safe{Wallet}에서 올바른 네트워크를 고르세요.",
    onChain: "Safe{Wallet}가 오프체인 서명 대신 온체인 트랜잭션을 제안했어요. 그 트랜잭션을 거부하고 Safe 설정에서 \"항상 온체인으로 서명\"을 끈 뒤(또는 Safe를 업데이트한 뒤) 다시 시도하세요.",
    timedOut: "시간 안에 서명한 소유자가 부족해요. 처음부터 다시 시작하고, 소유자들은 50분 안에 서명해야 해요.",
    failed: (e: string) => `서명을 받을 수 없어요: ${e}`,
    rejected: "Safe{Wallet}에서 서명을 거절했어요. 아무것도 서명되지 않았어요.",
  },
  zh: {
    title: "卖家目录签名",
    intro: "这个 Safe 正在作为下方域名的收款地址加入 Allotr 卖家目录。签名不会转移任何资金，只是证明这个地址属于你。",
    check: "只有当你是从自己的 Allotr 面板打开这个页面，并且下方账户是你的时，才签名。",
    domain: "域名", account: "Allotr 账户", safe: "Safe", network: "网络",
    sign: "用 Safe 签名", signing: "请在 Safe{Wallet} 中确认签名…", waiting: "正在等待其他所有者签名。请保持这个页面打开。",
    done: (min: number) => `已签名。复制这个代码，粘贴到面板卖家目录表单中这个地址旁边的输入框。大约还有 ${min} 分钟有效。`,
    copy: "复制", copied: "已复制",
    notInSafe: "请在 Safe{Wallet} 内打开这个页面：使用面板中的“用 Safe 签名”链接。",
    badLink: "链接不完整或已损坏。请重新打开面板中的“用 Safe 签名”链接。",
    wrongSafe: (open: string, need: string) => `当前打开的 Safe 是 ${open}；这个签名需要 Safe ${need}。请在 Safe{Wallet} 中切换到正确的 Safe。`,
    wrongChain: "这个 Safe 在另一个网络上。请在 Safe{Wallet} 中选择正确的网络。",
    onChain: "Safe{Wallet} 提议了一笔链上交易，而不是链下签名。请拒绝这笔交易，在 Safe 设置中关闭“始终在链上签名”（或更新 Safe），然后重试。",
    timedOut: "没有足够的所有者及时签名。请重新开始；所有者需要在 50 分钟内签名。",
    failed: (e: string) => `无法获取签名：${e}`,
    rejected: "签名在 Safe{Wallet} 中被拒绝，没有签署任何内容。",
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
  const key = (Object.hasOwn(TEXTS, lang) ? lang : "en") as keyof typeof TEXTS;
  const T = TEXTS[key];
  document.documentElement.lang = key === "zh" ? "zh-Hans" : key;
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
      console.error("[Allotr]", e);
      const why = e instanceof Error ? e.message : String(e);
      status.replaceChildren(say(/reject|denied|declin/i.test(why) ? T.rejected : why === T.onChain || why === T.timedOut ? why : T.failed(why), "warn"));
    }
  };
  button.onclick = () => void run(() => request(r));
  root.append(el("div", { className: "row" }, button), status);
  const pending = readPending();
  if (pending) void run(async () => pending);
}

void main();
