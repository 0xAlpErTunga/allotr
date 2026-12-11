// Builds the SpendController CREATE2 deployment as a Safe Transaction Builder batch file, so the contract can be deployed from a
// Safe (no hardware wallet, no private key on this computer).
//   npm run contracts:safe-batch [-- <chain id> [output file]]      (default 8453 = Base mainnet, data/safe-deploy-spendcontroller.json)
// Then: app.safe.global → the Safe on that chain → Apps → Transaction Builder → drag the file in → Create batch → sign → execute.
//
// The transaction calls the standard deterministic deployer (0x4e59…956C) with data = salt ‖ creation code, exactly what
// contracts/script/DeployDeterministic.s.sol does. The address depends only on the salt and the bytecode, not on the sender, so
// a Safe deployment lands on the same address as `npm run contracts:predict`. The contract has no owner: deploying it from our
// Safe gives the Safe no power over it.

import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { concat, getContractAddress, keccak256, toBytes, type Hex } from "viem";

const CREATE2_DEPLOYER = "0x4e59b44847b379578588920cA78FbF26c0B4956C";
const SALT = keccak256(toBytes("allotr.spend-controller.v1"));

const chainId = process.argv[2] ?? "8453";
const out = resolve(process.argv[3] ?? join(import.meta.dirname, "..", "data", "safe-deploy-spendcontroller.json"));
const forge = process.env.FORGE ?? join(homedir(), ".foundry", "bin", "forge");

// Same compiler settings as the deploy script (contracts/foundry.toml): build, then read the creation code.
const contracts = join(import.meta.dirname, "..", "contracts");
execFileSync(forge, ["build", "--quiet"], { cwd: contracts, stdio: "inherit" });
const bytecode = execFileSync(forge, ["inspect", "SpendController", "bytecode"], { cwd: contracts, encoding: "utf8" }).trim() as Hex;
if (!/^0x[0-9a-f]+$/i.test(bytecode)) throw new Error("forge inspect didn't return bytecode");

const address = getContractAddress({ opcode: "CREATE2", from: CREATE2_DEPLOYER, salt: SALT, bytecode });
const batch = {
  version: "1.0",
  chainId,
  createdAt: Date.now(),
  meta: { name: "Deploy SpendController (CREATE2)", description: `SpendController → ${address} (salt keccak256("allotr.spend-controller.v1"))` },
  transactions: [{ to: CREATE2_DEPLOYER, value: "0", data: concat([SALT, bytecode]), contractMethod: null, contractInputsValues: null }],
};
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(batch, null, 2) + "\n");
console.log(`SpendController will be at: ${address}`);
console.log(`chain ${chainId}, creation code ${(bytecode.length - 2) / 2} bytes`);
console.log(`Safe Transaction Builder batch written to: ${out}`);
