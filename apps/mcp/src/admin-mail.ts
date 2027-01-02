// Emails to the admins: to every admin account's address, otherwise only the log. Two kinds go to MCP_ALERT_TO instead when that is
// set, a mailbox of its own: `alert` (what sellers sell, a service that works again) and `urgent` (something is down, payments
// fail, a wallet runs dry, an attack, sexual abuse of children). An urgent one also comes from its own sender (MAIL_URGENT_FROM), so
// a phone can give it a sound of its own, starts with "ACİL / URGENT", and is tried again for about an hour if it can't be sent. It also
// rings the `phones` (PHONE_NTFY, PHONE_PUSHOVER), with its title only.

import type { Phone } from "selflatch/phone";
import { noticeEmail } from "./emails.ts";
import type { Mailer } from "./login.ts";

/** `phone: false`: urgent, but anybody could bring it about at night (a word in a listing), so it doesn't ring. */
export type AdminMailOptions = { alert?: boolean; urgent?: boolean; phone?: boolean };
export type NotifyAdmins = (subject: string, text: string, o?: AdminMailOptions) => void;
const RETRY_SECONDS = [30, 120, 600, 3600];
const RINGS = 3; // of the same title in an hour: the mails go on, and another title rings all the same

export function createAdminMail(o: {
  mailer: Mailer;
  admins: () => (string | undefined)[]; // email addresses
  alertTo?: string | undefined;
  urgentFrom?: string | undefined; // "Name <address>", of a domain the mailer may send for
  url: string; // the panel's Admin page
  log: (line: string) => void;
  phones?: readonly Phone[];
  later?: (job: () => void, seconds: number) => void;
  now?: () => number;
}): NotifyAdmins {
  const now = o.now ?? (() => Date.now() / 1000), rang = new Map<string, number[]>();
  const rings = (title: string) => {
    for (const [t, at] of rang) if (!at.some((x) => now() - x < 3_600)) rang.delete(t);
    const last = (rang.get(title) ?? []).filter((x) => now() - x < 3_600);
    if (last.length >= RINGS) return false;
    rang.set(title, [...last, now()]);
    return true;
  };
  const later = o.later ?? ((job, seconds) => void setTimeout(job, seconds * 1000).unref());
  return (title, text, { alert, urgent, phone: ring = true } = {}) => {
    const subject = urgent ? `ACİL / URGENT: ${title}` : title;
    o.log(`admin notification: ${subject}`);
    const to = (alert || urgent) && o.alertTo ? [o.alertTo] : [...new Set(o.admins().filter((a) => !!a))] as string[];
    // Not "!!!" lines: those are emailed in turn, and this is about email that doesn't get out
    if (urgent && !to.length) o.log(`an urgent notification has nobody to go to: ${title}`);
    if (urgent && ring && o.phones?.length && rings(title)) for (const phone of o.phones) {
      const call = (retries: number[]): void => void phone({ urgent: true, short: title, text: title }).catch((err) => {
        o.log(`couldn't ring a phone: ${(err as Error).message}`);
        const [wait, ...rest] = retries;
        if (wait) later(() => call(rest), wait);
      });
      call(RETRY_SECONDS);
    }
    for (const address of to) {
      const mail = { to: address, ...(urgent && o.urgentFrom ? { from: o.urgentFrom } : {}), ...noticeEmail("en", { subject, paragraphs: text.split("\n\n"), url: o.url }) };
      const send = (retries: number[]): void => void o.mailer.send(mail).catch((err) => {
        o.log(`couldn't send the admin email: ${(err as Error).message}`);
        const [wait, ...rest] = retries;
        if (wait) later(() => send(rest), wait);
      });
      send(urgent ? RETRY_SECONDS : []);
    }
  };
}
