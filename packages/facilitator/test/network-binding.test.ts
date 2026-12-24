// A settlements file belongs to one network: reopening it on another network refuses to start.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NETWORKS } from "@allotrxyz/shared";
import { SqliteSettlementStore } from "../src/sqlite-store.ts";

test("settlement store: bound to the first network it's opened with; another network refuses", () => {
  const dir = mkdtempSync(join(tmpdir(), "settle-net-"));
  try {
    const path = join(dir, "s.db");
    new SqliteSettlementStore(path, { network: NETWORKS["base-sepolia"] }).close();
    new SqliteSettlementStore(path, { network: NETWORKS["base-sepolia"] }).close(); // same network: fine
    assert.throws(() => new SqliteSettlementStore(path, { network: NETWORKS.base }), /belongs to the "base-sepolia" network/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
