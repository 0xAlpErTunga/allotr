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

test("invites: a quota link opens the first N accounts and then closes; it can be revoked while open", () => {
  let t = 1_000_000;
  const inv = new Invites({ kv: new MemoryKv(), required: true, now: () => t });
  assert.throws(() => inv.create("admin-1", "x", 0), /max must be/);
  assert.throws(() => inv.create("admin-1", "x", 1.5), /max must be/);
  assert.throws(() => inv.create("admin-1", "x", 1001), /max must be/);

  const link = inv.create("admin-1", "x402 Discord", 3);
  assert.equal(link.max, 3);
  // Two sign-ups pass the check before either account exists: both count
  const a = inv.admit(link.code);
  const b = inv.admit(link.code);
  a("acc-1");
  b("acc-2");
  let row = inv.list()[0]!;
  assert.equal(row.uses, 2);
  assert.equal(row.usedBy, "acc-2");
  assert.equal(inv.peek(link.code, "ip"), true);
  inv.admit(link.code)("acc-3");
  row = inv.list()[0]!;
  assert.equal(row.uses, 3);
  assert.equal(inv.peek(link.code, "ip"), false);
  assert.throws(() => inv.admit(link.code), /no longer valid/);
  assert.equal(inv.revoke(link.code), false); // full: nothing left to revoke

  const other = inv.create("admin-1", "Base builders", 50);
  inv.admit(other.code)("acc-4");
  assert.equal(inv.revoke(other.code), true); // open with accounts already in: stops further ones
  assert.throws(() => inv.admit(other.code), /no longer valid/);
  assert.equal(inv.revoke(other.code), false);

  // A personal invite still records no quota fields, and one from before quotas (usedBy only) reads as used
  const one = inv.create("admin-1", "Ayşe");
  assert.equal(one.max, undefined);
  inv.admit(one.code)("acc-5");
  assert.throws(() => inv.admit(one.code), /no longer valid/);
  t += 31 * 86_400;
  assert.equal(inv.peek(inv.create("admin-1", "later", 5).code, "ip"), true);
});
