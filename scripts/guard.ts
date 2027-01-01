// The stop switch from a shell on the server (packages/shared/src/guard.ts), also while the panel or the MCP service is down. Every service
// sees it within a second or two; nothing has to be restarted.
//   npm run -s guard                              what is stopped, since when and why
//   npm run -s guard -- stop all "why"            or some of: funding purchases payments selling accounts
//   npm run -s guard -- open all                  opens again. After a theft of keys only when they have been changed (ACIL-DURUM.md, A)
// Stopping a grant, taking money back and the panel go on whatever is stopped.

import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { GUARD_AREAS, changeGuard, isGuardArea, readGuard, type GuardArea } from "@allotrxyz/shared/guard";

const path = process.env.GUARD_FILE ?? `${process.env.DATA_DIR ?? "/data"}/guard.json`;
const fail = (why: string): never => {
  console.error(why);
  process.exit(1);
};
if (!existsSync(dirname(path))) fail(`${dirname(path)} doesn't exist here: run this on the server, or set GUARD_FILE`);

const [what = "status", ...rest] = process.argv.slice(2);
if (what !== "status" && what !== "stop" && what !== "open") fail("status | stop <all or areas> [why] | open <all or areas>");
if (what !== "status") {
  const named = rest.flatMap((r) => (r === "all" ? [...GUARD_AREAS] : isGuardArea(r) ? [r] : []));
  const words = rest.filter((r) => r !== "all" && !isGuardArea(r)).join(" ");
  if (!named.length) fail(`which? all, or some of: ${GUARD_AREAS.join(" ")}`);
  if (what === "open" && words) fail(`"${words}" isn't an area: nothing was changed`); // a typo must not leave something closed unnoticed
  const areas = new Set<GuardArea>(named), at = Math.floor(Date.now() / 1000);
  changeGuard(path, ({ stops }) => ({
    stops: what === "stop"
      ? { ...Object.fromEntries([...areas].map((a) => [a, { at, by: "shell", why: words.slice(0, 500) }])), ...stops }
      : Object.fromEntries(Object.entries(stops).filter(([a]) => !areas.has(a as GuardArea))),
  }));
}
const { stops } = readGuard(path);
for (const a of GUARD_AREAS) {
  const s = stops[a];
  console.log(`${a.padEnd(10)} ${s ? `STOPPED since ${new Date(s.at * 1000).toISOString()} by ${s.by}${s.why ? `: ${s.why}` : ""}` : "open"}`);
}
