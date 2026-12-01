// EIP-7702: "upgrading" the user's normal account (EOA) to a smart wallet.
//
// The user signs an AUTHORIZATION: "Let my account's code be this contract." Anyone can send the transaction (type 0x04)
// containing this signature. Here the facilitator sends it, so the user needs no ETH.
// The address, balance and private key stay the same; the account just becomes able to run smart wallet code.
//
// For a real MetaMask user, MetaMask does this step in its own window (phase B);
// here we hold the test user's key, so we sign directly.

import type { Account, Chain, Hex, LocalAccount, PublicClient, Transport, WalletClient } from "viem";
import { STATELESS_7702_IMPL, delegatedImplementation } from "./env.ts";

export type UpgradeResult = { alreadyUpgraded: boolean; txHash?: Hex };

export async function upgradeTo7702(
  user: LocalAccount,
  publicClient: PublicClient<Transport, Chain>,
  relayer: WalletClient<Transport, Chain, Account>, // sends the transaction and pays the gas
): Promise<UpgradeResult> {
  const current = delegatedImplementation(await publicClient.getCode({ address: user.address }));
  if (current?.toLowerCase() === STATELESS_7702_IMPL.toLowerCase()) return { alreadyUpgraded: true };

  // The authorization is bound to the user's current nonce; since someone else sends the transaction, nonce +1 is NOT needed.
  const nonce = await publicClient.getTransactionCount({ address: user.address });
  const authorization = await user.signAuthorization!({
    chainId: relayer.chain.id,
    address: STATELESS_7702_IMPL,
    nonce,
  });

  const txHash = await relayer.sendTransaction({
    chain: relayer.chain,
    account: relayer.account,
    authorizationList: [authorization],
    to: user.address, // an empty call: the only purpose is to get the authorization written to the chain
    data: "0x",
  });
  const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
  if (receipt.status !== "success") throw new Error(`7702 upgrade failed: ${txHash}`);

  const after = delegatedImplementation(await publicClient.getCode({ address: user.address }));
  if (after?.toLowerCase() !== STATELESS_7702_IMPL.toLowerCase()) throw new Error("the upgrade transaction succeeded but the account code isn't what was expected");
  return { alreadyUpgraded: false, txHash };
}
