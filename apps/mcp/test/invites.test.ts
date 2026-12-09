// Closed beta invites: new accounts need a code from an invite link; existing accounts and admin emails don't.

import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryKv } from "../src/store.ts";
import { Invites } from "../src/invites.ts";

test("invites: single use, revocable, expiring; off when the beta is open; admin emails pass without one", () => {
  let t = 1_000_000;
  const inv = new Invites({ kv: new MemoryKv(), required: true, adminEmails: () => ["Admin@Example.com"], now: () => t });
  assert.throws(() => inv.admit(undefined, "a@example.com"), /invite_required|closed beta/);
  assert.doesNotThrow(() => inv.admit(undefined, "admin@example.com"));
  const i = inv.create("admin-1", "  for Ayşe  ");
  assert.match(i.code, /^[2-9A-HJKMNP-Z]{12}$/);
  assert.equal(i.note, "for Ayşe");
  assert.equal(inv.peek(i.code.toLowerCase(), "ip"), true);
  const use = inv.admit(i.code.toLowerCase());
  use("acc-1");
  assert.equal(inv.list()[0]!.usedBy, "acc-1");
  assert.throws(() => inv.admit(i.code), /no longer valid/);
  assert.equal(inv.revoke(i.code), false); // a used code stays used

  const j = inv.create("admin-1", "");
  assert.equal(inv.revoke(j.code), true);
  assert.throws(() => inv.admit(j.code), /no longer valid/);
  const k = inv.create("admin-1", "");
  t += 31 * 86_400;
  assert.throws(() => inv.admit(k.code), /no longer valid/);
  assert.equal(inv.peek("NOTACODE", "ip"), false);

  const open = new Invites({ kv: new MemoryKv(), required: false });
  assert.doesNotThrow(() => open.admit(undefined)("acc"));
});
