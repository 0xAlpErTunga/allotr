// Did a seller deliver anything for the money? Looked at after a paid call, on what this service itself received, so neither the
// seller nor the buyer can dress it up. (Selling without code looks before the buyer is charged: apps/sell-proxy/src/content.ts.)
//
// It tells the agent and is kept with the payment, for the buyer and for the admins. Nobody is punished for one odd answer: a question
// can be picked so that an honest API has none.

import { hasContent, onlyAnError } from "@allotrxyz/sell-proxy/content";

export type OddAnswer = "empty" | "error_only";
const MAX_READ = 1024 * 1024;

/** What is wrong with it, only when that is beyond doubt. */
export function oddAnswer(status: number, contentType: string | null, body: string): OddAnswer | undefined {
  if (!body.trim()) return "empty";
  if (status < 200 || status >= 300) return "error_only";
  if (body.length > MAX_READ || !(/json/i.test(contentType ?? "") || /^\s*[[{]/.test(body))) return undefined;
  try {
    const v = JSON.parse(body) as unknown;
    return !hasContent(v) ? "empty" : onlyAnError(v) ? "error_only" : undefined;
  } catch {
    return undefined; // cut short or not JSON after all: no opinion
  }
}

/** A line for the agent. */
export const answerNote = (why: OddAnswer): string =>
  `⚠ attention: the seller took the payment and ${why === "empty" ? "sent an empty answer" : "answered with an error message only"}. Check the parameters once; if they are right, don't buy from this seller again. ` +
  "Tell the user: they can report it in the Allotr panel (Activity, open the task, Report a problem).";
