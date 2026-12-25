// Sign-in and connection consent page (plain server-rendered HTML + a little inline JS; no build step).
//
// Steps: (1) sign in: email code / Google / wallet (SIWE) → (2) if the account has no wallet, link one (SIWE) →
// (3) "May app X spend from this account?" → EIP-712 signature with a linked wallet → back to the client.
// Wallet: a browser extension (EIP-1193) or Base Account (no extension: a Coinbase window opens; its module is built with the
// panel, apps/web/src/base-wallet.ts, and offered only when that build is served). EIP-6963 finds every extension and the user
// picks (not left to whichever extension claimed window.ethereum); the choice is remembered for the tab.
// Messages to sign are generated on the server (SIWE text, consent typed data); the page only asks for the signature.
// Security: every value from the server is either HTML-escaped or carried in a JSON data block (`<` escaped);
// the CSP only allows this page's nonce'd script; the page can't be framed by another site (clickjacking).
// Language: English by default; Turkish, German, Spanish, Russian, Japanese, Korean and Chinese selectable (`?lang=tr`, remembered in the `allotr_lang` cookie the panel shares);
// otherwise the browser's Accept-Language decides. Server errors carry a code (@allotrxyz/shared api-errors): the page gets the
// catalog for its language and shows the translation. Wallet and network errors get a plain sentence; only a text nobody
// recognizes is shown as it is, named as the technical detail.

import { API_ERRORS, ApiError, apiErrorsDe, apiErrorsEs, apiErrorsJa, apiErrorsKo, apiErrorsRu, apiErrorsTr, apiErrorsZh, formatApiError, type ApiErrorCatalog } from "@allotrxyz/shared";
import { GoogleError } from "./google.ts";
import { AuthorizeError } from "./oauth.ts";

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
  /** URL of the Base Account module (see AuthHttpOptions.baseWallet). */
  baseWallet?: string;
  /** For wallet_addEthereumChain when the wallet doesn't know the network yet (from the network registry). */
  chain?: { name: string; rpc: string; explorer: string };
};

