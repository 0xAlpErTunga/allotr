// Who is called when something can't wait for the morning: by the signer, and by the server's security engine. They only get a headline.

import { ntfy, pushover, type Phone } from "selflatch/phone";

/** PHONE_NTFY: a topic of ntfy.sh (whoever knows it can read it), or https://your.server/topic. PHONE_PUSHOVER: "application token:user key". */
export type PhoneEnv = { PHONE_NTFY?: string | undefined; PHONE_PUSHOVER?: string | undefined };

/** One that is written wrongly is said and left out: a typing mistake here mustn't keep the service from starting. */
export function phones(env: PhoneEnv): Phone[] {
  const all: Phone[] = [], at = env.PHONE_NTFY?.trim(), pair = env.PHONE_PUSHOVER?.trim(), wrong = (name: string, how: string) => console.error(`!!! ${name} isn't ${how}: nobody is called there`);
  if (at) {
    const url = at.includes("://") ? (URL.canParse(at) ? new URL(at) : null) : undefined, topic = url ? url.pathname.replace(/^\/+|\/+$/g, "") : at;
    if (url === null || !/^[\w-]{1,64}$/.test(topic)) wrong("PHONE_NTFY", "a topic or https://your.server/topic");
    else all.push(ntfy({ topic, ...(url ? { server: url.origin } : {}) }));
  }
  if (pair) {
    const [token, user] = pair.split(":");
    if (token && user) all.push(pushover({ token, user }));
    else wrong("PHONE_PUSHOVER", "application token:user key");
  }
  return all;
}
