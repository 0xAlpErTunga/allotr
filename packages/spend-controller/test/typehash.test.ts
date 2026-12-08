// The EIP-712 types the SDK signs must match the contract's typehash strings exactly: a mismatch means every
// signature of that type is rejected on-chain with InvalidSignature.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spendTypes } from "../src/index.ts";

const source = readFileSync(new URL("../../../contracts/src/SpendController.sol", import.meta.url), "utf8");
const encodeType = (name: string, fields: readonly { name: string; type: string }[]) =>
  `${name}(${fields.map((f) => `${f.type} ${f.name}`).join(",")})`;

test("every SDK type string appears in the contract's typehashes", () => {
  for (const [name, fields] of Object.entries(spendTypes)) {
    const s = encodeType(name, fields);
    assert.ok(source.includes(`"${s}"`), `missing in SpendController.sol: ${s}`);
  }
});