// The page languages are the keys of TEXT below (a new language = a new TEXT entry + its error catalog in ERRORS).
export type PageLang = keyof typeof TEXT;
export const LANG_COOKIE = "allotr_lang";
export const isPageLang = (v: unknown): v is PageLang => typeof v === "string" && Object.hasOwn(TEXT, v);
/** Page language: explicit choice (query) → saved choice (cookie) → browser preferences in order → English. */
/** BCP 47 tag for the page: Chinese is Simplified ("zh-Hans") so fonts and line breaking match. */
const htmlLang = (lang: PageLang): string => (lang === "zh" ? "zh-Hans" : lang);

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
    rejected: "You declined the request in your wallet; nothing was done.",
    walletBusy: "Your wallet already has an open request. Open the wallet, answer it, then try again.",
    offline: "Couldn't reach the server. Check your connection and try again.",
    serverError: "The server ran into a problem. Try again in a minute.",
    failed: "Something went wrong. Technical detail:",
    googleFailed: "Google sign-in couldn't be completed. Start it again; if it keeps happening, sign in with your email or a wallet.",
    appRequest: "The app's connection request isn't valid. Technical detail:",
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
    browserWallet: "Browser wallet",
    noWallet: "No wallet extension found in the browser (MetaMask, Rabby, Coinbase Wallet...)",
    noAccount: "no wallet account selected",
    whichAccount: "Which account?",
    otherAccount: "Another account…",
    pickLinked: "Pick an account that is linked to your Allotr account in your wallet:",
    switchAccount: "Use another Allotr account",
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
    rejected: "İsteği cüzdanında reddettin; hiçbir işlem yapılmadı.",
    walletBusy: "Cüzdanında bekleyen bir istek var. Cüzdanı aç, onu yanıtla, sonra tekrar dene.",
    offline: "Sunucuya ulaşılamadı. Bağlantını kontrol edip tekrar dene.",
    serverError: "Sunucuda bir sorun oldu. Bir dakika sonra tekrar dene.",
    failed: "Bir şeyler ters gitti. Teknik ayrıntı:",
    googleFailed: "Google ile giriş tamamlanamadı. Baştan başlat; sürerse e-postanla ya da cüzdanınla giriş yap.",
    appRequest: "Uygulamanın bağlantı isteği geçerli değil. Teknik ayrıntı:",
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
    browserWallet: "Tarayıcı cüzdanı",
    noWallet: "Tarayıcıda cüzdan eklentisi bulunamadı (MetaMask, Rabby, Coinbase Wallet...)",
    noAccount: "cüzdan hesabı seçilmedi",
    whichAccount: "Hangi hesap?",
    otherAccount: "Başka bir hesap…",
    pickLinked: "Cüzdanında Allotr hesabına bağlı bir hesap seç:",
    switchAccount: "Başka bir Allotr hesabı kullan",
    name: "Türkçe",
    legal: "Devam ederek {terms} kabul etmiş olursun. Verilerini nasıl kullandığımızı {privacy} anlatıyoruz.",
    termsName: "Kullanım Koşulları'nı",
    privacyName: "Gizlilik Politikası'nda",
    legalBase: "https://allotr.xyz/tr",
  },
  de: {
    errorTitle: "Allotr-Verbindungsfehler",
    errorHeading: "Verbindung fehlgeschlagen",
    errorBack: "Geh zurück zur App, die du verbinden wolltest, und versuch es noch einmal.",
    rejected: "Du hast die Anfrage in deiner Wallet abgelehnt; es wurde nichts ausgeführt.",
    walletBusy: "In deiner Wallet ist noch eine Anfrage offen. Öffne die Wallet, beantworte sie und versuch es noch einmal.",
    offline: "Der Server ist nicht erreichbar. Prüf deine Verbindung und versuch es noch einmal.",
    serverError: "Auf dem Server ist ein Problem aufgetreten. Versuch es in einer Minute noch einmal.",
    failed: "Etwas ist schiefgegangen. Technisches Detail:",
    googleFailed: "Die Anmeldung mit Google konnte nicht abgeschlossen werden. Starte sie noch einmal; wenn es dabei bleibt, melde dich mit E-Mail oder Wallet an.",
    appRequest: "Die Verbindungsanfrage der App ist nicht gültig. Technisches Detail:",
    googleOff: "Die Anmeldung mit Google ist auf diesem Server nicht eingeschaltet",
    googleExpired: "Die Google-Anmeldung ist abgelaufen oder ungültig; versuch es noch einmal",
    title: "Mit Allotr verbinden",
    wants: "Diese App möchte sich mit deinem Allotr-Konto verbinden. Rücksprungadresse:",
    loopback: "Diese Verbindung führt zurück zu einer App auf diesem Computer (z. B. Claude Code). Wenn du sie nicht gestartet hast, lehne ab.",
    signIn: "1. Anmelden",
    emailPlaceholder: "deine E-Mail-Adresse",
    sendCode: "Code per E-Mail senden",
    codePlaceholder: "6-stelliger Code",
    codeHint: "Gib den Code in diesem Browser ein; er gilt nur dort, wo du ihn angefordert hast.",
    verifyCode: "Code prüfen",
    google: "Mit Google anmelden",
    walletLogin: "Mit Wallet anmelden",
    linkTitle: "2. Wallet verknüpfen",
    linkBody: "Um Ausgaben freizugeben und ein Budget zu erteilen, musst du eine Wallet mit deinem Konto verknüpfen (kein ETH, nur eine Signatur).",
    linkWallet: "Wallet verknüpfen",
    canDo: "kann im Namen dieses Kontos:",
    abilities: "• Aufgaben starten und ein Budget auf Sub-Agenten aufteilen<br>• kostenpflichtige Dienste im Rahmen der Freigaben deiner Wallets bezahlen<br>• große Zahlungen und geänderte Einstellungen brauchen weiterhin deine Wallet-Signatur",
    account: "Konto:",
    linkedWallets: "Verknüpfte Wallets:",
    orchestrator: "Deine Orchestrator-Adresse (Freigaben gehen an diese Adresse):",
    approve: "Mit Wallet signieren und erlauben",
    deny: "Ablehnen",
    whichWallet: "Welche Wallet?",
    browserWallet: "Browser-Wallet",
    noWallet: "Im Browser wurde keine Wallet-Erweiterung gefunden (MetaMask, Rabby, Coinbase Wallet...)",
    noAccount: "kein Wallet-Konto ausgewählt",
    whichAccount: "Welches Konto?",
    otherAccount: "Anderes Konto…",
    pickLinked: "Wähl in deiner Wallet ein Konto, das mit deinem Allotr-Konto verknüpft ist:",
    switchAccount: "Anderes Allotr-Konto verwenden",
    name: "Deutsch",
    legal: "Wenn du fortfährst, stimmst du den {terms} zu. In der {privacy} steht, wie wir deine Daten verwenden.",
    termsName: "Nutzungsbedingungen",
    privacyName: "Datenschutzerklärung",
    legalBase: "https://allotr.xyz/de",
  },
  es: {
    errorTitle: "Error de conexión de Allotr",
    errorHeading: "No se pudo conectar",
    errorBack: "Vuelve a la app que estabas conectando e inténtalo de nuevo.",
    rejected: "Rechazaste la solicitud en tu billetera; no se hizo nada.",
    walletBusy: "Tu billetera ya tiene una solicitud abierta. Abre la billetera, respóndela y vuelve a intentarlo.",
    offline: "No se pudo contactar con el servidor. Revisa tu conexión y vuelve a intentarlo.",
    serverError: "Hubo un problema en el servidor. Vuelve a intentarlo en un minuto.",
    failed: "Algo salió mal. Detalle técnico:",
    googleFailed: "No se pudo completar el inicio de sesión con Google. Empiézalo de nuevo; si continúa, inicia sesión con tu correo o una billetera.",
    appRequest: "La solicitud de conexión de la app no es válida. Detalle técnico:",
    googleOff: "El inicio de sesión con Google no está activado en este servidor",
    googleExpired: "El inicio de sesión con Google caducó o no es válido; inténtalo de nuevo",
    title: "Conectar con Allotr",
    wants: "Esta app quiere conectarse a tu cuenta de Allotr. Dirección de vuelta:",
    loopback: "Esta conexión volverá a una app que se ejecuta en este equipo (p. ej. Claude Code). Si no la iniciaste tú, recházala.",
    signIn: "1. Inicia sesión",
    emailPlaceholder: "tu correo",
    sendCode: "Envíame un código",
    codePlaceholder: "código de 6 dígitos",
    codeHint: "Escribe el código en este navegador; solo sirve en el que lo pediste.",
    verifyCode: "Verificar código",
    google: "Iniciar sesión con Google",
    walletLogin: "Iniciar sesión con una billetera",
    linkTitle: "2. Vincula tu billetera",
    linkBody: "Para aprobar gastos y dar un presupuesto tienes que vincular una billetera a tu cuenta (no se gasta ETH, solo es una firma).",
    linkWallet: "Vincular billetera",
    canDo: "podrá, en nombre de esta cuenta:",
    abilities: "• iniciar tareas y repartir un presupuesto entre subagentes<br>• pagar servicios de pago dentro de los permisos que dieron tus billeteras<br>• los pagos grandes y los cambios de ajustes seguirán necesitando la firma de tu billetera",
    account: "Cuenta:",
    linkedWallets: "Billeteras vinculadas:",
    orchestrator: "Tu dirección de orquestador (los permisos se dan a esta dirección):",
    approve: "Firmar con la billetera y permitir",
    deny: "Rechazar",
    whichWallet: "¿Qué billetera?",
    browserWallet: "Billetera del navegador",
    noWallet: "No se encontró ninguna extensión de billetera en el navegador (MetaMask, Rabby, Coinbase Wallet...)",
    noAccount: "no se eligió ninguna cuenta de la billetera",
    whichAccount: "¿Qué cuenta?",
    otherAccount: "Otra cuenta…",
    pickLinked: "Elige en tu billetera una cuenta vinculada a tu cuenta de Allotr:",
    switchAccount: "Usar otra cuenta de Allotr",
    name: "Español",
    legal: "Al continuar aceptas los {terms}. La {privacy} explica cómo usamos tus datos.",
    termsName: "Términos del servicio",
    privacyName: "Política de privacidad",
    legalBase: "https://allotr.xyz/es",
  },
  ru: {
    errorTitle: "Ошибка подключения Allotr",
    errorHeading: "Не удалось подключиться",
    errorBack: "Вернитесь в приложение, которое подключали, и попробуйте снова.",
    rejected: "Вы отклонили запрос в кошельке; ничего не сделано.",
    walletBusy: "В кошельке уже есть открытый запрос. Откройте кошелёк, ответьте на него и попробуйте снова.",
    offline: "Не удалось связаться с сервером. Проверьте подключение и попробуйте снова.",
    serverError: "На сервере возникла проблема. Попробуйте через минуту.",
    failed: "Что-то пошло не так. Техническая информация:",
    googleFailed: "Не удалось завершить вход через Google. Начните заново; если не поможет, войдите по почте или через кошелёк.",
    appRequest: "Запрос приложения на подключение недействителен. Техническая информация:",
    googleOff: "Вход через Google на этом сервере не включён",
    googleExpired: "Время входа через Google истекло или вход недействителен; попробуйте снова",
    title: "Подключение к Allotr",
    wants: "Это приложение хочет подключиться к вашему аккаунту Allotr. Адрес возврата:",
    loopback: "Подключение вернётся в приложение, запущенное на этом компьютере (например, Claude Code). Если запускали не вы, отклоните.",
    signIn: "1. Войдите",
    emailPlaceholder: "ваша почта",
    sendCode: "Прислать код на почту",
    codePlaceholder: "6-значный код",
    codeHint: "Введите код в этом браузере; он действует только там, где вы его запросили.",
    verifyCode: "Проверить код",
    google: "Войти через Google",
    walletLogin: "Войти кошельком",
    linkTitle: "2. Привяжите кошелёк",
    linkBody: "Чтобы одобрять траты и выдавать бюджет, привяжите к аккаунту кошелёк (ETH не тратится, нужна только подпись).",
    linkWallet: "Привязать кошелёк",
    canDo: "сможет от имени этого аккаунта:",
    abilities: "• запускать задачи и делить бюджет между субагентами<br>• оплачивать платные сервисы в пределах разрешений ваших кошельков<br>• крупные платежи и изменения настроек по-прежнему требуют подписи вашего кошелька",
    account: "Аккаунт:",
    linkedWallets: "Привязанные кошельки:",
    orchestrator: "Адрес вашего оркестратора (разрешения выдаются на этот адрес):",
    approve: "Подписать кошельком и разрешить",
    deny: "Отклонить",
    whichWallet: "Какой кошелёк?",
    browserWallet: "Кошелёк в браузере",
    noWallet: "В браузере не найдено расширение кошелька (MetaMask, Rabby, Coinbase Wallet...)",
    noAccount: "не выбран аккаунт кошелька",
    whichAccount: "Какой аккаунт?",
    otherAccount: "Другой аккаунт…",
    pickLinked: "Выберите в кошельке аккаунт, привязанный к вашему аккаунту Allotr:",
    switchAccount: "Войти в другой аккаунт Allotr",
    name: "Русский",
    legal: "Продолжая, вы принимаете {terms}. Как мы используем ваши данные, описано в {privacy}.",
    termsName: "Условия использования",
    privacyName: "Политике конфиденциальности",
    legalBase: "https://allotr.xyz/ru",
  },
  ja: {
    errorTitle: "Allotr 接続エラー",
    errorHeading: "接続できませんでした",
    errorBack: "接続しようとしていたアプリに戻って、もう一度お試しください。",
    rejected: "ウォレットでリクエストを拒否しました。何も実行されていません。",
    walletBusy: "ウォレットに未回答のリクエストがあります。ウォレットを開いて回答してから、もう一度お試しください。",
    offline: "サーバーに接続できませんでした。接続を確認して、もう一度お試しください。",
    serverError: "サーバーで問題が発生しました。1分後にもう一度お試しください。",
    failed: "問題が発生しました。技術的な詳細：",
    googleFailed: "Googleでのサインインを完了できませんでした。もう一度始めてください。続く場合はメールかウォレットでサインインしてください。",
    appRequest: "アプリの接続リクエストが正しくありません。技術的な詳細：",
    googleOff: "このサーバーでは Google でのサインインが有効になっていません",
    googleExpired: "Google でのサインインの期限が切れたか無効です。もう一度お試しください",
    title: "Allotr に接続",
    wants: "このアプリがあなたの Allotr アカウントへの接続を求めています。戻り先：",
    loopback: "この接続は、このコンピューターで動いているアプリ（例：Claude Code）に戻ります。自分で始めていない場合は拒否してください。",
    signIn: "1. サインイン",
    emailPlaceholder: "メールアドレス",
    sendCode: "コードをメールで受け取る",
    codePlaceholder: "6桁のコード",
    codeHint: "コードはこのブラウザで入力してください。リクエストしたブラウザでのみ使えます。",
    verifyCode: "コードを確認",
    google: "Google でサインイン",
    walletLogin: "ウォレットでサインイン",
    linkTitle: "2. ウォレットを連携",
    linkBody: "支出を承認したり予算を渡したりするには、アカウントにウォレットを連携する必要があります（ETHは使わず、署名だけです）。",
    linkWallet: "ウォレットを連携",
    canDo: "は、このアカウントに代わって次のことができます：",
    abilities: "• タスクを始め、予算をサブエージェントに分ける<br>• ウォレットが出した許可の範囲で有料サービスに支払う<br>• 高額の支払いと設定の変更には、引き続きウォレットの署名が必要です",
    account: "アカウント：",
    linkedWallets: "連携済みのウォレット：",
    orchestrator: "オーケストレーターのアドレス（許可はこのアドレスに出します）：",
    approve: "ウォレットで署名して許可",
    deny: "拒否",
    whichWallet: "どのウォレットですか？",
    browserWallet: "ブラウザのウォレット",
    noWallet: "ブラウザにウォレットの拡張機能が見つかりません（MetaMask、Rabby、Coinbase Wallet など）",
    noAccount: "ウォレットのアカウントが選ばれていません",
    whichAccount: "どのアカウントですか？",
    otherAccount: "別のアカウント…",
    pickLinked: "ウォレットで、Allotr アカウントに連携済みのアカウントを選んでください：",
    switchAccount: "別の Allotr アカウントを使う",
    name: "日本語",
    legal: "続行すると{terms}に同意したことになります。データの使い方は{privacy}で説明しています。",
    termsName: "利用規約",
    privacyName: "プライバシーポリシー",
    legalBase: "https://allotr.xyz/ja",
  },
  ko: {
    errorTitle: "Allotr 연결 오류",
    errorHeading: "연결할 수 없어요",
    errorBack: "연결하려던 앱으로 돌아가 다시 시도해 주세요.",
    rejected: "지갑에서 요청을 거절했어요. 아무것도 실행되지 않았어요.",
    walletBusy: "지갑에 아직 답하지 않은 요청이 있어요. 지갑을 열어 답한 뒤 다시 시도해 주세요.",
    offline: "서버에 연결하지 못했어요. 연결을 확인하고 다시 시도해 주세요.",
    serverError: "서버에 문제가 생겼어요. 1분 뒤에 다시 시도해 주세요.",
    failed: "문제가 생겼어요. 기술 정보:",
    googleFailed: "Google 로그인을 마치지 못했어요. 처음부터 다시 해 주세요. 계속되면 이메일이나 지갑으로 로그인해 주세요.",
    appRequest: "앱의 연결 요청이 올바르지 않아요. 기술 정보:",
    googleOff: "이 서버에서는 Google 로그인이 켜져 있지 않아요",
    googleExpired: "Google 로그인이 만료됐거나 올바르지 않아요. 다시 시도해 주세요",
    title: "Allotr에 연결",
    wants: "이 앱이 내 Allotr 계정에 연결하려고 해요. 돌아갈 주소:",
    loopback: "이 연결은 이 컴퓨터에서 실행 중인 앱(예: Claude Code)으로 돌아가요. 직접 시작하지 않았다면 거부하세요.",
    signIn: "1. 로그인",
    emailPlaceholder: "이메일 주소",
    sendCode: "이메일로 코드 받기",
    codePlaceholder: "6자리 코드",
    codeHint: "코드는 이 브라우저에서 입력하세요. 요청한 브라우저에서만 쓸 수 있어요.",
    verifyCode: "코드 확인",
    google: "Google로 로그인",
    walletLogin: "지갑으로 로그인",
    linkTitle: "2. 지갑 연결",
    linkBody: "지출을 승인하고 예산을 주려면 계정에 지갑을 연결해야 해요(ETH는 쓰지 않고 서명만 해요).",
    linkWallet: "지갑 연결",
    canDo: "은(는) 이 계정을 대신해 다음을 할 수 있어요:",
    abilities: "• 작업을 시작하고 하위 에이전트에게 예산을 나누기<br>• 내 지갑이 준 권한 안에서 유료 서비스에 결제하기<br>• 큰 결제와 설정 변경에는 여전히 내 지갑 서명이 필요해요",
    account: "계정:",
    linkedWallets: "연결된 지갑:",
    orchestrator: "내 오케스트레이터 주소(권한은 이 주소에 줘요):",
    approve: "지갑으로 서명하고 허용",
    deny: "거부",
    whichWallet: "어떤 지갑인가요?",
    browserWallet: "브라우저 지갑",
    noWallet: "브라우저에서 지갑 확장 프로그램을 찾을 수 없어요(MetaMask, Rabby, Coinbase Wallet 등)",
    noAccount: "선택된 지갑 계정이 없어요",
    whichAccount: "어떤 계정인가요?",
    otherAccount: "다른 계정…",
    pickLinked: "지갑에서 Allotr 계정에 연결된 계정을 골라 주세요:",
    switchAccount: "다른 Allotr 계정 사용",
    name: "한국어",
    legal: "계속하면 {terms}에 동의하게 돼요. 데이터를 어떻게 쓰는지는 {privacy}에서 설명해요.",
    termsName: "이용약관",
    privacyName: "개인정보 처리방침",
    legalBase: "https://allotr.xyz/ko",
  },
  zh: {
    errorTitle: "Allotr 连接错误",
    errorHeading: "无法连接",
    errorBack: "回到你正在连接的应用，再试一次。",
    rejected: "你在钱包中拒绝了请求，什么都没有执行。",
    walletBusy: "你的钱包里还有一个未处理的请求。请打开钱包处理后重试。",
    offline: "无法连接到服务器。请检查网络连接后重试。",
    serverError: "服务器出现问题。请一分钟后重试。",
    failed: "出了点问题。技术细节：",
    googleFailed: "Google 登录未能完成。请重新开始；如果仍然出现，请用邮箱或钱包登录。",
    appRequest: "应用的连接请求无效。技术细节：",
    googleOff: "这台服务器没有开启 Google 登录",
    googleExpired: "Google 登录已超时或无效，请重试",
    title: "连接到 Allotr",
    wants: "这个应用想连接你的 Allotr 账户。返回地址：",
    loopback: "这个连接会返回到这台电脑上运行的应用（例如 Claude Code）。如果不是你发起的，请拒绝。",
    signIn: "1. 登录",
    emailPlaceholder: "你的邮箱地址",
    sendCode: "发送验证码到邮箱",
    codePlaceholder: "6 位验证码",
    codeHint: "请在这个浏览器中输入验证码；它只在你请求的浏览器中有效。",
    verifyCode: "验证",
    google: "用 Google 登录",
    walletLogin: "用钱包登录",
    linkTitle: "2. 关联钱包",
    linkBody: "要批准支出和给出预算，需要把一个钱包关联到你的账户（不花 ETH，只需签名）。",
    linkWallet: "关联钱包",
    canDo: "可以代表这个账户：",
    abilities: "• 开始任务并把预算分给子智能体<br>• 在你的钱包给出的授权范围内为付费服务付款<br>• 大额付款和修改设置仍然需要你的钱包签名",
    account: "账户：",
    linkedWallets: "已关联的钱包：",
    orchestrator: "你的编排者地址（授权给这个地址）：",
    approve: "用钱包签名并允许",
    deny: "拒绝",
    whichWallet: "用哪个钱包？",
    browserWallet: "浏览器钱包",
    noWallet: "浏览器中没有找到钱包扩展（MetaMask、Rabby、Coinbase Wallet 等）",
    noAccount: "没有选择钱包账户",
    whichAccount: "用哪个账户？",
    otherAccount: "其他账户…",
    pickLinked: "请在钱包中选择一个已关联到你 Allotr 账户的账户：",
    switchAccount: "使用另一个 Allotr 账户",
    name: "简体中文",
    legal: "继续即表示你同意{terms}。{privacy}说明了我们如何使用你的数据。",
    termsName: "《服务条款》",
    privacyName: "《隐私政策》",
    legalBase: "https://allotr.xyz/zh",
  },
} satisfies Record<string, Record<string, string>>;
// Every language has every English key (a missing one is a compile error here)
const _complete: Record<PageLang, Record<keyof typeof TEXT.en, string>> = TEXT;
void _complete;
export const PAGE_LANGS = Object.keys(TEXT) as PageLang[];
export const pageText = (lang: PageLang) => TEXT[lang];
const ERRORS: Record<PageLang, ApiErrorCatalog> = { en: API_ERRORS, tr: apiErrorsTr, de: apiErrorsDe, es: apiErrorsEs, ru: apiErrorsRu, ja: apiErrorsJa, ko: apiErrorsKo, zh: apiErrorsZh };
/** An error's text in the page language. Coded errors are translated; the messages of the OAuth and Google layers are written for
 * developers, so a person gets a plain sentence (with the technical text named as such where the app's developer needs it). */
