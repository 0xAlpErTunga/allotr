// Compares every entry of the network registry (packages/shared/src/networks.ts) with the chain itself:
//   - the RPC's chain id matches the entry
//   - USDC's name/version (its EIP-712 domain), symbol and decimals match what the contract returns
//   - the SpendController address (if set) has contract code
//   - for Solana: the RPC's genesis hash, and USDC's mint (classic token program, decimals)
// Read-only, uses each network's public RPC; no keys, no transactions.
// Run: npm run network:check [-- base-sepolia base solana-devnet solana]
import { createPublicClient, http, parseAbi, type Address } from "viem";
import { NETWORKS, SVM_NETWORKS, SVM_NETWORK_KEYS, networkByKey, svmNetworkByKey, type NetworkInfo, type SvmNetworkInfo } from "@allotrxyz/shared";
import { TOKEN_PROGRAM, createSvmRpc } from "@allotrxyz/svm";

const tokenAbi = parseAbi([
  "function name() view returns (string)",
  "function version() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
]);

async function check(n: NetworkInfo): Promise<string[]> {
  const client = createPublicClient({ chain: n.chain, transport: http(n.publicRpc, { timeout: 15_000 }) });
  const problems: string[] = [];
  const chainId = await client.getChainId();
  if (chainId !== n.chain.id) problems.push(`chain id ${chainId}, expected ${n.chain.id}`);
  if (n.caip2 !== `eip155:${n.chain.id}`) problems.push(`caip2 ${n.caip2} doesn't match the chain id`);
  const read = <T>(functionName: "name" | "version" | "symbol" | "decimals") =>
    client.readContract({ address: n.usdc.address, abi: tokenAbi, functionName }) as Promise<T>;
  const [name, version, symbol, decimals] = await Promise.all([read<string>("name"), read<string>("version"), read<string>("symbol"), read<number>("decimals")]);
  if (name !== n.usdc.eip712.name) problems.push(`USDC name "${name}", registry says "${n.usdc.eip712.name}"`);
  if (version !== n.usdc.eip712.version) problems.push(`USDC version "${version}", registry says "${n.usdc.eip712.version}"`);
  if (symbol !== n.usdc.symbol) problems.push(`USDC symbol "${symbol}", registry says "${n.usdc.symbol}"`);
  if (Number(decimals) !== n.usdc.decimals) problems.push(`USDC decimals ${decimals}, registry says ${n.usdc.decimals}`);
  if (n.spendController) {
    const code = await client.getCode({ address: n.spendController.address as Address });
    if (!code || code === "0x") problems.push(`no contract code at SpendController ${n.spendController.address}`);
  }
  if (n.sanctionsList) {
    // An address on the US list since 2022 must answer true, a fresh one false; otherwise it isn't the list we think it is.
    const ask = (a: Address) => client.readContract({ address: n.sanctionsList!, abi: parseAbi(["function isSanctioned(address) view returns (bool)"]), functionName: "isSanctioned", args: [a] }).catch(() => null);
    if ((await ask("0x098B716B8Aaf21512996dC57EB0615e2383E2f96")) !== true || (await ask("0x00000000000000000000000000000000000000AA")) !== false)
      problems.push(`the sanctions list ${n.sanctionsList} doesn't answer as expected`);
  }
  if (n.swap) {
    // The router must be for this chain's WETH, and the pool must exist and hold a useful amount
    const { router, weth, fee } = n.swap;
    const read = (address: Address, sig: string, args: unknown[] = []) =>
      client.readContract({ address, abi: parseAbi([`function ${sig}`] as string[]), functionName: sig.split("(")[0]!, args } as Parameters<typeof client.readContract>[0]).catch(() => null);
    if (String(await read(router, "WETH9() view returns (address)")).toLowerCase() !== weth.toLowerCase()) problems.push(`the swap router ${router} doesn't answer with ${weth}`);
    const factory = (await read(router, "factory() view returns (address)")) as Address | null;
    const pool = factory && ((await read(factory, "getPool(address,address,uint24) view returns (address)", [n.usdc.address, weth, fee])) as Address | null);
    const held = pool && ((await read(n.usdc.address, "balanceOf(address) view returns (uint256)", [pool])) as bigint | null);
    if (!held || held < 100_000_000_000n) problems.push(`the USDC/WETH pool with fee ${fee} doesn't exist or holds less than 100,000 USDC`);
  }
  if (n.gateway) {
    // Circle says which contracts serve this chain; both must have code here.
    const res = await fetch(`${n.gateway.api}/v1/info`, { signal: AbortSignal.timeout(15_000) });
    const info = (await res.json()) as { domains?: { domain: number; network: string; walletContract?: { address: string }; minterContract?: { address: string } }[] };
    const d = info.domains?.find((x) => x.domain === n.gateway!.domain);
    if (!d) problems.push(`Circle Gateway lists no domain ${n.gateway.domain}`);
    else {
      if (d.walletContract?.address.toLowerCase() !== n.gateway.wallet.toLowerCase()) problems.push(`Gateway wallet ${d.walletContract?.address}, registry says ${n.gateway.wallet}`);
      if (d.minterContract?.address.toLowerCase() !== n.gateway.minter.toLowerCase()) problems.push(`Gateway minter ${d.minterContract?.address}, registry says ${n.gateway.minter}`);
    }
    for (const a of [n.gateway.wallet, n.gateway.minter]) {
      const code = await client.getCode({ address: a });
      if (!code || code === "0x") problems.push(`no contract code at Gateway ${a}`);
    }
  }
  return problems;
}

