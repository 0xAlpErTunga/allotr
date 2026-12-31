// The emails we send (sign-in code, welcome, notifications), as branded HTML with a plain-text alternative.
//
// Email HTML is its own dialect: tables for layout, inline styles only, no web fonts, no SVG (Gmail drops it), images from an
// absolute https URL. The logo is a PNG on the website (allotr.xyz/email/logo.png); clients that block images show the alt
// text and the wordmark next to it still reads "Allotr".
//
// Every email says why it was sent and that we never ask for a recovery phrase or private key: a sign-in email is the
// template phishing copies, so ours states plainly what a real one never asks for.
//
// Texts per language: `TEXT` is typed against the English keys, so a new language with a missing string fails to compile.

import type { PageLang } from "./auth-pages.ts";
import { network } from "@allotrxyz/shared";

export interface Email {
  subject: string;
  text: string;
  html: string;
}

const SITE = "https://allotr.xyz";
const LOGO = `${SITE}/email/logo.png`;

const TEXT = {
  en: {
    codeSubject: (code: string) => `${code} is your Allotr sign-in code`,
    codePreheader: "Use this code to sign in to Allotr.",
    codeHeading: "Your sign-in code",
    codeIntro: "Enter this code on the Allotr sign-in page to continue.",
    codeExpiry: (min: number) => `It expires in ${min} minutes and works once.`,
    codeIgnore: "If you didn't try to sign in, you can ignore this email. Nobody can get into your account without the code.",
    welcomeSubject: "Welcome to Allotr",
    welcomePreheader: "Your account is ready.",
    welcomeHeading: "Your account is ready",
    welcomeIntro: "You can now give AI agents a spending limit from your own wallet and follow every payment they make.",
    welcomeSteps: [
      "Link your crypto wallet in the panel.",
      "Give your agent a grant with a daily limit. The money stays in your wallet.",
      "Connect Allotr to Claude, ChatGPT or Gemini with {mcp}.",
    ],
    welcomeButton: "Open the panel",
    welcomeTestnet: (net: string) => `This is Allotr's test version (${net}, test USDC), so nothing you do here costs real money. The real one is at app.allotr.xyz.`,
    verifySubject: (code: string) => `${code} is your Allotr email confirmation code`,
    verifyPreheader: "Use this code to add this address to your Allotr account.",
    verifyHeading: "Confirm your email",
    verifyIntro: "Enter this code in the Allotr panel to add this address to your account.",
    verifyIgnore: "If you didn't ask for this, you can ignore this email. The address isn't added without the code.",
    deleteSubject: (code: string) => `${code} is your code to delete your Allotr account`,
    deletePreheader: "Use this code to permanently delete your Allotr account.",
    deleteHeading: "Delete your account",
    deleteIntro: "Enter this code in the Allotr panel to permanently delete your account. This can't be undone.",
    deleteIgnore: "If you didn't ask for this, don't share the code; the account isn't deleted without it. Consider signing out everywhere from the panel.",
    changedSubject: "Your Allotr account email was changed",
    changedHeading: "Your account email was changed",
    changedIntro: (to: string) => `The email address of your Allotr account was changed to ${to}. Notices and sign-in codes now go there.`,
    changedHelp: "If you didn't make this change, sign in with your wallet and change it back, and write to security@allotr.xyz.",
    newSignInSubject: "New sign-in to your Allotr account",
    newSignInHeading: "New sign-in",
    newSignInIntro: (method: string, when: string) => `Your Allotr account was signed in to from a browser it hadn't been used from before, with ${method}, at ${when}.`,
    newSignInHelp: "If this was you, there's nothing to do. If it wasn't, sign out everywhere from the Account page in the panel and check your linked wallets and connected apps.",
    newSignInMethods: { wallet: "a wallet", google: "Google", email: "an email code" },
    newSignInButton: "Open the Account page",
    walletAddedSubject: "A wallet was added to your Allotr account",
    walletAddedHeading: "A wallet was added",
    walletAddedIntro: (w: string, when: string) => `The wallet ${w} was added to your Allotr account at ${when}. It can sign in, approve payments and connect AI tools.`,
    walletAddedHelp: "If you didn't do this, open the Account page now, remove that wallet and write to security@allotr.xyz.",
    walletRemovedSubject: "A wallet was removed from your Allotr account",
    walletRemovedHeading: "A wallet was removed",
    walletRemovedIntro: (w: string, when: string) => `The wallet ${w} was removed from your Allotr account at ${when}. Your other browsers were signed out and the AI tools connected with that wallet were disconnected.`,
    walletRemovedHelp: "If you did this, there's nothing else to do; an AI tool that stopped working can be connected again. If you didn't, sign in now, check the wallets on the Account page and write to security@allotr.xyz.",
    noticeButton: "Open in the panel",
    footerWhy: "You're receiving this because this address was used on Allotr.",
    footerSafety: "Allotr will never ask for your recovery phrase or private key, by email or anywhere else.",
    footerHelp: "Questions? Reply to this email or write to hello@allotr.xyz.",
  },
  tr: {
    codeSubject: (code: string) => `Allotr giriş kodun: ${code}`,
    codePreheader: "Allotr'a giriş yapmak için bu kodu kullan.",
    codeHeading: "Giriş kodun",
    codeIntro: "Devam etmek için bu kodu Allotr giriş sayfasına gir.",
    codeExpiry: (min: number) => `${min} dakika geçerli ve yalnızca bir kez kullanılabilir.`,
    codeIgnore: "Giriş yapmayı sen denemediysen bu e-postayı yok sayabilirsin. Kod olmadan kimse hesabına giremez.",
    welcomeSubject: "Allotr'a hoş geldin",
    welcomePreheader: "Hesabın hazır.",
    welcomeHeading: "Hesabın hazır",
    welcomeIntro: "Artık AI agent'larına kendi cüzdanından bir harcama limiti verebilir ve yaptıkları her ödemeyi takip edebilirsin.",
    welcomeSteps: [
      "Panelde kripto cüzdanını bağla.",
      "Agent'ına günlük limitli bir izin ver. Para senin cüzdanında kalır.",
      "Allotr'u {mcp} adresiyle Claude, ChatGPT ya da Gemini'ye bağla.",
    ],
    welcomeButton: "Paneli aç",
    welcomeTestnet: (net: string) => `Burası Allotr'ın test sürümü (${net}, test USDC); burada yaptığın hiçbir şey gerçek paraya mal olmaz. Asıl sürüm app.allotr.xyz adresinde.`,
    verifySubject: (code: string) => `Allotr e-posta onay kodun: ${code}`,
    verifyPreheader: "Bu adresi Allotr hesabına eklemek için bu kodu kullan.",
    verifyHeading: "E-postanı onayla",
    verifyIntro: "Bu adresi hesabına eklemek için kodu Allotr panelinde gir.",
    verifyIgnore: "Bunu sen istemediysen bu e-postayı yok sayabilirsin. Kod olmadan adres eklenmez.",
    deleteSubject: (code: string) => `Allotr hesabını silme kodun: ${code}`,
    deletePreheader: "Allotr hesabını kalıcı olarak silmek için bu kodu kullan.",
    deleteHeading: "Hesabını sil",
    deleteIntro: "Hesabını kalıcı olarak silmek için kodu Allotr panelinde gir. Bu işlem geri alınamaz.",
    deleteIgnore: "Bunu sen istemediysen kodu kimseyle paylaşma; kod olmadan hesap silinmez. Panelden tüm oturumları kapatmayı düşünebilirsin.",
    changedSubject: "Allotr hesabının e-posta adresi değişti",
    changedHeading: "Hesabının e-posta adresi değişti",
    changedIntro: (to: string) => `Allotr hesabının e-posta adresi ${to} olarak değiştirildi. Bildirimler ve giriş kodları artık oraya gidecek.`,
    changedHelp: "Bu değişikliği sen yapmadıysan cüzdanınla giriş yapıp adresi geri değiştir ve security@allotr.xyz adresine yaz.",
    newSignInSubject: "Allotr hesabına yeni bir giriş yapıldı",
    newSignInHeading: "Yeni giriş",
    newSignInIntro: (method: string, when: string) => `Allotr hesabına daha önce kullanılmamış bir tarayıcıdan ${method} ile giriş yapıldı (${when}).`,
    newSignInHelp: "Bu sensen bir şey yapmana gerek yok. Değilse paneldeki Hesap sayfasından her yerde oturumu kapat, bağlı cüzdanlarını ve bağlı uygulamalarını kontrol et.",
    newSignInMethods: { wallet: "cüzdan", google: "Google", email: "e-posta kodu" },
    newSignInButton: "Hesap sayfasını aç",
    walletAddedSubject: "Allotr hesabına bir cüzdan eklendi",
    walletAddedHeading: "Bir cüzdan eklendi",
    walletAddedIntro: (w: string, when: string) => `${w} cüzdanı Allotr hesabına eklendi (${when}). Bu cüzdanla giriş yapılabilir, ödeme onaylanabilir ve AI aracı bağlanabilir.`,
    walletAddedHelp: "Bunu sen yapmadıysan hemen Hesap sayfasını aç, o cüzdanı çıkar ve security@allotr.xyz adresine yaz.",
    walletRemovedSubject: "Allotr hesabından bir cüzdan çıkarıldı",
    walletRemovedHeading: "Bir cüzdan çıkarıldı",
    walletRemovedIntro: (w: string, when: string) => `${w} cüzdanı Allotr hesabından çıkarıldı (${when}). Diğer tarayıcılardaki oturumların kapatıldı, bu cüzdanla bağlanan AI araçlarının bağlantısı kesildi.`,
    walletRemovedHelp: "Bunu sen yaptıysan başka bir şey yapmana gerek yok; çalışmayan bir araç olursa yeniden bağlayabilirsin. Sen yapmadıysan hemen giriş yap, Hesap sayfasında cüzdanlarını kontrol et ve security@allotr.xyz adresine yaz.",
    noticeButton: "Panelde aç",
    footerWhy: "Bu e-postayı, bu adres Allotr'da kullanıldığı için alıyorsun.",
    footerSafety: "Allotr kurtarma ifadeni ya da özel anahtarını asla istemez; ne e-postayla ne başka bir yolla.",
    footerHelp: "Sorun mu var? Bu e-postayı yanıtla ya da hello@allotr.xyz adresine yaz.",
  },
  de: {
    codeSubject: (code: string) => `${code} ist dein Allotr-Anmeldecode`,
    codePreheader: "Mit diesem Code meldest du dich bei Allotr an.",
    codeHeading: "Dein Anmeldecode",
    codeIntro: "Gib diesen Code auf der Allotr-Anmeldeseite ein, um fortzufahren.",
    codeExpiry: (min: number) => `Er gilt ${min} Minuten und nur einmal.`,
    codeIgnore: "Wenn du dich nicht anmelden wolltest, kannst du diese E-Mail ignorieren. Ohne den Code kommt niemand in dein Konto.",
    welcomeSubject: "Willkommen bei Allotr",
    welcomePreheader: "Dein Konto ist bereit.",
    welcomeHeading: "Dein Konto ist bereit",
    welcomeIntro: "Du kannst KI-Agenten jetzt ein Ausgabenlimit aus deiner eigenen Wallet geben und jede ihrer Zahlungen verfolgen.",
    welcomeSteps: [
      "Verknüpf im Panel deine Krypto-Wallet.",
      "Gib deinem Agenten eine Freigabe mit Tageslimit. Das Geld bleibt in deiner Wallet.",
      "Verbinde Allotr über {mcp} mit Claude, ChatGPT oder Gemini.",
    ],
    welcomeButton: "Panel öffnen",
    welcomeTestnet: (net: string) => `Das ist die Testversion von Allotr (${net}, Test-USDC); nichts, was du hier tust, kostet echtes Geld. Die echte Version findest du unter app.allotr.xyz.`,
    verifySubject: (code: string) => `${code} ist dein Allotr-Bestätigungscode für die E-Mail`,
    verifyPreheader: "Mit diesem Code fügst du diese Adresse deinem Allotr-Konto hinzu.",
    verifyHeading: "E-Mail bestätigen",
    verifyIntro: "Gib den Code im Allotr-Panel ein, um diese Adresse deinem Konto hinzuzufügen.",
    verifyIgnore: "Wenn du das nicht angefordert hast, kannst du diese E-Mail ignorieren. Ohne den Code wird keine Adresse hinzugefügt.",
    deleteSubject: (code: string) => `${code} ist dein Code zum Löschen deines Allotr-Kontos`,
    deletePreheader: "Mit diesem Code löschst du dein Allotr-Konto endgültig.",
    deleteHeading: "Konto löschen",
    deleteIntro: "Gib den Code im Allotr-Panel ein, um dein Konto endgültig zu löschen. Das lässt sich nicht rückgängig machen.",
    deleteIgnore: "Wenn du das nicht angefordert hast, gib den Code an niemanden weiter; ohne ihn wird das Konto nicht gelöscht. Überleg dir, im Panel alle Sitzungen abzumelden.",
    changedSubject: "Die E-Mail-Adresse deines Allotr-Kontos wurde geändert",
    changedHeading: "Die E-Mail-Adresse deines Kontos wurde geändert",
    changedIntro: (to: string) => `Die E-Mail-Adresse deines Allotr-Kontos wurde auf ${to} geändert. Benachrichtigungen und Anmeldecodes gehen ab jetzt dorthin.`,
    changedHelp: "Wenn du das nicht warst, melde dich mit deiner Wallet an, ändere die Adresse zurück und schreib an security@allotr.xyz.",
    newSignInSubject: "Neue Anmeldung bei deinem Allotr-Konto",
    newSignInHeading: "Neue Anmeldung",
    newSignInIntro: (method: string, when: string) => `Jemand hat sich mit ${method} aus einem bisher nicht genutzten Browser bei deinem Allotr-Konto angemeldet (${when}).`,
    newSignInHelp: "Wenn du das warst, musst du nichts tun. Wenn nicht, meld dich auf der Kontoseite im Panel überall ab und prüf deine verknüpften Wallets und verbundenen Apps.",
    newSignInMethods: { wallet: "einer Wallet", google: "Google", email: "einem E-Mail-Code" },
    newSignInButton: "Kontoseite öffnen",
    walletAddedSubject: "Deinem Allotr-Konto wurde eine Wallet hinzugefügt",
    walletAddedHeading: "Eine Wallet wurde hinzugefügt",
    walletAddedIntro: (w: string, when: string) => `Die Wallet ${w} wurde deinem Allotr-Konto hinzugefügt (${when}). Mit ihr kann man sich anmelden, Zahlungen genehmigen und KI-Tools verbinden.`,
    walletAddedHelp: "Wenn du das nicht warst, öffne jetzt die Kontoseite, entferne diese Wallet und schreib an security@allotr.xyz.",
    walletRemovedSubject: "Aus deinem Allotr-Konto wurde eine Wallet entfernt",
    walletRemovedHeading: "Eine Wallet wurde entfernt",
    walletRemovedIntro: (w: string, when: string) => `Die Wallet ${w} wurde aus deinem Allotr-Konto entfernt (${when}). Deine anderen Browser wurden abgemeldet und die mit dieser Wallet verbundenen KI-Tools getrennt.`,
    walletRemovedHelp: "Wenn du das warst, musst du nichts weiter tun; ein KI-Tool, das nicht mehr funktioniert, kannst du neu verbinden. Wenn nicht, melde dich jetzt an, prüf deine Wallets auf der Kontoseite und schreib an security@allotr.xyz.",
    noticeButton: "Im Panel öffnen",
    footerWhy: "Du bekommst diese E-Mail, weil diese Adresse bei Allotr verwendet wurde.",
    footerSafety: "Allotr fragt nie nach deiner Wiederherstellungsphrase oder deinem privaten Schlüssel, weder per E-Mail noch auf anderem Weg.",
    footerHelp: "Ein Problem? Antworte auf diese E-Mail oder schreib an hello@allotr.xyz.",
  },
  es: {
    codeSubject: (code: string) => `${code} es tu código de inicio de sesión de Allotr`,
    codePreheader: "Usa este código para iniciar sesión en Allotr.",
    codeHeading: "Tu código de inicio de sesión",
    codeIntro: "Escribe este código en la página de inicio de sesión de Allotr para continuar.",
    codeExpiry: (min: number) => `Caduca en ${min} minutos y solo sirve una vez.`,
    codeIgnore: "Si no intentaste iniciar sesión, puedes ignorar este correo. Nadie puede entrar en tu cuenta sin el código.",
    welcomeSubject: "Te damos la bienvenida a Allotr",
    welcomePreheader: "Tu cuenta está lista.",
    welcomeHeading: "Tu cuenta está lista",
    welcomeIntro: "Ya puedes dar a tus agentes de IA un límite de gasto desde tu propia billetera y seguir cada pago que hagan.",
    welcomeSteps: [
      "Vincula tu billetera de cripto en el panel.",
      "Da a tu agente un permiso con un límite diario. El dinero se queda en tu billetera.",
      "Conecta Allotr a Claude, ChatGPT o Gemini con {mcp}.",
    ],
    welcomeButton: "Abrir el panel",
    welcomeTestnet: (net: string) => `Esta es la versión de prueba de Allotr (${net}, USDC de prueba); nada de lo que hagas aquí cuesta dinero real. La versión real está en app.allotr.xyz.`,
    verifySubject: (code: string) => `${code} es tu código de confirmación de correo de Allotr`,
    verifyPreheader: "Usa este código para añadir esta dirección a tu cuenta de Allotr.",
    verifyHeading: "Confirma tu correo",
    verifyIntro: "Escribe el código en el panel de Allotr para añadir esta dirección a tu cuenta.",
    verifyIgnore: "Si no lo pediste tú, puedes ignorar este correo. Sin el código no se añade ninguna dirección.",
    deleteSubject: (code: string) => `${code} es tu código para eliminar tu cuenta de Allotr`,
    deletePreheader: "Usa este código para eliminar tu cuenta de Allotr para siempre.",
    deleteHeading: "Eliminar tu cuenta",
    deleteIntro: "Escribe el código en el panel de Allotr para eliminar tu cuenta para siempre. No se puede deshacer.",
    deleteIgnore: "Si no lo pediste tú, no compartas el código con nadie; sin él la cuenta no se elimina. Quizá quieras cerrar todas las sesiones desde el panel.",
    changedSubject: "Ha cambiado el correo de tu cuenta de Allotr",
    changedHeading: "Ha cambiado el correo de tu cuenta",
    changedIntro: (to: string) => `El correo de tu cuenta de Allotr se cambió a ${to}. Los avisos y los códigos de inicio de sesión irán ahora allí.`,
    changedHelp: "Si no fuiste tú, inicia sesión con tu billetera, vuelve a cambiar la dirección y escribe a security@allotr.xyz.",
    newSignInSubject: "Nuevo inicio de sesión en tu cuenta de Allotr",
    newSignInHeading: "Nuevo inicio de sesión",
    newSignInIntro: (method: string, when: string) => `Alguien inició sesión en tu cuenta de Allotr con ${method} desde un navegador que no se había usado antes (${when}).`,
    newSignInHelp: "Si fuiste tú, no tienes que hacer nada. Si no, cierra la sesión en todas partes desde la página Cuenta del panel y revisa tus billeteras vinculadas y tus apps conectadas.",
    newSignInMethods: { wallet: "una billetera", google: "Google", email: "un código por correo" },
    newSignInButton: "Abrir la página Cuenta",
    walletAddedSubject: "Se añadió una billetera a tu cuenta de Allotr",
    walletAddedHeading: "Se añadió una billetera",
    walletAddedIntro: (w: string, when: string) => `La billetera ${w} se añadió a tu cuenta de Allotr (${when}). Con ella se puede iniciar sesión, aprobar pagos y conectar herramientas de IA.`,
    walletAddedHelp: "Si no fuiste tú, abre ahora la página Cuenta, quita esa billetera y escribe a security@allotr.xyz.",
    walletRemovedSubject: "Se quitó una billetera de tu cuenta de Allotr",
    walletRemovedHeading: "Se quitó una billetera",
    walletRemovedIntro: (w: string, when: string) => `La billetera ${w} se quitó de tu cuenta de Allotr (${when}). Se cerró la sesión en tus otros navegadores y se desconectaron las herramientas de IA conectadas con esa billetera.`,
    walletRemovedHelp: "Si fuiste tú, no tienes que hacer nada más; si una herramienta de IA deja de funcionar, puedes volver a conectarla. Si no, inicia sesión ahora, revisa tus billeteras en la página Cuenta y escribe a security@allotr.xyz.",
    noticeButton: "Abrir en el panel",
    footerWhy: "Recibes este correo porque esta dirección se usó en Allotr.",
    footerSafety: "Allotr nunca te pedirá tu frase de recuperación ni tu clave privada, ni por correo ni de ninguna otra forma.",
    footerHelp: "¿Algún problema? Responde a este correo o escribe a hello@allotr.xyz.",
  },
  ru: {
    codeSubject: (code: string) => `${code} — ваш код входа в Allotr`,
    codePreheader: "Используйте этот код, чтобы войти в Allotr.",
    codeHeading: "Ваш код входа",
    codeIntro: "Введите этот код на странице входа Allotr, чтобы продолжить.",
    codeExpiry: (min: number) => `Код действует ${min} минут и только один раз.`,
    codeIgnore: "Если вы не пытались войти, просто не обращайте внимания на это письмо. Без кода никто не сможет войти в ваш аккаунт.",
    welcomeSubject: "Добро пожаловать в Allotr",
    welcomePreheader: "Ваш аккаунт готов.",
    welcomeHeading: "Ваш аккаунт готов",
    welcomeIntro: "Теперь вы можете дать ИИ-агентам лимит трат из своего кошелька и следить за каждым их платежом.",
    welcomeSteps: [
      "Привяжите криптокошелёк в панели.",
      "Дайте агенту разрешение с дневным лимитом. Деньги остаются в вашем кошельке.",
      "Подключите Allotr к Claude, ChatGPT или Gemini по адресу {mcp}.",
    ],
    welcomeButton: "Открыть панель",
    welcomeTestnet: (net: string) => `Это тестовая версия Allotr (${net}, тестовые USDC); ничто здесь не стоит реальных денег. Настоящая версия — на app.allotr.xyz.`,
    verifySubject: (code: string) => `${code} — ваш код подтверждения почты в Allotr`,
    verifyPreheader: "Используйте этот код, чтобы добавить этот адрес в аккаунт Allotr.",
    verifyHeading: "Подтвердите почту",
    verifyIntro: "Введите код в панели Allotr, чтобы добавить этот адрес в свой аккаунт.",
    verifyIgnore: "Если вы этого не запрашивали, просто не обращайте внимания на письмо. Без кода адрес не добавится.",
    deleteSubject: (code: string) => `${code} — ваш код удаления аккаунта Allotr`,
    deletePreheader: "Используйте этот код, чтобы навсегда удалить аккаунт Allotr.",
    deleteHeading: "Удаление аккаунта",
    deleteIntro: "Введите код в панели Allotr, чтобы навсегда удалить аккаунт. Это нельзя отменить.",
    deleteIgnore: "Если вы этого не запрашивали, никому не сообщайте код; без него аккаунт не удалится. Возможно, стоит завершить все сессии в панели.",
    changedSubject: "Почта вашего аккаунта Allotr изменена",
    changedHeading: "Почта вашего аккаунта изменена",
    changedIntro: (to: string) => `Почта вашего аккаунта Allotr изменена на ${to}. Уведомления и коды входа теперь будут приходить туда.`,
    changedHelp: "Если это были не вы, войдите кошельком, верните прежний адрес и напишите на security@allotr.xyz.",
    newSignInSubject: "Новый вход в ваш аккаунт Allotr",
    newSignInHeading: "Новый вход",
    newSignInIntro: (method: string, when: string) => `В ваш аккаунт Allotr вошли через ${method} из браузера, который раньше не использовался (${when}).`,
    newSignInHelp: "Если это были вы, ничего делать не нужно. Если нет, на странице «Аккаунт» в панели выйдите отовсюду и проверьте привязанные кошельки и подключённые приложения.",
    newSignInMethods: { wallet: "кошелёк", google: "Google", email: "код из письма" },
    newSignInButton: "Открыть страницу аккаунта",
    walletAddedSubject: "К вашему аккаунту Allotr добавлен кошелёк",
    walletAddedHeading: "Добавлен кошелёк",
    walletAddedIntro: (w: string, when: string) => `Кошелёк ${w} добавлен к вашему аккаунту Allotr (${when}). С ним можно входить, одобрять платежи и подключать ИИ-инструменты.`,
    walletAddedHelp: "Если это были не вы, сейчас же откройте страницу аккаунта, удалите этот кошелёк и напишите на security@allotr.xyz.",
    walletRemovedSubject: "Из вашего аккаунта Allotr удалён кошелёк",
    walletRemovedHeading: "Кошелёк удалён",
    walletRemovedIntro: (w: string, when: string) => `Кошелёк ${w} удалён из вашего аккаунта Allotr (${when}). Сессии в других браузерах завершены, а ИИ-инструменты, подключённые этим кошельком, отключены.`,
    walletRemovedHelp: "Если это были вы, больше ничего делать не нужно; инструмент, который перестал работать, можно подключить снова. Если нет, войдите сейчас, проверьте кошельки на странице аккаунта и напишите на security@allotr.xyz.",
    noticeButton: "Открыть в панели",
    footerWhy: "Вы получили это письмо, потому что этот адрес использовался в Allotr.",
    footerSafety: "Allotr никогда не просит вашу фразу восстановления или приватный ключ — ни по почте, ни иначе.",
    footerHelp: "Возникла проблема? Ответьте на это письмо или напишите на hello@allotr.xyz.",
  },
  ja: {
    codeSubject: (code: string) => `Allotr のサインインコード：${code}`,
    codePreheader: "このコードで Allotr にサインインします。",
    codeHeading: "サインインコード",
    codeIntro: "続けるには、Allotr のサインインページでこのコードを入力してください。",
    codeExpiry: (min: number) => `有効期間は${min}分で、1回だけ使えます。`,
    codeIgnore: "サインインしようとしていない場合は、このメールを無視してください。コードがなければ誰もアカウントに入れません。",
    welcomeSubject: "Allotr へようこそ",
    welcomePreheader: "アカウントの準備ができました。",
    welcomeHeading: "アカウントの準備ができました",
    welcomeIntro: "自分のウォレットから AI エージェントに支出の上限を渡し、エージェントの支払いをすべて確認できるようになりました。",
    welcomeSteps: [
      "パネルで暗号資産ウォレットを連携します。",
      "1日の上限つきの許可をエージェントに出します。お金はあなたのウォレットに残ります。",
      "{mcp} で Allotr を Claude、ChatGPT、Gemini に接続します。",
    ],
    welcomeButton: "パネルを開く",
    welcomeTestnet: (net: string) => `ここは Allotr のテスト版です（${net}、テスト用 USDC）。ここでの操作で本物のお金はかかりません。本番版は app.allotr.xyz です。`,
    verifySubject: (code: string) => `Allotr のメール確認コード：${code}`,
    verifyPreheader: "このコードで、このアドレスを Allotr アカウントに追加します。",
    verifyHeading: "メールアドレスの確認",
    verifyIntro: "このアドレスをアカウントに追加するには、Allotr のパネルでコードを入力してください。",
    verifyIgnore: "心当たりがない場合は、このメールを無視してください。コードがなければアドレスは追加されません。",
    deleteSubject: (code: string) => `Allotr アカウント削除のコード：${code}`,
    deletePreheader: "このコードで Allotr アカウントを完全に削除します。",
    deleteHeading: "アカウントの削除",
    deleteIntro: "アカウントを完全に削除するには、Allotr のパネルでコードを入力してください。元に戻せません。",
    deleteIgnore: "心当たりがない場合は、コードを誰にも教えないでください。コードがなければアカウントは削除されません。パネルですべてのセッションからサインアウトすることも検討してください。",
    changedSubject: "Allotr アカウントのメールアドレスが変更されました",
    changedHeading: "アカウントのメールアドレスが変更されました",
    changedIntro: (to: string) => `Allotr アカウントのメールアドレスが ${to} に変更されました。今後、お知らせとサインインコードはそちらに届きます。`,
    changedHelp: "心当たりがない場合は、ウォレットでサインインしてアドレスを元に戻し、security@allotr.xyz までご連絡ください。",
    newSignInSubject: "Allotr アカウントに新しいサインインがありました",
    newSignInHeading: "新しいサインイン",
    newSignInIntro: (method: string, when: string) => `これまで使われていないブラウザから、${method}で Allotr アカウントにサインインがありました（${when}）。`,
    newSignInHelp: "ご本人であれば何もする必要はありません。そうでなければ、パネルのアカウントページですべての場所からサインアウトし、連携済みのウォレットと接続済みのアプリを確認してください。",
    newSignInMethods: { wallet: "ウォレット", google: "Google", email: "メールのコード" },
    newSignInButton: "アカウントページを開く",
    walletAddedSubject: "Allotr アカウントにウォレットが追加されました",
    walletAddedHeading: "ウォレットが追加されました",
    walletAddedIntro: (w: string, when: string) => `ウォレット ${w} が Allotr アカウントに追加されました（${when}）。このウォレットでサインイン、支払いの承認、AI ツールの接続ができます。`,
    walletAddedHelp: "心当たりがない場合は、すぐにアカウントページを開いてそのウォレットを外し、security@allotr.xyz までご連絡ください。",
    walletRemovedSubject: "Allotr アカウントからウォレットが外されました",
    walletRemovedHeading: "ウォレットが外されました",
    walletRemovedIntro: (w: string, when: string) => `ウォレット ${w} が Allotr アカウントから外されました（${when}）。ほかのブラウザはサインアウトされ、そのウォレットで接続した AI ツールは切断されました。`,
    walletRemovedHelp: "ご本人の操作であれば、ほかに必要なことはありません。使えなくなった AI ツールは接続し直せます。心当たりがない場合は、すぐにサインインしてアカウントページのウォレットを確認し、security@allotr.xyz までご連絡ください。",
    noticeButton: "パネルで開く",
    footerWhy: "このアドレスが Allotr で使われたため、このメールをお送りしています。",
    footerSafety: "Allotr がリカバリーフレーズや秘密鍵を尋ねることはありません。メールでも、ほかの方法でも同じです。",
    footerHelp: "お困りですか？このメールに返信するか、hello@allotr.xyz までご連絡ください。",
  },
  ko: {
    codeSubject: (code: string) => `Allotr 로그인 코드: ${code}`,
    codePreheader: "이 코드로 Allotr에 로그인하세요.",
    codeHeading: "로그인 코드",
    codeIntro: "계속하려면 Allotr 로그인 페이지에 이 코드를 입력하세요.",
    codeExpiry: (min: number) => `${min}분 동안 유효하고 한 번만 쓸 수 있어요.`,
    codeIgnore: "로그인을 시도하지 않았다면 이 이메일은 무시해도 돼요. 코드 없이는 아무도 계정에 들어갈 수 없어요.",
    welcomeSubject: "Allotr에 오신 걸 환영해요",
    welcomePreheader: "계정이 준비됐어요.",
    welcomeHeading: "계정이 준비됐어요",
    welcomeIntro: "이제 내 지갑에서 AI 에이전트에게 지출 한도를 주고, 에이전트가 하는 모든 결제를 확인할 수 있어요.",
    welcomeSteps: [
      "패널에서 암호화폐 지갑을 연결하세요.",
      "에이전트에게 일일 한도가 있는 권한을 주세요. 돈은 내 지갑에 그대로 있어요.",
      "{mcp} 주소로 Allotr를 Claude, ChatGPT 또는 Gemini에 연결하세요.",
    ],
    welcomeButton: "패널 열기",
    welcomeTestnet: (net: string) => `여기는 Allotr 테스트 버전이에요(${net}, 테스트 USDC). 여기서 하는 일에는 실제 돈이 들지 않아요. 실제 버전은 app.allotr.xyz에 있어요.`,
    verifySubject: (code: string) => `Allotr 이메일 확인 코드: ${code}`,
    verifyPreheader: "이 코드로 이 주소를 Allotr 계정에 추가하세요.",
    verifyHeading: "이메일 확인",
    verifyIntro: "이 주소를 계정에 추가하려면 Allotr 패널에 코드를 입력하세요.",
    verifyIgnore: "직접 요청하지 않았다면 이 이메일은 무시해도 돼요. 코드 없이는 주소가 추가되지 않아요.",
    deleteSubject: (code: string) => `Allotr 계정 삭제 코드: ${code}`,
    deletePreheader: "이 코드로 Allotr 계정을 영구히 삭제하세요.",
    deleteHeading: "계정 삭제",
    deleteIntro: "계정을 영구히 삭제하려면 Allotr 패널에 코드를 입력하세요. 되돌릴 수 없어요.",
    deleteIgnore: "직접 요청하지 않았다면 코드를 누구에게도 알려 주지 마세요. 코드 없이는 계정이 삭제되지 않아요. 패널에서 모든 세션에서 로그아웃하는 것도 생각해 보세요.",
    changedSubject: "Allotr 계정의 이메일 주소가 바뀌었어요",
    changedHeading: "계정의 이메일 주소가 바뀌었어요",
    changedIntro: (to: string) => `Allotr 계정의 이메일 주소가 ${to}(으)로 바뀌었어요. 이제 알림과 로그인 코드는 그 주소로 가요.`,
    changedHelp: "직접 바꾸지 않았다면 지갑으로 로그인해 주소를 되돌리고 security@allotr.xyz로 알려 주세요.",
    newSignInSubject: "Allotr 계정에 새 로그인이 있었어요",
    newSignInHeading: "새 로그인",
    newSignInIntro: (method: string, when: string) => `전에 쓰지 않던 브라우저에서 ${method}(으)로 Allotr 계정에 로그인했어요(${when}).`,
    newSignInHelp: "본인이라면 아무것도 하지 않아도 돼요. 본인이 아니라면 패널의 계정 페이지에서 모든 곳에서 로그아웃하고, 연결된 지갑과 연결된 앱을 확인하세요.",
    newSignInMethods: { wallet: "지갑", google: "Google", email: "이메일 코드" },
    newSignInButton: "계정 페이지 열기",
    walletAddedSubject: "Allotr 계정에 지갑이 추가됐어요",
    walletAddedHeading: "지갑이 추가됐어요",
    walletAddedIntro: (w: string, when: string) => `지갑 ${w}이(가) Allotr 계정에 추가됐어요(${when}). 이 지갑으로 로그인하고, 결제를 승인하고, AI 도구를 연결할 수 있어요.`,
    walletAddedHelp: "직접 하지 않았다면 지금 계정 페이지를 열어 그 지갑을 삭제하고 security@allotr.xyz로 알려 주세요.",
    walletRemovedSubject: "Allotr 계정에서 지갑이 삭제됐어요",
    walletRemovedHeading: "지갑이 삭제됐어요",
    walletRemovedIntro: (w: string, when: string) => `지갑 ${w}이(가) Allotr 계정에서 삭제됐어요(${when}). 다른 브라우저는 로그아웃됐고, 그 지갑으로 연결한 AI 도구는 연결이 끊겼어요.`,
    walletRemovedHelp: "직접 했다면 더 할 일은 없어요. 작동하지 않는 AI 도구는 다시 연결하면 돼요. 직접 하지 않았다면 지금 로그인해 계정 페이지에서 지갑을 확인하고 security@allotr.xyz로 알려 주세요.",
    noticeButton: "패널에서 열기",
    footerWhy: "이 주소가 Allotr에서 쓰였기 때문에 이 이메일을 받았어요.",
    footerSafety: "Allotr는 복구 문구나 개인 키를 절대 묻지 않아요. 이메일로도, 다른 방법으로도요.",
    footerHelp: "문제가 있나요? 이 이메일에 답장하거나 hello@allotr.xyz로 연락하세요.",
  },
  zh: {
    codeSubject: (code: string) => `你的 Allotr 登录验证码：${code}`,
    codePreheader: "用这个验证码登录 Allotr。",
    codeHeading: "你的登录验证码",
    codeIntro: "在 Allotr 登录页面输入这个验证码以继续。",
    codeExpiry: (min: number) => `验证码 ${min} 分钟内有效，只能用一次。`,
    codeIgnore: "如果你没有尝试登录，可以忽略这封邮件。没有验证码，任何人都进不了你的账户。",
    welcomeSubject: "欢迎使用 Allotr",
    welcomePreheader: "你的账户已经准备好了。",
    welcomeHeading: "你的账户已经准备好了",
    welcomeIntro: "现在你可以从自己的钱包给 AI 智能体设一个支出上限，并查看它们的每一笔付款。",
    welcomeSteps: [
      "在面板中关联你的加密钱包。",
      "给你的智能体一个带每日上限的授权。钱留在你的钱包里。",
      "用 {mcp} 把 Allotr 连接到 Claude、ChatGPT 或 Gemini。",
    ],
    welcomeButton: "打开面板",
    welcomeTestnet: (net: string) => `这里是 Allotr 的测试版（${net}，测试 USDC）；在这里做的任何事都不花真钱。正式版在 app.allotr.xyz。`,
    verifySubject: (code: string) => `你的 Allotr 邮箱确认码：${code}`,
    verifyPreheader: "用这个验证码把这个地址添加到你的 Allotr 账户。",
    verifyHeading: "确认你的邮箱",
    verifyIntro: "在 Allotr 面板中输入验证码，把这个地址添加到你的账户。",
    verifyIgnore: "如果不是你发起的，可以忽略这封邮件。没有验证码，地址不会被添加。",
    deleteSubject: (code: string) => `你的 Allotr 账户删除验证码：${code}`,
    deletePreheader: "用这个验证码永久删除你的 Allotr 账户。",
    deleteHeading: "删除账户",
    deleteIntro: "在 Allotr 面板中输入验证码，永久删除你的账户。此操作无法撤销。",
    deleteIgnore: "如果不是你发起的，请不要把验证码告诉任何人；没有它，账户不会被删除。可以考虑在面板中退出所有会话。",
    changedSubject: "你的 Allotr 账户邮箱已更改",
    changedHeading: "你的账户邮箱已更改",
    changedIntro: (to: string) => `你的 Allotr 账户邮箱已改为 ${to}。今后通知和登录验证码会发到那里。`,
    changedHelp: "如果不是你改的，请用钱包登录，把地址改回来，并写信到 security@allotr.xyz。",
    newSignInSubject: "你的 Allotr 账户有新的登录",
    newSignInHeading: "新的登录",
    newSignInIntro: (method: string, when: string) => `有人用${method}从一个以前没用过的浏览器登录了你的 Allotr 账户（${when}）。`,
    newSignInHelp: "如果是你本人，无需任何操作。如果不是，请在面板的账户页面退出所有会话，并检查已关联的钱包和已连接的应用。",
    newSignInMethods: { wallet: "钱包", google: "Google", email: "邮箱验证码" },
    newSignInButton: "打开账户页面",
    walletAddedSubject: "你的 Allotr 账户添加了一个钱包",
    walletAddedHeading: "添加了一个钱包",
    walletAddedIntro: (w: string, when: string) => `钱包 ${w} 已添加到你的 Allotr 账户（${when}）。它可以登录、批准付款并连接 AI 工具。`,
    walletAddedHelp: "如果不是你操作的，请立即打开账户页面，移除该钱包，并写信到 security@allotr.xyz。",
    walletRemovedSubject: "你的 Allotr 账户移除了一个钱包",
    walletRemovedHeading: "移除了一个钱包",
    walletRemovedIntro: (w: string, when: string) => `钱包 ${w} 已从你的 Allotr 账户移除（${when}）。你在其他浏览器上的登录已退出，用该钱包连接的 AI 工具已断开。`,
    walletRemovedHelp: "如果是你本人操作，无需再做什么；不能用的 AI 工具可以重新连接。如果不是，请立即登录，在账户页面检查你的钱包，并写信到 security@allotr.xyz。",
    noticeButton: "在面板中打开",
    footerWhy: "你收到这封邮件，是因为这个地址在 Allotr 上使用过。",
    footerSafety: "Allotr 绝不会索要你的助记词或私钥，无论通过邮件还是其他方式。",
    footerHelp: "遇到问题？回复这封邮件，或写信到 hello@allotr.xyz。",
  },
} satisfies Record<PageLang, unknown>;
const _complete: Record<PageLang, Record<keyof typeof TEXT.en, unknown>> = TEXT;
void _complete;

