// Emails to the admins: to every admin account's address, otherwise only the log. Two kinds go to MCP_ALERT_TO instead when that is
// set, a mailbox of its own: `alert` (what sellers sell, a service that works again) and `urgent` (something is down, payments
// fail, a wallet runs dry, an attack, sexual abuse of children). An urgent one also comes from its own sender (MAIL_URGENT_FROM), so
// a phone can give it a sound of its own, starts with "ACİL / URGENT", and is tried again for about an hour if it can't be sent.

import { noticeEmail } from "./emails.ts";
import type { Mailer } from "./login.ts";

export type AdminMailOptions = { alert?: boolean; urgent?: boolean };
export type NotifyAdmins = (subject: string, text: string, o?: AdminMailOptions) => void;
const RETRY_SECONDS = [30, 120, 600, 3600];

export function createAdminMail(o: {
  mailer: Mailer;
  admins: () => (string | undefined)[]; // email addresses
  alertTo?: string | undefined;
  urgentFrom?: string | undefined; // "Name <address>", of a domain the mailer may send for
  url: string; // the panel's Admin page
  log: (line: string) => void;
  later?: (job: () => void, seconds: number) => void;
}): NotifyAdmins {
  const later = o.later ?? ((job, seconds) => void setTimeout(job, seconds * 1000).unref());
  return (title, text, { alert, urgent } = {}) => {
    const subject = urgent ? `ACİL / URGENT: ${title}` : title;
    o.log(`admin notification: ${subject}`);
    const to = (alert || urgent) && o.alertTo ? [o.alertTo] : [...new Set(o.admins().filter((a) => !!a))] as string[];
    // Not "!!!" lines: those are emailed in turn, and this is about email that doesn't get out
    if (urgent && !to.length) o.log(`an urgent notification has nobody to go to: ${title}`);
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
