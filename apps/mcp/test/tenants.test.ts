// Çok kullanıcılı çalışma zamanı: kiracılar birbirinin görevini, onayını, ayarını ve geçmişini göremez/değiştiremez.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseUnits, verifyTypedData, type Address } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { BASE_SEPOLIA_USDC } from "@allotr/client";
import { openMcpDatabase } from "../src/sqlite.ts";
import { AesGcmVault } from "../src/keys.ts";
import { AccountService } from "../src/accounts.ts";
import { GrantIndexer } from "../src/funding.ts";
import { TenantRegistry, type TenantEnv } from "../src/tenant.ts";
import { createMcpApp, UnauthorizedError } from "../src/server.ts";
import { decisionDomain, decisionTypes } from "../src/approvals.ts";
import { settingsTypes } from "../src/settings.ts";

const u = (s: string) => parseUnits(s, 6);

function hosted() {
  const dir = mkdtempSync(join(tmpdir(), "allotr-ten-"));
  const db = openMcpDatabase(join(dir, "mcp.db"));
  const accounts = new AccountService(db.accounts, new AesGcmVault("33".repeat(32)));
  let clock = 1_800_000_000;
  const env: TenantEnv = {
    apiBase: "http://127.0.0.1:1", budgetUrl: "http://127.0.0.1:1",
    policy: { assets: [BASE_SEPOLIA_USDC], allowedHosts: ["127.0.0.1"] },
    bufferCap: { ratioPct: 25, min: u("0.50"), max: u("0.50") }, maxTopUp: u("0.50"), bufferDefaults: { target: u("0.20"), refillBelow: u("0.02"), shareApprovalPct: 0 },
    maxTaskBudget: u("0.50"), maxActiveTasks: 10, idleRefundSeconds: 3600, approvalThresholdPct: 25, panelUrl: "http://panel",
    balanceOf: async () => 0n, availableToTopUp: async () => 0n, now: () => clock,
  };
  const indexer = new GrantIndexer({ reader: { count: async () => 0n, grants: async () => [] }, store: db.grants });
  const registry = new TenantRegistry({ env, db, accounts, indexer, evictAfterSeconds: 600 });
  const app = createMcpApp(
    (req) => {
      const id = req.headers.get("x-allotr-account");
      if (!id || !accounts.get(id)) throw new UnauthorizedError();
      return registry.get(id);
    },
    {
      chainId: 84532, now: () => clock,
      verify: (address, message, signature) => verifyTypedData({ address, domain: decisionDomain(84532), types: decisionTypes, primaryType: "Decision", message, signature }),
      verifySettings: (address, message, signature) => verifyTypedData({ address, domain: decisionDomain(84532), types: settingsTypes, primaryType: "McpSettings", message, signature }),
    },
    ["http://panel"],
    ["x-allotr-account"],
  );
  const req = (account: string | null, path: string, body?: unknown) =>
    app.request(path, {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json", ...(account ? { "x-allotr-account": account } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  return { db, accounts, registry, env, indexer, req, tick: (s: number) => (clock += s), now: () => clock, cleanup: () => (db.close(), rmSync(dir, { recursive: true, force: true })) };
}

test("kiracı yalıtımı: görevler, ayarlar ve imzalar hesaba özel; kimliksiz istek 401", async () => {
  const h = hosted();
  try {
    const wa = privateKeyToAccount(generatePrivateKey());
    const wa2 = privateKeyToAccount(generatePrivateKey());
    const wb = privateKeyToAccount(generatePrivateKey());
    const A = h.accounts.signInWithWallet(wa.address).account.id;
    h.accounts.linkWallet(A, wa2.address, wa.address); // A'ya ikinci cüzdan (ilkinin onayıyla)
    const B = h.accounts.signInWithWallet(wb.address).account.id;

    const ta = h.registry.get(A), tb = h.registry.get(B);
    assert.notEqual(ta.orchestrator, tb.orchestrator); // hesap başına ayrı orkestratör (ayrı harcama cüzdanı)
    assert.deepEqual(ta.signers(), [wa.address, wa2.address]);

    assert.equal((await ta.tools.start_task({ title: "A'nın işi", budget_usdc: "0.30" })).isError, undefined);
    const bView = await tb.tools.check_budget({});
    assert.match(bView.text, /aktif görev yok/);
    assert.equal((await tb.tools.allocate_budget({ task_id: 1, agent: "x", amount_usdc: "0.10" })).isError, true); // A'nın #1'i B'de yok
    assert.equal((await tb.tools.start_task({ title: "B'nin işi", budget_usdc: "0.10" })).text.includes("görev #1"), true); // numaralar hesap başına

    // HTTP: başlık yok / bilinmeyen hesap → 401; MCP uç noktası da korunuyor.
    assert.equal((await h.req(null, "/approvals")).status, 401);
    assert.equal((await h.req("yok", "/settings")).status, 401);
    assert.equal((await h.req(null, "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" })).status, 401);
    assert.equal((await h.req(null, "/health")).status, 200);

    // Ayarlar: A'nın 2. cüzdanı A'yı değiştirebilir; aynı imza B'de geçmez; B'nin ayarı değişmez.
    const deadline = String(h.now() + 600);
    const msg = { target: u("0.30"), refillBelow: u("0.05"), shareApprovalPct: 0n, sellerMode: 0n, suspendedAction: 1n, approvalPct: 25n, deadline: BigInt(deadline) };
    const sig = await wa2.signTypedData({ domain: decisionDomain(84532), types: settingsTypes, primaryType: "McpSettings", message: msg });
    const body = { target: msg.target.toString(), refillBelow: msg.refillBelow.toString(), shareApprovalPct: "0", sellerMode: "0", suspendedAction: "1", approvalPct: "25", deadline, signature: sig };
    const rb = await h.req(B, "/settings", body);
    assert.equal(rb.status, 400);
    assert.match(((await rb.json()) as { error: string }).error, /bağlı bir cüzdana/);
    assert.equal((await h.req(A, "/settings", body)).status, 200);
    const sa = (await (await h.req(A, "/settings")).json()) as { settings: { target: string }; signers: string[] };
    const sb = (await (await h.req(B, "/settings")).json()) as { settings: { target: string } };
    assert.equal(sa.settings.target, u("0.30").toString());
    assert.equal(sb.settings.target, u("0.20").toString());
    assert.deepEqual(sa.signers, [wa.address, wa2.address]);

    // Geçmiş ve onaylar da hesaba özel (B'nin listesinde A'nın kaydı yok).
    h.db.storesFor(A).history.add({ kind: "topup", at: h.now(), amount: 1n });
    const hb = (await (await h.req(B, "/history")).json()) as { history: unknown[] };
    const ha = (await (await h.req(A, "/history")).json()) as { history: unknown[] };
    assert.equal(hb.history.length, 0);
    assert.equal(ha.history.length, 1);
  } finally {
    h.cleanup();
  }
});

test("kayıt defteri: yapacak işi kalmayan kiracı bellekten atılır, işi olan kalır; açılışta işi olanlar yüklenir", async () => {
  const h = hosted();
  try {
    const A = h.accounts.create().id;
    const B = h.accounts.create().id;
    h.registry.get(A);
    await h.registry.get(B).tools.start_task({ title: "açık", budget_usdc: "0.10" });
    h.tick(601);
    await h.registry.tick();
    assert.deepEqual(h.registry.loaded(), [B]); // A boştu: atıldı; B'nin açık görevi var
    // Yeniden kurulan kiracı durumu veritabanından okur.
    const again = h.registry.get(A);
    assert.match((await again.tools.check_budget({})).text, /aktif görev yok/);

    // Sunucu yeniden başladı: B'nin açık görevi var → yüklenir; A'nın işi yok → yüklenmez.
    const restarted = new TenantRegistry({ env: h.env, db: h.db, accounts: h.accounts, indexer: h.indexer });
    assert.deepEqual(restarted.warm(), [B]);
    assert.match((await restarted.get(B).tools.check_budget({})).text, /açık/);
  } finally {
    h.cleanup();
  }
});
