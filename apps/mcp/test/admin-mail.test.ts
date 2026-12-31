import { test } from "node:test";
import assert from "node:assert/strict";
import { createAdminMail } from "../src/admin-mail.ts";

const settled = () => new Promise((r) => setImmediate(r));

test("admin emails: what sellers sell goes to the alert mailbox, the rest to the admins; an urgent one is tried again", async () => {
  const sent: string[] = [], waits: number[] = [], jobs: (() => void)[] = [];
  let down = false;
  const make = (alertTo?: string) => createAdminMail({
    mailer: { send: async (m) => { if (down) throw new Error("HTTP 500"); sent.push(`${m.to}: ${m.subject}${m.from ? ` ← ${m.from}` : ""}`); } },
    admins: () => ["a@admin.example", undefined, "a@admin.example", "b@admin.example"], alertTo, urgentFrom: "Now <urgent@allotr.example>", url: "https://app.example/app/admin", log: () => {},
    later: (job, s) => { waits.push(s); jobs.push(job); },
  });
  const mail = make("alerts@allotr.example");
  mail("Gas", "low");
  mail("Look", "poker", { alert: true });
  assert.deepEqual(sent.splice(0), ["a@admin.example: Gas", "b@admin.example: Gas", "alerts@allotr.example: Look"]);
  make()("Look", "poker", { alert: true });
  assert.deepEqual(sent.splice(0), ["a@admin.example: Look", "b@admin.example: Look"]); // no mailbox of its own

  down = true;
  mail("Look", "poker", { alert: true });
  await settled();
  assert.equal(jobs.length, 0);
  mail("Urgent", "x", { urgent: true });
  await settled();
  jobs.shift()!();
  await settled();
  assert.deepEqual([waits, sent], [[30, 120], []]);
  down = false;
  jobs.shift()!();
  await settled();
  assert.deepEqual([sent, jobs.length], [["alerts@allotr.example: ACİL / URGENT: Urgent ← Now <urgent@allotr.example>"], 0]);
});
