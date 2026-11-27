// RPC adres listesi: ortam değişkeninden okunur, herkese açık adres her zaman en sona yedek olarak eklenir.

import { test } from "node:test";
import assert from "node:assert/strict";
import { PUBLIC_RPC, rpcTransport, rpcUrlsFrom } from "../src/chain.ts";

test("ortam değişkeni yoksa sadece herkese açık adres", () => {
  assert.deepEqual(rpcUrlsFrom(undefined), [PUBLIC_RPC]);
  assert.deepEqual(rpcUrlsFrom(" "), [PUBLIC_RPC]);
});

test("virgülle ayrılmış adresler sırayla, herkese açık adres en sonda ve tekrarsız", () => {
  assert.deepEqual(rpcUrlsFrom("https://a.example/v2/x, https://b.example"), ["https://a.example/v2/x", "https://b.example", PUBLIC_RPC]);
  assert.deepEqual(rpcUrlsFrom(`https://a.example,${PUBLIC_RPC}`), ["https://a.example", PUBLIC_RPC]);
});

test("birden çok adreste yedekli (fallback), tek adreste düz http aktarımı", () => {
  assert.equal(rpcTransport([PUBLIC_RPC])({}).config.type, "http");
  assert.equal(rpcTransport(["https://a.example", PUBLIC_RPC])({}).config.type, "fallback");
});
