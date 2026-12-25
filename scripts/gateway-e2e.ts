// Circle Gateway live test (test network only): the seller side of gas-free tiny payments.
//
//   npm run gateway:e2e -- deposit 0.05     the test agent moves test USDC into its Circle Gateway balance (the facilitator's
//                                           test wallet pays the gas); usable after ~15 minutes
//   npm run gateway:e2e -- balance [wait]   what Circle says the agent and the seller have ("wait": until the agent has money)
//   npm run gateway:e2e -- pay [path]       buys from the running sample API with a Gateway payment, then repeats the same payment
//   npm run gateway:e2e -- withdraw 0.01    takes test USDC back out of the agent's Circle balance to its own wallet (what a seller
//                                           does with the money it earned); the facilitator's test wallet pays the gas
//
// For `pay`: FACILITATOR_GATEWAY=1 npm run facilitator, then SERVER_GATEWAY=1 npm run server.

import { createWalletClient, erc20Abi, formatUnits, maxUint256, pad, parseAbi, parseUnits, zeroAddress, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  HEADERS, NETWORK, USDC, authorizationTypes, chain, decodeHeader, encodeHeader, gatewayApi, gatewayDomain, isGatewayRequirement, network,
  publicClient, randomNonce, rpcTransport, usdcDomain, type PaymentRequired, type SettleResponse,
} from "@allotrxyz/shared";

if (!network.testnet || !network.gateway) throw new Error("this script only runs on a test network that Circle Gateway serves");
const gw = network.gateway;
const agent = privateKeyToAccount(process.env.AGENT_PRIVATE_KEY as Hex);
const seller = process.env.SELLER_ADDRESS as Address;
const API = process.env.SERVER_URL ?? `http://localhost:${process.env.SERVER_PORT ?? 4021}`;
const now = () => Math.floor(Date.now() / 1000);

