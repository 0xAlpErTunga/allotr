// Writes the compiled ABI from contracts/out into the TypeScript package (as const) so viem types are inferred from the ABI.
//   npm run contracts:abi   (when the contract changes; run npm run contracts:build first)
import { readFileSync, writeFileSync } from "node:fs";
const { abi } = JSON.parse(readFileSync(new URL("../contracts/out/SpendController.sol/SpendController.json", import.meta.url), "utf8"));
const out = `// AUTO-GENERATED: npm run contracts:abi (do not edit by hand). Source: contracts/src/SpendController.sol\nexport const spendControllerAbi = ${JSON.stringify(abi, null, 2)} as const;\n`;
writeFileSync(new URL("../packages/spend-controller/src/abi.ts", import.meta.url), out);
console.log(`ABI written: ${abi.length} items`);
