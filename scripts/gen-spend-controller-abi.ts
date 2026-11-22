// contracts/out'taki derlenmiş ABI'yi TypeScript paketine (as const) yazar: viem tipleri ABI'den çıkarılır.
//   npm run contracts:abi   (kontrat değişince; önce npm run contracts:build)
import { readFileSync, writeFileSync } from "node:fs";
const { abi } = JSON.parse(readFileSync(new URL("../contracts/out/SpendController.sol/SpendController.json", import.meta.url), "utf8"));
const out = `// OTOMATİK ÜRETİLDİ: npm run contracts:abi (elle düzenlemeyin). Kaynak: contracts/src/SpendController.sol\nexport const spendControllerAbi = ${JSON.stringify(abi, null, 2)} as const;\n`;
writeFileSync(new URL("../packages/spend-controller/src/abi.ts", import.meta.url), out);
console.log(`ABI yazıldı: ${abi.length} öğe`);