async function balances(): Promise<{ agent: bigint; seller: bigint }> {
  const res = await fetch(`${gw.api}/v1/balances`, {
    method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(15_000),
    body: JSON.stringify({ token: "USDC", sources: [agent.address, seller].map((depositor) => ({ domain: gw.domain, depositor })) }),
  });
  if (!res.ok) throw new Error(`balances → HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const list = ((await res.json()) as { balances: { depositor: string; balance: string }[] }).balances;
  const of = (a: string) => parseUnits(list.find((b) => b.depositor.toLowerCase() === a.toLowerCase())?.balance ?? "0", 6);
  return { agent: of(agent.address), seller: of(seller) };
}
const show = (b: { agent: bigint; seller: bigint }) => console.log(`  Circle Gateway: agent ${formatUnits(b.agent, 6)} · seller ${formatUnits(b.seller, 6)} USDC`);

async function deposit(amount: string) {
  const value = parseUnits(amount, 6);
  const message = { from: agent.address, to: gw.wallet, value, validAfter: 0n, validBefore: BigInt(now() + 3600), nonce: randomNonce() };
  // USDC's receiveWithAuthorization: only the receiver (Circle's contract) can use this signature.
  const signature = await agent.signTypedData({
    domain: usdcDomain, types: { ReceiveWithAuthorization: authorizationTypes.TransferWithAuthorization }, primaryType: "ReceiveWithAuthorization", message,
  });
  const wallet = createWalletClient({ account: privateKeyToAccount(process.env.FACILITATOR_PRIVATE_KEY as Hex), chain, transport: rpcTransport() });
  const { request } = await publicClient.simulateContract({
    account: wallet.account, address: gw.wallet, functionName: "depositWithAuthorization",
    abi: parseAbi(["function depositWithAuthorization(address token, address from, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, bytes signature)"]),
    args: [USDC.address, message.from, value, message.validAfter, message.validBefore, message.nonce, signature],
  });
  const hash = await wallet.writeContract(request);
  const r = await publicClient.waitForTransactionReceipt({ hash });
  console.log(`  ${amount} USDC → Circle Gateway: ${r.status}, ${r.gasUsed} gas\n  ${hash}`);
}

async function pay(path: string) {
  const before = await balances();
  show(before);
  const url = `${API}${path}`;
  const first = await fetch(url);
  const offers = decodeHeader<PaymentRequired>(first.headers.get(HEADERS.paymentRequired) ?? "").accepts;
  const offer = offers.find(isGatewayRequirement);
  console.log(`  ${first.status}, ${offers.length} offers: ${offers.map((o) => `${o.extra?.name} ${formatUnits(BigInt(o.amount), 6)}`).join(" · ")}`);
  if (!offer) throw new Error("no Gateway offer (is SERVER_GATEWAY=1 set?)");
  const authorization = {
    from: agent.address, to: offer.payTo, value: offer.amount, validAfter: "0", validBefore: String(now() + offer.maxTimeoutSeconds), nonce: randomNonce(),
  };
  const signature = await agent.signTypedData({
    domain: gatewayDomain(network), types: authorizationTypes, primaryType: "TransferWithAuthorization",
    message: { from: agent.address, to: offer.payTo as Address, value: BigInt(offer.amount), validAfter: 0n, validBefore: BigInt(authorization.validBefore), nonce: authorization.nonce },
  });
  const headers = { [HEADERS.paymentSignature]: encodeHeader({ x402Version: 2, accepted: offer, payload: { signature, authorization } }) };
  const buy = async () => {
    const t = Date.now();
    const res = await fetch(url, { headers });
    const receipt = res.headers.get(HEADERS.paymentResponse);
    return { status: res.status, ms: Date.now() - t, body: (await res.text()).slice(0, 160), receipt: receipt ? decodeHeader<SettleResponse>(receipt) : undefined };
  };
  const paid = await buy();
  console.log(`  paid: HTTP ${paid.status} in ${paid.ms} ms · ${paid.body}\n  receipt: ${paid.receipt?.transaction ?? "none"} ${paid.receipt?.errorReason ?? ""}`);
  const again = await buy();
  console.log(`  same payment again: HTTP ${again.status} · ${again.receipt?.errorReason ?? again.body}`);
  const t = await gatewayApi(gw.api).transferByNonce(NETWORK, agent.address, authorization.nonce);
  console.log(`  Circle's record: ${t ? `${t.id} ${t.status}, ${formatUnits(BigInt(t.amount), 6)} USDC` : "none"}`);
  show(await balances());
  if (paid.status !== 200 || again.status === 200 || !t || t.id !== paid.receipt?.transaction) process.exitCode = 1;
}

// Circle's "BurnIntent": the depositor allows Circle to take `value` + at most `maxFee` from its balance and have `value` minted
// (paid out) to the recipient. Circle answers with an attestation that anyone may hand to its GatewayMinter contract.
const burnTypes = {
  TransferSpec: [
    ["version", "uint32"], ["sourceDomain", "uint32"], ["destinationDomain", "uint32"], ["sourceContract", "bytes32"], ["destinationContract", "bytes32"],
    ["sourceToken", "bytes32"], ["destinationToken", "bytes32"], ["sourceDepositor", "bytes32"], ["destinationRecipient", "bytes32"],
    ["sourceSigner", "bytes32"], ["destinationCaller", "bytes32"], ["value", "uint256"], ["salt", "bytes32"], ["hookData", "bytes"],
  ].map(([name, type]) => ({ name: name!, type: type! })),
  BurnIntent: [{ name: "maxBlockHeight", type: "uint256" }, { name: "maxFee", type: "uint256" }, { name: "spec", type: "TransferSpec" }],
};

async function withdraw(amount: string) {
  const b32 = (a: string) => pad(a.toLowerCase() as Hex, { size: 32 });
  const spec = {
    version: 1, sourceDomain: gw.domain, destinationDomain: gw.domain, sourceContract: b32(gw.wallet), destinationContract: b32(gw.minter),
    sourceToken: b32(USDC.address), destinationToken: b32(USDC.address), sourceDepositor: b32(agent.address), destinationRecipient: b32(agent.address),
    sourceSigner: b32(agent.address), destinationCaller: b32(zeroAddress), value: parseUnits(amount, 6), salt: randomNonce(), hookData: "0x" as Hex,
  };
  const post = async (path: string, body: unknown) => {
    const res = await fetch(`${gw.api}${path}`, {
      method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(30_000),
      body: JSON.stringify(body, (_, v) => (typeof v === "bigint" ? v.toString() : v)),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${path} → HTTP ${res.status}: ${text.slice(0, 300)}`);
    return JSON.parse(text);
  };
  const estimate = (await post("/v1/estimate", [{ spec }])) as { body?: { burnIntent: { maxFee: string } }[] } | { burnIntent: { maxFee: string } }[];
  const maxFee = BigInt((Array.isArray(estimate) ? estimate : estimate.body)![0]!.burnIntent.maxFee);
  if (maxFee > 20_000n) throw new Error(`Circle asks for up to ${formatUnits(maxFee, 6)} USDC, more than this test allows`);
  const burnIntent = { maxBlockHeight: maxUint256, maxFee, spec };
  const signature = await agent.signTypedData({ domain: { name: "GatewayWallet", version: "1" }, types: burnTypes, primaryType: "BurnIntent", message: burnIntent });
  const before = await balances();
  const wallet0 = await publicClient.readContract({ address: USDC.address, abi: erc20Abi, functionName: "balanceOf", args: [agent.address] });
  const t = (await post("/v1/transfer", [{ burnIntent, signature }])) as { attestation: Hex; signature: Hex };
  const wallet = createWalletClient({ account: privateKeyToAccount(process.env.FACILITATOR_PRIVATE_KEY as Hex), chain, transport: rpcTransport() });
  const { request } = await publicClient.simulateContract({
    account: wallet.account, address: gw.minter, functionName: "gatewayMint",
    abi: parseAbi(["function gatewayMint(bytes attestationPayload, bytes signature)"]), args: [t.attestation, t.signature],
  });
  const hash = await wallet.writeContract(request);
  const r = await publicClient.waitForTransactionReceipt({ hash });
  const wallet1 = await publicClient.readContract({ address: USDC.address, abi: erc20Abi, functionName: "balanceOf", args: [agent.address], blockNumber: r.blockNumber });
  const after = await balances();
  console.log(`  withdrawn: ${r.status}, ${r.gasUsed} gas, wallet +${formatUnits(wallet1 - wallet0, 6)} USDC (fee limit ${formatUnits(maxFee, 6)})\n  ${hash}`);
  console.log(`  taken from the Circle balance: ${formatUnits(before.agent - after.agent, 6)} USDC`);
}

const [cmd, arg] = process.argv.slice(2);
if (cmd === "deposit") await deposit(arg ?? "0.05");
else if (cmd === "withdraw") await withdraw(arg ?? "0.01");
else if (cmd === "balance") {
  let b = await balances();
  for (let i = 0; arg === "wait" && b.agent === 0n && i < 90; i++) {
    await new Promise((r) => setTimeout(r, 20_000));
    b = await balances().catch(() => b);
  }
  show(b);
} else if (cmd === "pay") await pay(arg ?? "/api/joke");
else console.log("usage: npm run gateway:e2e -- deposit <amount> | balance [wait] | pay [path] | withdraw <amount>");
