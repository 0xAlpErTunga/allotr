// Servis cüzdanının nonce yöneticisi: sahte RPC her zaman aynı (gecikmiş) "bekleyen işlem sayısı"nı döner.
// Yöneticisiz hesapta eşzamanlı gönderimler aynı nonce'u alır; serviceAccount'ta hepsi farklı ve ardışık olur.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createWalletClient, custom, keccak256, parseTransaction, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import { serviceAccount } from "../src/chain.ts";

const PK = `0x${"11".repeat(32)}` as Hex;
const TO = `0x${"22".repeat(20)}` as const;

function fakeRpc(o: { failNth?: number } = {}) {
  const nonces: number[] = [];
  let sends = 0;
  const transport = custom({
    async request({ method, params }: { method: string; params?: unknown[] }) {
      if (method === "eth_chainId") return `0x${baseSepolia.id.toString(16)}`;
      if (method === "eth_getTransactionCount") return "0x5"; // düğüm gerisinde: hep 5
      if (method === "eth_sendRawTransaction") {
        const raw = (params as Hex[])[0];
        if (++sends === o.failNth) throw new Error("rpc koptu");
        nonces.push(parseTransaction(raw).nonce!);
        return keccak256(raw);
      }
      // viem önce eth_fillTransaction dener; "desteklenmiyor" (-32601) dönersek yeniden denemeden yerelde doldurur.
      if (method === "eth_fillTransaction") throw Object.assign(new Error("method not found"), { code: -32601 });
      throw new Error(`beklenmeyen RPC: ${method}`);
    },
  });
  return { transport, nonces };
}

const send = (wallet: ReturnType<typeof createWalletClient>) =>
  wallet.sendTransaction({ account: wallet.account!, chain: baseSepolia, to: TO, value: 0n, gas: 21_000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n });

test("yöneticisiz hesap: eşzamanlı gönderimler aynı nonce'u alır (sorunun kanıtı)", async () => {
  const { transport, nonces } = fakeRpc();
  const wallet = createWalletClient({ account: privateKeyToAccount(PK), chain: baseSepolia, transport });
  await Promise.all([send(wallet), send(wallet), send(wallet)]);
  assert.deepEqual(nonces, [5, 5, 5]);
});

test("serviceAccount: eşzamanlı ve ardışık gönderimler farklı, sıralı nonce alır", async () => {
  const { transport, nonces } = fakeRpc();
  const wallet = createWalletClient({ account: serviceAccount(PK), chain: baseSepolia, transport });
  await Promise.all([send(wallet), send(wallet), send(wallet)]);
  await send(wallet); // RPC hâlâ 5 dese bile tekrar kullanılmaz
  assert.deepEqual([...nonces].sort(), [5, 6, 7, 8]);
});

test("serviceAccount: başarısız gönderimden sonra sayaç zincirden yeniden okunur", async () => {
  const { transport, nonces } = fakeRpc({ failNth: 1 });
  const wallet = createWalletClient({ account: serviceAccount(PK), chain: baseSepolia, transport });
  await assert.rejects(send(wallet), /rpc koptu/);
  await send(wallet);
  assert.deepEqual(nonces, [5]); // 5 gönderilemedi: boşluk bırakılmadan yeniden 5 kullanılır
});