const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);

interface Layout {
  lang: PageLang;
  preheader: string;
  heading: string;
  /** Paragraphs before the code/button (plain text, escaped here). */
  intro: string[];
  code?: string;
  list?: string[];
  button?: { label: string; url: string };
  /** Small paragraphs after the code/button. */
  after?: string[];
}

const FONT = `-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif`;
const MONO = `ui-monospace,SFMono-Regular,Menlo,Consolas,monospace`;

function render(l: Layout): { html: string; text: string } {
  const t = TEXT[l.lang];
  const p = (s: string, extra = "") => `<p style="margin:0 0 16px;font:15px/1.6 ${FONT};color:#3f3f46;${extra}">${esc(s)}</p>`;
  const html = `<!doctype html>
<html lang="${l.lang === "zh" ? "zh-Hans" : l.lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light only"><title>${esc(l.heading)}</title></head>
<body style="margin:0;padding:0;background:#f4f4f5;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${esc(l.preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f5;"><tr><td align="center" style="padding:32px 16px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;">
<tr><td style="padding:0 4px 20px;">
  <a href="${SITE}" style="text-decoration:none;"><img src="${LOGO}" width="32" height="32" alt="Allotr" style="vertical-align:middle;border:0;border-radius:8px;"><span style="vertical-align:middle;margin-left:10px;font:600 18px ${FONT};color:#09090b;">Allotr</span></a>
</td></tr>
<tr><td style="background:#ffffff;border:1px solid #e4e4e7;border-radius:14px;padding:32px 32px 16px;">
  <h1 style="margin:0 0 16px;font:600 22px/1.3 ${FONT};color:#09090b;">${esc(l.heading)}</h1>
  ${l.intro.map((s) => p(s)).join("\n  ")}
  ${l.code ? `<div style="margin:8px 0 20px;padding:18px 0;text-align:center;background:#f4f4f5;border:1px solid #e4e4e7;border-radius:10px;font:600 32px/1 ${MONO};letter-spacing:8px;color:#09090b;">${esc(l.code)}</div>` : ""}
  ${l.list ? `<ol style="margin:0 0 16px;padding-left:20px;font:15px/1.6 ${FONT};color:#3f3f46;">${l.list.map((s) => `<li style="margin:0 0 6px;">${esc(s)}</li>`).join("")}</ol>` : ""}
  ${l.button ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:4px 0 20px;"><tr><td style="background:#09090b;border-radius:8px;"><a href="${esc(l.button.url)}" style="display:inline-block;padding:12px 20px;font:600 15px ${FONT};color:#ffffff;text-decoration:none;">${esc(l.button.label)}</a></td></tr></table>` : ""}
  ${(l.after ?? []).map((s) => p(s, "font-size:13px;color:#71717a;")).join("\n  ")}
