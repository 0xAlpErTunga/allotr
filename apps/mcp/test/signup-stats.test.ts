import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openMcpDatabase } from "../src/sqlite.ts";
import { signupStats } from "../src/signup-stats.ts";

const DAY = 86_400;
const T0 = 1_765_000_000; // a fixed "now"

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "signup-stats-"));
  const path = join(dir, "mcp.db");
  const mcp = openMcpDatabase(path); // creates the full schema
  const db = new DatabaseSync(path);
  const account = (id: string, at: number, method: string | null) =>
    db.prepare("INSERT INTO accounts (id, email, google_sub, created_at, terms_method) VALUES (?, NULL, NULL, ?, ?)").run(id, at, method);
  return {
    db,
    mcp,
    account,
    wallet: (id: string, addr: string) => db.prepare("INSERT INTO wallets (address, account, priority, added_at) VALUES (?, ?, 0, 0)").run(addr, id),
    agent: (id: string, addr: string) => db.prepare("INSERT INTO orchestrators (account, address, key_enc, created_at) VALUES (?, ?, 'x', 0)").run(id, addr),
    grant: (gid: number, agent: string) => db.prepare("INSERT INTO grants (id, owner, agent, parent, expiry, revoked) VALUES (?, '0xowner', ?, 0, 0, 0)").run(gid, agent),
    task: (id: string) => db.prepare("INSERT INTO tasks (account, id, title, budget, created_at) VALUES (?, 1, 't', '0', 0)").run(id),
    payment: (id: string) => db.prepare("INSERT INTO history (account, kind, at, amount) VALUES (?, 'payment', 0, '1000')").run(id),
    done: () => {
      db.close();
      mcp.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("signup stats count accounts and each step, by window and in total, leaving out the given accounts", () => {
  const f = fixture();
  try {
    f.account("old", T0 - 40 * DAY, null); // before the window, no method recorded
    f.account("a", T0 - 2 * DAY, "wallet");
    f.account("b", T0 - 2 * DAY, "email");
    f.account("c", T0 - 1 * DAY, "panel"); // accepted the terms later: method not recorded
    f.account("admin", T0 - 1 * DAY, "email"); // left out
    f.wallet("a", "0xa");
    f.wallet("old", "0xold");
    f.agent("a", "0xagent-a");
    f.grant(1, "0xagent-a");
    f.agent("b", "0xagent-b"); // agent without a grant
    f.task("a");
    f.payment("a");

    const s = signupStats(f.db, T0 - 30 * DAY, ["admin"]);
    assert.deepEqual(s.window, { accounts: 3, wallet: 1, grant: 1, tool: 1, payment: 1, methods: { email: 1, wallet: 1, google: 0, other: 1 } });
    assert.deepEqual(s.total, { accounts: 4, wallet: 2, grant: 1, tool: 1, payment: 1, methods: { email: 1, wallet: 1, google: 0, other: 2 } });
    const day = (ts: number) => new Date(ts * 1000).toISOString().slice(0, 10);
    assert.deepEqual(s.days, [{ day: day(T0 - 2 * DAY), accounts: 2 }, { day: day(T0 - DAY), accounts: 1 }]);
    // the same through the database object
    assert.deepEqual(f.mcp.signupStats(T0 - 30 * DAY, ["admin"]), s);
  } finally {
    f.done();
  }
});

test("signup stats on an empty database are all zero", () => {
  const f = fixture();
  try {
    const s = signupStats(f.db, 0, []);
    assert.deepEqual(s.days, []);
    assert.equal(s.total.accounts, 0);
    assert.equal(s.total.payment, 0);
  } finally {
    f.done();
  }
});
