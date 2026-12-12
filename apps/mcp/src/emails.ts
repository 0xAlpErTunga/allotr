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
    noticeButton: "Panelde aç",
    footerWhy: "Bu e-postayı, bu adres Allotr'da kullanıldığı için alıyorsun.",
    footerSafety: "Allotr kurtarma ifadeni ya da özel anahtarını asla istemez; ne e-postayla ne başka bir yolla.",
    footerHelp: "Sorun mu var? Bu e-postayı yanıtla ya da hello@allotr.xyz adresine yaz.",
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
<html lang="${l.lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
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