export function localizedMessage(e: unknown, lang: PageLang): string {
  const t = TEXT[lang];
  if (e instanceof ApiError) return formatApiError(ERRORS[lang][e.code], e.params);
  if (e instanceof AuthorizeError) return e.expired ? ERRORS[lang].connect_expired : `${t.appRequest} ${e.message}`;
  if (e instanceof GoogleError) return t.googleFailed;
  return ERRORS[lang].unexpected;
}

const STYLE = `
:root{--bg:#f6f6f4;--card:#fff;--fg:#1d1d1b;--mut:#6b6b66;--line:#e2e2dd;--acc:#2f5bd3;--warn:#a5520b;--err:#b3261e}
@media (prefers-color-scheme:dark){:root{--bg:#141413;--card:#1e1e1c;--fg:#ececea;--mut:#9a9a94;--line:#33332f;--acc:#7d9cff;--warn:#e8a25a;--err:#ff8a80}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,Segoe UI,sans-serif}
main{max-width:440px;margin:48px auto;padding:0 16px}.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:24px}
h1{font-size:20px;margin:0 0 4px}p{margin:8px 0}.mut{color:var(--mut);font-size:13px}.warn{color:var(--warn);font-size:13px}.err{color:var(--err);min-height:1.2em;font-size:14px}
button{font:inherit;width:100%;padding:10px 12px;margin-top:10px;border-radius:8px;border:1px solid var(--line);background:var(--card);color:var(--fg);cursor:pointer}
button.pri{background:var(--acc);border-color:var(--acc);color:#fff}button.link{border:0;background:none;color:var(--acc);padding:6px 0;text-decoration:underline}button:disabled{opacity:.5;cursor:default}
input{font:inherit;width:100%;padding:10px 12px;margin-top:10px;border-radius:8px;border:1px solid var(--line);background:var(--bg);color:var(--fg)}
hr{border:0;border-top:1px solid var(--line);margin:18px 0}code{font-size:12px;word-break:break-all}.hidden{display:none}
.legal{margin:12px 0 0;font-size:12.5px;color:var(--mut)}.legal a{color:var(--mut)}
.lang{margin-top:14px;text-align:center;font-size:13px;color:var(--mut)}.lang a{color:var(--mut)}.lang b{font-weight:500;color:var(--fg)}
`;