</td></tr>
<tr><td style="padding:20px 4px 0;font:12px/1.6 ${FONT};color:#71717a;">
  <p style="margin:0 0 6px;">${esc(t.footerWhy)}</p>
  <p style="margin:0 0 6px;">${esc(t.footerSafety)}</p>
  <p style="margin:0 0 6px;">${esc(t.footerHelp)}</p>
  <p style="margin:12px 0 0;"><a href="${SITE}" style="color:#71717a;">allotr.xyz</a></p>
</td></tr>
</table></td></tr></table>
</body></html>`;
  const text = [
    l.heading,
    "",
    ...l.intro,
    ...(l.code ? ["", `    ${l.code}`, ""] : []),
    ...(l.list ? l.list.map((s, i) => `${i + 1}. ${s}`) : []),
    ...(l.button ? ["", `${l.button.label}: ${l.button.url}`] : []),
    ...(l.after?.length ? ["", ...l.after] : []),
    "",
    "--",
    t.footerWhy,
    t.footerSafety,
    t.footerHelp,
    SITE,
  ].join("\n");
  return { html, text };
}

export function signInCodeEmail(lang: PageLang, code: string, minutes: number): Email {
  const t = TEXT[lang];
  return {
    subject: t.codeSubject(code),
    ...render({ lang, preheader: t.codePreheader, heading: t.codeHeading, intro: [t.codeIntro], code, after: [t.codeExpiry(minutes), t.codeIgnore] }),
  };
}

/** Code that confirms an address before it's added to (or replaces the email of) an existing account. */
export function confirmEmailCodeEmail(lang: PageLang, code: string, minutes: number): Email {
  const t = TEXT[lang];
  return {
    subject: t.verifySubject(code),
    ...render({ lang, preheader: t.verifyPreheader, heading: t.verifyHeading, intro: [t.verifyIntro], code, after: [t.codeExpiry(minutes), t.verifyIgnore] }),
  };
}

/** Code that confirms deleting an account that has no wallet (accounts with wallets confirm with a wallet signature). */
export function deleteAccountCodeEmail(lang: PageLang, code: string, minutes: number): Email {
  const t = TEXT[lang];
  return {
    subject: t.deleteSubject(code),
    ...render({ lang, preheader: t.deletePreheader, heading: t.deleteHeading, intro: [t.deleteIntro], code, after: [t.codeExpiry(minutes), t.deleteIgnore] }),
  };
}

/** Sent to the OLD address when an account's email is changed. */
export function emailChangedEmail(lang: PageLang, newEmail: string): Email {
  const t = TEXT[lang];
  return {
    subject: t.changedSubject,
    ...render({ lang, preheader: t.changedIntro(newEmail), heading: t.changedHeading, intro: [t.changedIntro(newEmail), t.changedHelp] }),
  };
}

export type SignInMethod = keyof typeof TEXT.en.newSignInMethods;

/** A sign-in from a browser the account hadn't been used from before. `when`: already formatted (UTC). */
export function newSignInEmail(lang: PageLang, o: { method: SignInMethod; when: string; accountUrl: string }): Email {
  const t = TEXT[lang];
  const intro = t.newSignInIntro(t.newSignInMethods[o.method], o.when);
  return {
    subject: t.newSignInSubject,
    ...render({ lang, preheader: intro, heading: t.newSignInHeading, intro: [intro, t.newSignInHelp], button: { label: t.newSignInButton, url: o.accountUrl } }),
  };
}

/** A wallet was added to or removed from the account. `when`: already formatted (UTC). */
export function walletChangedEmail(lang: PageLang, o: { change: "added" | "removed"; wallet: string; when: string; accountUrl: string }): Email {
  const t = TEXT[lang];
  const [subject, heading, intro, help] = o.change === "added"
    ? [t.walletAddedSubject, t.walletAddedHeading, t.walletAddedIntro(o.wallet, o.when), t.walletAddedHelp]
    : [t.walletRemovedSubject, t.walletRemovedHeading, t.walletRemovedIntro(o.wallet, o.when), t.walletRemovedHelp];
  return { subject, ...render({ lang, preheader: intro, heading, intro: [intro, help], button: { label: t.newSignInButton, url: o.accountUrl } }) };
}

/** `mcpUrl`: the connector URL users give their AI tool (MCP_PUBLIC_URL + /mcp). */
export function welcomeEmail(lang: PageLang, panelUrl: string, mcpUrl: string): Email {
  const t = TEXT[lang];
  return {
    subject: t.welcomeSubject,
    ...render({
      lang, preheader: t.welcomePreheader, heading: t.welcomeHeading, intro: [t.welcomeIntro], list: t.welcomeSteps.map((x) => x.replace("{mcp}", mcpUrl)),
      button: { label: t.welcomeButton, url: panelUrl }, after: network.testnet ? [t.welcomeTestnet(network.name)] : [],
    }),
  };
}

/** A notification (seller directory, reputation flags, admin alerts): subject, paragraphs and a link into the panel. */
export function noticeEmail(lang: PageLang, o: { subject: string; heading?: string; paragraphs: string[]; url?: string }): Email {
  const t = TEXT[lang];
  return {
    subject: o.subject,
    ...render({
      lang, preheader: o.paragraphs[0] ?? o.subject, heading: o.heading ?? o.subject, intro: o.paragraphs,
      ...(o.url ? { button: { label: t.noticeButton, url: o.url } } : {}),
    }),
  };
}
