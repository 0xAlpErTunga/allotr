import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as viem from "viem/chains";
import { base, baseSepolia } from "../src/chains.ts";

test("our two chains are viem's own, down to the last field", () => {
  // `extend` is made anew by every defineChain
  for (const [a, b] of [[base, viem.base], [baseSepolia, viem.baseSepolia]] as const) assert.deepStrictEqual({ ...a, extend: 0 }, { ...b, extend: 0 });
});

test("the shared package doesn't load viem's list of all chains", () => {
  const code = `import { registerHooks } from "node:module"; const seen = []; registerHooks({ load: (u, c, n) => (seen.push(u), n(u, c)) });
    await import(${JSON.stringify(new URL("../src/index.ts", import.meta.url).href)}); console.log(seen.filter((u) => u.includes("/chains/definitions/")).length)`;
  // viem/op-stack brings about thirty of its own; the whole list is several hundred
  assert.ok(Number(execFileSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8" })) < 60);
});
