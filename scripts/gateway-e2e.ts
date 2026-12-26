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

import { createWalletClient, erc20Abi, formatUnits, parseUnits, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  GATEWAY_BURN_DOMAIN, HEADERS, NETWORK, USDC, authorizationTypes, chain, decodeHeader, encodeHeader, gatewayAccountApi, gatewayApi, gatewayBurnTypes,
  gatewayDepositTypedData, gatewayDomain, gatewayMinterAbi, gatewaySpecHash, gatewayWalletAbi, gatewayWithdrawalSpec, isGatewayRequirement, isOwnWithdrawal, network,
  parseGatewayAttestation, publicClient, randomNonce, rpcTransport, type PaymentRequired, type SettleResponse,
} from "@allotrxyz/shared";

if (!network.testnet || !network.gateway) throw new Error("this script only runs on a test network that Circle Gateway serves");
const gw = network.gateway;
const agent = privateKeyToAccount(process.env.AGENT_PRIVATE_KEY as Hex);
const seller = process.env.SELLER_ADDRESS as Address;
const API = process.env.SERVER_URL ?? `http://localhost:${process.env.SERVER_PORT ?? 4021}`;
const now = () => Math.floor(Date.now() / 1000);

const circle = gatewayAccountApi(network);
async function balances(): Promise<{ agent: bigint; seller: bigint }> {
  const [a, b] = await Promise.all([circle.balance(agent.address), circle.balance(seller)]);
  return { agent: a, seller: b };
}
const show = (b: { agent: bigint; seller: bigint }) => console.log(`  Circle Gateway: agent ${formatUnits(b.agent, 6)} · seller ${formatUnits(b.seller, 6)} USDC`);

async function deposit(amount: string) {
  const value = parseUnits(amount, 6);
  // USDC's receiveWithAuthorization: only the receiver (Circle's contract) can use this signature.
  const td = gatewayDepositTypedData(network, { from: agent.address, value, validBefore: BigInt(now() + 3600), nonce: randomNonce() });
  const { message } = td;
  const signature = await agent.signTypedData(td);
  const wallet = createWalletClient({ account: privateKeyToAccount(process.env.FACILITATOR_PRIVATE_KEY as Hex), chain, transport: rpcTransport() });
  const { request } = await publicClient.simulateContract({
    account: wallet.account, address: gw.wallet, functionName: "depositWithAuthorization",
    abi: gatewayWalletAbi,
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

// The depositor signs a "burn intent": Circle takes `value` + at most `maxFee` from its balance and answers with an attestation that
// anyone may hand to its GatewayMinter contract, which pays `value` out.
async function withdraw(amount: string) {
  const spec = gatewayWithdrawalSpec(network, agent.address, parseUnits(amount, 6), randomNonce());
  const intent = await circle.quote(spec);
  if (intent.maxFee > 20_000n) throw new Error(`Circle asks for up to ${formatUnits(intent.maxFee, 6)} USDC, more than this test allows`);
  const signature = await agent.signTypedData({ domain: GATEWAY_BURN_DOMAIN, types: gatewayBurnTypes, primaryType: "BurnIntent", message: intent });
  const before = await balances();
  const wallet0 = await publicClient.readContract({ address: USDC.address, abi: erc20Abi, functionName: "balanceOf", args: [agent.address] });
  const t = await circle.withdraw(intent, signature);
  const read = parseGatewayAttestation(t.attestation);
  if (!read || !isOwnWithdrawal(network, read.spec, agent.address)) throw new Error("the attestation isn't the withdrawal we asked for");
  const wallet = createWalletClient({ account: privateKeyToAccount(process.env.FACILITATOR_PRIVATE_KEY as Hex), chain, transport: rpcTransport() });
  const { request } = await publicClient.simulateContract({
    account: wallet.account, address: gw.minter, functionName: "gatewayMint",
    abi: gatewayMinterAbi, args: [t.attestation, t.signature],
  });
  const hash = await wallet.writeContract(request);
  const r = await publicClient.waitForTransactionReceipt({ hash });
  const wallet1 = await publicClient.readContract({ address: USDC.address, abi: erc20Abi, functionName: "balanceOf", args: [agent.address], blockNumber: r.blockNumber });
  const used = await publicClient.readContract({ address: gw.minter, abi: gatewayMinterAbi, functionName: "isTransferSpecHashUsed", args: [gatewaySpecHash(spec)], blockNumber: r.blockNumber });
  if (!used) throw new Error("the withdrawal's id isn't marked as used on-chain");
  const after = await balances();
  console.log(`  withdrawn: ${r.status}, ${r.gasUsed} gas, wallet +${formatUnits(wallet1 - wallet0, 6)} USDC (Circle's fee ${formatUnits(t.fee, 6)}, limit ${formatUnits(intent.maxFee, 6)})\n  ${hash}`);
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