// Google's "G" (the four brand colors, as their sign-in branding asks); inline because the CSP only allows data: images
const GOOGLE_MARK = `<svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true" style="vertical-align:-4px;margin-right:8px"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>`;

// The Base square, as in the panel (apps/web/src/wagmi.ts BASE_MARK, from @base-org/account)
const BASE_MARK = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" rx=".9" fill="#0000FF"/></svg>')}`;

export function errorPage(message: string, lang: PageLang = "en"): string {
  const t = TEXT[lang];
  return `<!doctype html><html lang="${htmlLang(lang)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${t.errorTitle}</title><style>${STYLE}</style></head><body><main><div class="card"><h1>${t.errorHeading}</h1>
<p class="err">${esc(message)}</p><p class="mut">${t.errorBack}</p></div></main></body></html>`;
}

export function connectPage(s: ConnectPageState, nonce: string, lang: PageLang = "en"): string {
  const t = TEXT[lang];
  // Every language, each named in its own language; the current one isn't a link
  // Right under the buttons that sign in / approve: the notice must sit next to the action it applies to
  const legal = `<p class="legal">${esc(t.legal).replace("{terms}", `<a href="${t.legalBase}/terms/" target="_blank" rel="noopener">${esc(t.termsName)}</a>`).replace("{privacy}", `<a href="${t.legalBase}/privacy/" target="_blank" rel="noopener">${esc(t.privacyName)}</a>`)}</p>`;
  const langLinks = PAGE_LANGS.map((l) => (l === lang ? `<b lang="${htmlLang(l)}">${esc(TEXT[l].name)}</b>` : `<a href="?lang=${l}" lang="${htmlLang(l)}">${esc(TEXT[l].name)}</a>`)).join(" · ");
  return `<!doctype html><html lang="${htmlLang(lang)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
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
  ${s.google ? `<button id="google">${GOOGLE_MARK}${t.google}</button>` : ""}
  <button id="walletLogin">${t.walletLogin}</button>
  ${legal}
</section>
<section id="link" class="${s.loggedIn && !s.wallets.length ? "" : "hidden"}">
  <p><b>${t.linkTitle}</b></p>
  <p class="mut">${t.linkBody}</p>
  <button id="linkWallet" class="pri">${t.linkWallet}</button>
  <button id="switchAccount" class="link">${t.switchAccount}</button>
</section>
<section id="consent" class="${s.loggedIn && s.wallets.length ? "" : "hidden"}">
  <p><b>${esc(s.clientName)}</b> ${t.canDo}</p>
  <p class="mut">${t.abilities}</p>
  ${s.email ? `<p class="mut">${t.account} ${esc(s.email)}</p>` : ""}
  ${s.wallets.length ? `<p class="mut">${t.linkedWallets} ${s.wallets.map((w) => `<code>${esc(w)}</code>`).join(", ")}</p>` : ""}
  ${s.orchestrator ? `<p class="mut">${t.orchestrator} <code>${esc(s.orchestrator)}</code></p>` : ""}
  <button id="approve" class="pri">${t.approve}</button>
  <button id="deny">${t.deny}</button>
  <button id="switchAccount2" class="link">${t.switchAccount}</button>
  ${legal}
</section>
<div id="picker" class="hidden"><p><b>${t.whichWallet}</b></p><div id="pickerList"></div></div>
<div id="accountPicker" class="hidden"><p><b>${t.whichAccount}</b></p><div id="accountList"></div></div>
<p id="err" class="err"></p>
</div>
<p class="lang">${langLinks}</p>
</main>
<script type="application/json" id="state">${jsonBlock({ ...s, baseIcon: BASE_MARK, text: { browserWallet: t.browserWallet, noWallet: t.noWallet, noAccount: t.noAccount, otherAccount: t.otherAccount, pickLinked: t.pickLinked, rejected: t.rejected, walletBusy: t.walletBusy, offline: t.offline, serverError: t.serverError, failed: t.failed }, errors: ERRORS[lang] })}</script>
<script nonce="${nonce}">
(function(){
  var S = JSON.parse(document.getElementById("state").textContent);
  var $ = function(id){ return document.getElementById(id); };
  var err = function(m){ $("err").textContent = m || ""; };
  // A coded server error in the page language (same {name} placeholders as @allotrxyz/shared api-errors)
  function message(j, fallback){
    var t = j && j.code && S.errors[j.code === "bad_request" ? "unexpected" : j.code]; // a malformed request: nothing a person can fix
    if (!t) return fallback;
    var p = j.params || {};
    return t.replace(/\\{(\\w+)\\}/g, function(m, k){ return k in p ? String(p[k]) : m; });
  }
  // An error whose text is already in the page language. Anything else thrown here comes from the browser or the wallet.
  function own(text){ var e = new Error(text); e.own = true; return e; }
  function explain(e){
    if (e && e.own) return e.message;
    var code = e && e.code, m = String((e && e.message) || e);
    if (code === 4001 || code === "ACTION_REJECTED" || /user (rejected|denied|closed)|rejected the request/i.test(m)) return S.text.rejected;
    if (code === -32002 || /already pending/i.test(m)) return S.text.walletBusy;
    if (/failed to fetch|networkerror|load failed/i.test(m)) return S.text.offline;
    return S.text.failed + " " + m;
  }
  async function post(path, body){
    var h = { "content-type": "application/json" };
    if (S.csrf) h["x-csrf-token"] = S.csrf;
    var r = await fetch(path, { method: "POST", headers: h, body: JSON.stringify(body || {}), credentials: "same-origin" });
    var j = await r.json().catch(function(){ return {}; });
    if (!r.ok) throw own(message(j, r.status >= 500 ? S.text.serverError : S.errors.unexpected + " (HTTP " + r.status + ")"));
    return j;
  }
  function busy(btn, on){ if (btn) btn.disabled = on; }
  async function run(btn, fn){ err(); busy(btn, true); try { await fn(); } catch (e) { console.error("[Allotr]", e); err(explain(e)); } finally { busy(btn, false); } }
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
  function forget(){ chosen = null; try { sessionStorage.removeItem("allotr_wallet"); } catch (e) {} }
  // Base Account: loaded only when it can be picked. Browsers open the wallet's window only right after a click, so the
  // module is fetched while the list is on screen, not after the choice.
  var BASE = "app.base.account", base = null;
  function loadBase(){
    if (!base) base = import(S.baseWallet).then(function(m){ return m.baseWallet(S.chainId); });
    base.catch(function(){ base = null; }); // the next click tries again
    return base;
  }
  if (S.baseWallet && remembered() === BASE) loadBase();
  async function provider(){
    if (chosen) return chosen;
    await new Promise(function(r){ setTimeout(r, 150); }); // short wait for the announcements to arrive
    var rd = remembered();
    var hit = rd && wallets.find(function(w){ return w.info.rdns === rd; });
    if (hit) return (chosen = hit.provider);
    if (S.baseWallet && rd === BASE) return (chosen = await loadBase());
    var options = wallets.map(function(w){ return { rdns: w.info.rdns, name: w.info.name, icon: w.info.icon, get: function(){ return w.provider; } }; });
    if (!options.length && window.ethereum) options.push({ name: S.text.browserWallet, get: function(){ return window.ethereum; } }); // old extension without EIP-6963 support
    if (S.baseWallet) { options.push({ rdns: BASE, name: "Base Account", icon: S.baseIcon, get: loadBase }); loadBase(); }
    else if (options.length === 1) { if (options[0].rdns) remember(options[0].rdns); return (chosen = options[0].get()); }
    if (!options.length) throw own(S.text.noWallet);
    var list = $("pickerList");
    list.textContent = "";
    $("picker").classList.remove("hidden");
    return new Promise(function(resolve, reject){
      options.forEach(function(w){
        var b = document.createElement("button");
        if (w.icon && w.icon.indexOf("data:image/") === 0) { var i = document.createElement("img"); i.src = w.icon; i.width = 18; i.height = 18; i.style.verticalAlign = "middle"; i.style.marginRight = "8px"; b.appendChild(i); }
        b.appendChild(document.createTextNode(w.name));
        b.onclick = function(){ $("picker").classList.add("hidden"); Promise.resolve(w.get()).then(function(p){ if (w.rdns) remember(w.rdns); chosen = p; resolve(p); }).catch(reject); };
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
    if (ask) return (await eth.request({ method: "eth_accounts" })) || [];
    try { return (await eth.request({ method: "eth_requestAccounts" })) || []; }
    catch (e) { forget(); throw e; } // refused or closed: the next click offers every wallet again
  }
  // filter: only these accounts are offered (the approval: accounts linked to the Allotr account); "Another account…"
  // opens the wallet's own picker and the list is drawn again from what it connected.
  function choose(eth, accounts, filter){
    var list = $("accountList");
    $("accountPicker").classList.remove("hidden");
    return new Promise(function(resolve, reject){
      var draw = function(xs){
        if (filter) xs = xs.filter(filter);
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
    if (!a.length) throw own(S.text.noAccount);
    if (!linked) return choose(eth, a);
    var ok = function(x){ return linked.some(function(w){ return same(w, x); }); };
    // The account has several linked wallets: let the user pick which one signs instead of taking the first one the
    // wallet happens to list (that may not be the one they mean, and they couldn't change it).
    if (linked.length > 1) return choose(eth, a, ok);
    var hit = a.find(ok);
    if (!hit) hit = (await connected(eth, true)).find(ok);
    if (!hit) throw own(S.text.pickLinked + " " + linked.map(short).join(", "));
    return hit;
  }
  async function siwe(endpoint){
    var addr = await account();
    var m = await fetch("/login/siwe/message?address=" + encodeURIComponent(addr), { credentials: "same-origin" }).then(function(r){ return r.json(); });
    if (m.error) throw own(message(m, S.errors.unexpected));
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
  // Signed in to the wrong Allotr account in this browser: sign out here and show the sign-in step again (same request).
  var switchAccount = function(){ run(this, async function(){ await post("/logout", {}); forget(); reload(); }); };
  if ($("switchAccount")) $("switchAccount").onclick = switchAccount;
  if ($("switchAccount2")) $("switchAccount2").onclick = switchAccount;
  if ($("deny")) $("deny").onclick = function(){ run(this, async function(){ var r = await post("/connect/" + encodeURIComponent(S.request) + "/deny", {}); location.href = r.redirect; }); };
})();
</script></body></html>`;
}