async function checkSvm(n: SvmNetworkInfo): Promise<string[]> {
  const problems: string[] = [];
  if (n.caip2 !== `solana:${n.genesisHash.slice(0, 32)}`) problems.push(`caip2 ${n.caip2} doesn't match the genesis hash`);
  // Refuses to answer at all if the node's own genesis hash isn't the registry's.
  const mint = await createSvmRpc({ urls: [n.publicRpc], genesisHash: n.genesisHash, timeoutMs: 15_000 }).mint(n.usdc.mint);
  if (!mint) return [...problems, `no account at the USDC mint ${n.usdc.mint}`];
  if (mint.program !== TOKEN_PROGRAM) problems.push(`the USDC mint belongs to ${mint.program}, expected the classic token program`);
  if (mint.decimals !== n.usdc.decimals) problems.push(`USDC decimals ${mint.decimals}, registry says ${n.usdc.decimals}`);
  return problems;
}

const isSvm = (k: string) => (SVM_NETWORK_KEYS as readonly string[]).includes(k);
const keys = process.argv.slice(2);
const list = keys.length ? keys.filter((k) => !isSvm(k)).map(networkByKey) : Object.values(NETWORKS);
const svmList = keys.length ? keys.filter(isSvm).map(svmNetworkByKey) : Object.values(SVM_NETWORKS);
let failed = false;
for (const n of list) {
  try {
    const problems = await check(n);
    if (problems.length) {
      failed = true;
      console.log(`✗ ${n.key}: ${problems.join("; ")}`);
    } else {
      console.log(`✓ ${n.key} (${n.caip2}): USDC "${n.usdc.eip712.name}" v${n.usdc.eip712.version}${n.spendController ? ", SpendController has code" : ", no SpendController yet"}`);
    }
  } catch (e) {
    failed = true;
    console.log(`✗ ${n.key}: ${(e as Error).message.split("\n")[0]}`);
  }
}
for (const n of svmList) {
  try {
    const problems = await checkSvm(n);
    failed ||= problems.length > 0;
    console.log(problems.length ? `✗ ${n.key}: ${problems.join("; ")}` : `✓ ${n.key} (${n.caip2}): genesis hash, USDC mint of the classic token program with ${n.usdc.decimals} decimals`);
  } catch (e) {
    failed = true;
    console.log(`✗ ${n.key}: ${(e as Error).message.split("\n")[0]}`);
  }
}
process.exit(failed ? 1 : 0);
