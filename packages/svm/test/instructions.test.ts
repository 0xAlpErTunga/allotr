import { test } from "node:test";
import assert from "node:assert/strict";
import {
  COMPUTE_BUDGET_PROGRAM, LIGHTHOUSE_PROGRAM, MEMO_PROGRAM, SYSTEM_PROGRAM, TOKEN_2022_PROGRAM, TOKEN_PROGRAM, addressBytes, parseInstruction, parseTokenAccount,
  type DecodedInstruction,
} from "../src/index.ts";
import { DEVNET, newSigner } from "./helpers.ts";

const ix = (program: DecodedInstruction["program"], data: number[], accounts: DecodedInstruction["accounts"] = []): DecodedInstruction => ({ program, accounts, data: Uint8Array.from(data) });

test("compute budget: only the unit limit and price, at their exact length", () => {
  assert.deepEqual(parseInstruction(ix(COMPUTE_BUDGET_PROGRAM, [2, 0x20, 0x4e, 0, 0])), { kind: "computeLimit", units: 20_000 });
  assert.deepEqual(parseInstruction(ix(COMPUTE_BUDGET_PROGRAM, [3, 1, 0, 0, 0, 0, 0, 0, 1])), { kind: "computePrice", microLamports: 2n ** 56n + 1n });
  assert.deepEqual(parseInstruction(ix(COMPUTE_BUDGET_PROGRAM, [2, 0, 0, 0, 0, 0])), { kind: "malformed", of: "computeLimit" }); // the program ignores extra bytes
  assert.deepEqual(parseInstruction(ix(COMPUTE_BUDGET_PROGRAM, [3, 1])), { kind: "malformed", of: "computePrice" });
  for (const tag of [0, 1, 4]) assert.deepEqual(parseInstruction(ix(COMPUTE_BUDGET_PROGRAM, [tag, 0, 0, 0, 0])), { kind: "unknown" });
  assert.deepEqual(parseInstruction(ix(COMPUTE_BUDGET_PROGRAM, [])), { kind: "unknown" });
});

test("token program: only TransferChecked of the classic program, with exactly four accounts", async () => {
  const a = await Promise.all([1, 2, 3, 4, 5].map(async () => (await newSigner()).address));
  const data = [12, 232, 3, 0, 0, 0, 0, 0, 0, 6];
  assert.deepEqual(parseInstruction(ix(TOKEN_PROGRAM, data, a.slice(0, 4))), { kind: "transfer", source: a[0], mint: a[1], destination: a[2], authority: a[3], amount: 1000n, decimals: 6 });
  assert.equal(parseInstruction(ix(TOKEN_PROGRAM, data, a)).kind, "malformed"); // co-signers of a multisig
  assert.equal(parseInstruction(ix(TOKEN_PROGRAM, data, a.slice(0, 3))).kind, "malformed");
  assert.equal(parseInstruction(ix(TOKEN_PROGRAM, [...data, 0], a.slice(0, 4))).kind, "malformed");
  for (const tag of [3, 4, 6, 7, 9, 17]) assert.equal(parseInstruction(ix(TOKEN_PROGRAM, [tag, ...data.slice(1)], a.slice(0, 4))).kind, "unknown", String(tag)); // Transfer, Approve, SetAuthority, MintTo, CloseAccount, SyncNative
  assert.equal(parseInstruction(ix(TOKEN_2022_PROGRAM, data, a.slice(0, 4))).kind, "unknown");
  assert.equal(parseInstruction(ix(SYSTEM_PROGRAM, [2, 0, 0, 0], a.slice(0, 2))).kind, "unknown");
});

test("Lighthouse: assertions 2 to 17 are guards; writes, closes, empty and unknown ones aren't", () => {
  for (let tag = 0; tag < 256; tag++)
    assert.deepEqual(parseInstruction(ix(LIGHTHOUSE_PROGRAM, [tag, 1])), tag >= 2 && tag <= 17 ? { kind: "guard" } : { kind: "malformed", of: "guard" }, String(tag));
  assert.deepEqual(parseInstruction(ix(LIGHTHOUSE_PROGRAM, [])), { kind: "malformed", of: "guard" });
  assert.equal(parseInstruction(ix(MEMO_PROGRAM, [65])).kind, "memo");
});

test("token account layout: mint, owner, amount, frozen; anything else is null", async () => {
  const owner = (await newSigner()).address;
  const data = new Uint8Array(165);
  data.set(addressBytes(DEVNET.usdc.mint), 0);
  data.set(addressBytes(owner), 32);
  data.set([64, 66, 15], 64); // 1,000,000
  assert.equal(parseTokenAccount(data), null); // not initialized
  data[108] = 1;
  assert.deepEqual(parseTokenAccount(data), { mint: DEVNET.usdc.mint, owner, amount: 1_000_000n, frozen: false });
  data[108] = 2;
  assert.equal(parseTokenAccount(data)?.frozen, true);
  assert.equal(parseTokenAccount(data.slice(1)), null);
  assert.equal(parseTokenAccount(new Uint8Array(82)), null);
});
