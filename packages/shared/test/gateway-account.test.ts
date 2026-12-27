// Circle Gateway: the buyer's own balance. The byte layout is checked against a real attestation (Base Sepolia, transaction
// 0xdc91fcca7f48bd0053de6baf1fec45e6fd25df94895db95a8391bc07895f84a6, whose AttestationUsed event carries the hash below).

import { test } from "node:test";
import assert from "node:assert/strict";
import { GatewayRequestError, NETWORKS, gatewayAccountApi, gatewaySpecHash, gatewayWithdrawalSpec, isOwnWithdrawal, parseGatewayAttestation } from "../src/index.ts";
import type { Address, Hex } from "viem";

const N = NETWORKS["base-sepolia"];
const AGENT = "0x8432332077D59b4395dE19b4ce47f689a6C985C9" as Address;
const REAL = "0xff6fb334000000000000000000000000000000000000000000000000000000000496746200000154ca85def70000000100000006000000060000000000000000000000000077777d7eba4688bdef3e311b846f25870a19b90000000000000000000000000022222abe238cc2c7bb1f21003f0a260052475b000000000000000000000000036cbd53842c5426634e7929541ec2318f3dcf7e000000000000000000000000036cbd53842c5426634e7929541ec2318f3dcf7e0000000000000000000000008432332077d59b4395de19b4ce47f689a6c985c90000000000000000000000008432332077d59b4395de19b4ce47f689a6c985c90000000000000000000000008432332077d59b4395de19b4ce47f689a6c985c900000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000001388a056410eb7e4b400929bc30feadeb3124d41ae5736b0bd271880b566bcb0424800000000" as Hex;

test("a real attestation is read, and its hash is the one Circle's contract marked as used", () => {
  const a = parseGatewayAttestation(REAL)!;
  assert.equal(a.spec.value, 5000n);
  assert.equal(gatewaySpecHash(a.spec), "0x91cd5ca4678abd718ce801d3d0e143651b45234f90b911be35cedbdd13c1e266");
  assert.equal(isOwnWithdrawal(N, a.spec, AGENT), true);
  assert.equal(gatewaySpecHash(gatewayWithdrawalSpec(N, AGENT, 5000n, a.spec.salt)), gatewaySpecHash(a.spec));
});

test("anything that isn't a plain withdrawal to the owner's own wallet is refused", () => {
  const { spec } = parseGatewayAttestation(REAL)!;
  const other = `0x${"00".repeat(12)}${"ab".repeat(20)}` as Hex;
  assert.equal(isOwnWithdrawal(N, { ...spec, destinationRecipient: other }, AGENT), false);
  assert.equal(isOwnWithdrawal(N, { ...spec, sourceDepositor: other }, AGENT), false);
  assert.equal(isOwnWithdrawal(N, { ...spec, destinationDomain: 0 }, AGENT), false);
  assert.equal(isOwnWithdrawal(NETWORKS.base, spec, AGENT), false);
  assert.equal(parseGatewayAttestation(`${REAL}00`), null); // hook data or a set
  assert.equal(parseGatewayAttestation(`0x1e12db71${REAL.slice(10)}`), null); // Circle's marker of an attestation set
  assert.equal(parseGatewayAttestation("0x"), null);
});

test("account API: amounts are read exactly, the fee is never above the limit, 4xx is a definite refusal and 5xx isn't", async () => {
  let answer: { status?: number; body: unknown } = { body: {} };
  const api = gatewayAccountApi(N, { fetch: (async () => new Response(JSON.stringify(answer.body), { status: answer.status ?? 200 })) as typeof fetch });
  answer = { body: { token: "USDC", balances: [{ domain: 0, depositor: AGENT, balance: "9" }, { domain: 6, depositor: AGENT.toLowerCase(), balance: "0.0240019" }] } };
  assert.equal(await api.balance(AGENT), 24_001n);
  // Payments received that Circle hasn't settled yet; an undocumented field, so anything unreadable there is 0 and the balance stands
  const row = { domain: 6, depositor: AGENT, balance: "0.5" };
  answer = { body: { balances: [{ ...row, pendingBatch: "0.116" }] } };
  assert.deepEqual(await api.holdings(AGENT), { balance: 500_000n, pending: 116_000n });
  for (const pendingBatch of [undefined, null, "-0.005", 5, ""]) {
    answer = { body: { balances: [{ ...row, pendingBatch }] } };
    assert.deepEqual(await api.holdings(AGENT), { balance: 500_000n, pending: 0n });
  }
  answer = { body: { balances: [] } };
  assert.equal(await api.balance(AGENT), 0n);
  assert.deepEqual(await api.holdings(AGENT), { balance: 0n, pending: 0n });
  answer = { body: { balances: [{ domain: 6, depositor: AGENT, balance: 5 }] } };
  await assert.rejects(api.balance(AGENT), /unexpected answer/);

  const spec = gatewayWithdrawalSpec(N, AGENT, 100_000n, `0x${"01".repeat(32)}`);
  answer = { body: [{ burnIntent: { maxFee: "11000", maxBlockHeight: "80421938", spec: { value: "1" } } }] };
  const intent = await api.quote(spec);
  assert.deepEqual(intent, { maxFee: 11_000n, maxBlockHeight: 80_421_938n, spec }); // our spec, not the one in the answer
  answer = { body: { attestation: REAL, signature: "0x11", fees: { total: "0.5" } } };
  assert.equal((await api.withdraw(intent, "0x22")).fee, 11_000n);
  answer = { status: 400, body: { message: "Insufficient balance" } };
  await assert.rejects(api.withdraw(intent, "0x22"), (e) => e instanceof GatewayRequestError);
  answer = { status: 502, body: {} };
  await assert.rejects(api.withdraw(intent, "0x22"), (e) => !(e instanceof GatewayRequestError));
});
