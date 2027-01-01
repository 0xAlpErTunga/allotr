# Selflatch

by [Allotr](https://allotr.xyz)

For services that hold the keys of hot wallets: agent wallets, payout wallets, till wallets. Selflatch writes down every payment your keys sign: for whom, how much, under which number. When the token leaves one of those wallets and that isn't in the list, somebody else has the key. Then it latches: nothing more is signed, your recovery runs, and everything stays shut until a person opens it again.

> [!WARNING]
> **You use this at your own risk.** Selflatch notices a theft after the first transfer. It doesn't prevent one, and it can't promise to notice every one: read [what it can't see](#what-it-cant-see). It can also stop your service by mistake if something signs without it. How you set it up, what your recovery does and how you keep your keys is your responsibility. Try all of it on a test network first, with a theft you stage yourself. There is no warranty and no liability for losses, as the [license](LICENSE) says in sections 7 and 8.

## Why a list and not a limit

Most monitoring asks whether a transfer looks unusual. You choose a threshold, and a careful thief stays below it. Here there is nothing to choose: the key and the list are in the same hands, so a transfer that isn't in the list wasn't yours. One that moves 0.000001 USDC counts as much as one that empties the wallet.

It works the other way round too. What an outsider can cause without a key, such as empty transfers or approvals of nothing that name your wallets, stops nothing: otherwise anybody could shut you down. One node that says something wrong doesn't either, as long as you give it a second one of another provider. Without a second node the first is believed alone.

## Install

```bash
npm install selflatch viem
```

Node 22.13 or newer, ES modules.

## Use

```ts
import { createPublicClient, createWalletClient, erc20Abi, getAddress, http, parseAbi, toHex, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { createSelflatch } from "selflatch";
import { openStore } from "selflatch/sqlite";

const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const agent = privateKeyToAccount(process.env.AGENT_KEY as Hex);
const COLD = getAddress(process.env.COLD_WALLET!); // throws now, not at the theft
// Another wallet, with a little ETH: it sends the recovery, because x402 wallets hold no ETH themselves
const sender = createWalletClient({ account: privateKeyToAccount(process.env.SENDER_KEY as Hex), chain: base, transport: http(process.env.RPC_URL) });
const client = createPublicClient({ chain: base, transport: http(process.env.RPC_URL) });

const selflatch = createSelflatch({
  client,
  second: createPublicClient({ chain: base, transport: http(process.env.SECOND_RPC_URL) }), // another provider
  token: { address: USDC },
  wallets: () => [{ address: agent.address, name: "agent 1" }], // or from your database; asked again every round
  ...openStore("/data/selflatch.db"), // the folder has to exist, on a disk that survives a restart
  file: "/data/latch.json",
  live: process.env.WS_RPC_URL, // wss://…, optional: notices within about a second instead of two minutes
  recover: async () => {
    // Runs after everything has stopped, again every two minutes until it doesn't throw, and then every ten minutes
    // while it stays shut, because money can still come in
    const value = await client.readContract({ address: USDC, abi: erc20Abi, functionName: "balanceOf", args: [agent.address] });
    if (!value) return;
    const message = { from: agent.address, to: COLD, value, validAfter: 0n, validBefore: BigInt(Math.floor(Date.now() / 1000) + 600), nonce: toHex(crypto.getRandomValues(new Uint8Array(32))) };
    const signature = await selflatch.signer(agent, { whileShut: true }).signTypedData({
      domain: { name: "USD Coin", version: "2", chainId: base.id, verifyingContract: USDC }, primaryType: "TransferWithAuthorization", message,
      types: { TransferWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] },
    });
    const hash = await sender.writeContract({
      address: USDC, abi: parseAbi(["function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, bytes signature)"]),
      functionName: "transferWithAuthorization", args: [message.from, message.to, message.value, message.validAfter, message.validBefore, message.nonce, signature],
    });
    const { status } = await client.waitForTransactionReceipt({ hash, timeout: 60_000 });
    if (status !== "success") throw new Error("the transfer failed");
  },
  tell: (t) => console.error(t), // send "latched", "recover-failed", "blind" and "doubt" to a phone
});
selflatch.start(); // creating it has already tried whether the latch can be written

// From now on the key is used through this signer only
const signer = selflatch.signer(agent);
```

`signer` is an ordinary viem account. Use it wherever the key was used before: `signTypedData` (x402 and other EIP-3009 payments) and `signTransaction` are written down before anybody gets the signature, and throw `Latched` while it is shut. What the list can't hold isn't signed at all: Permit2, an EIP-2612 permit of the token, bare hashes, EIP-7702. So of x402 it pays the `exact` scheme with EIP-3009, which is how USDC is paid; a seller who asks for Permit2 gets an error. Before you take money in or start work that will cost some, call `selflatch.assertOpen()`.

**Everything that signs with these keys has to go through it.** A script, an old server or a wallet app using the same key isn't in the list, so it counts as a theft. That is the point, and it is the most likely false alarm.

### Opening again

`selflatch.open("your name", "what was done")`, and only once the keys have been replaced. With the old ones the thief goes on where they stopped. Nothing opens by itself: not a restart, and not removing the file either. From a shell, while the service runs: a small script that calls `createSelflatch` with the same options and then `open()`, without `start()`.

### Other services on the same machine

They look at the same file by themselves, so they stop even if the watching process has died:

```ts
import { AREAS, latchReader } from "selflatch/latch";

const latch = latchReader("/data/latch.json", AREAS); // the whole path: a file that isn't there counts as open
if (latch.stopped("all")) throw new Error("paused");
```

Leave open what gets people out: taking their money back and revoking permissions shouldn't ask the latch.

## What it does

1. **Every two minutes** it reads everything that left your wallets since the last time, in order: transfers, used EIP-3009 authorizations and approvals. After a pause or a restart it goes on where it was. If somebody floods the chain with empty transfers that name your wallets, it reads what needs a key first and the rest over the next rounds; the worst of it may be given up, and it says so (`noise`).
2. **If you give it `live`,** a node announces such a transaction at once. An announcement is only a reason to look; the search finds what was never announced, and says that the line is deaf.
3. **Before it latches** it reads the transaction itself and decides once more by what the `second` node has of it. If that node can't be asked, it waits a few minutes and then latches all the same. If it sees nothing wrong, nothing stops and you are told (`doubt`): look at it, it may be a theft the second node doesn't know yet. A `second` from the same provider is worth little.
4. **It latches, then tells, then recovers.** If the recovery fails it is tried again, also after a restart, and after ten times a person is called. Afterwards it runs again every ten minutes while everything stays shut. A transaction that hangs because its fee is too low holds back the sender's next ones: look at that when it fails.

## What it can't see

- **Whoever uses your service as somebody else.** If a thief signs in as your user and your service signs for them, the transfer is in the list.
- **A thief on the server itself.** They can stop the process, or write to the list. Keep the keys in another process or a signing service if you can, and watch from outside that this one is alive (`selflatch.status()`).
- **The first minutes.** What happened before the start, or within about 20 minutes after a longer pause, is told but latches nothing, because something may have been signed without the list.
- **Other tokens and ETH.** One instance watches one token on one chain. Run one for each. Native coins leave no event and aren't watched.
- **What a key can move without holding it.** If a contract lets your key take other people's money, such as a spending permission your users gave it, with a fee that goes to an address the key may name, a thief can use that and nothing leaves your wallet. List everything each key can sign. What a contract reports can be watched too: as `WalletGroup.logs` with the parts below, or with your own `proof()`.
- **Permissions given to others.** An approval your wallet didn't send itself counts as a theft. So does money that a contract you approved takes later in somebody else's transaction: name where it may go in the wallet's `to`, and set `approvals: true` if your token reports the rest of an approval each time it is used.
- **Fee-on-transfer tokens.** A signed payment has to arrive in full, or it looks like another one.
- **Smart accounts.** It is for ordinary wallets (EOAs). Signing for EIP-7702 delegation and bare hashes is refused, because the list couldn't cover what follows from it.

## Limits

How long it waits and how much it reads in one round are in `EXAMPLE_LIMITS`. Set your own with `limits` and keep them to yourself: whoever knows them knows how long they have. `quiet` must be longer than your longest signature is valid.

## The parts

`createSelflatch` is for one process with one token. Allotr runs the parts underneath on their own, with its own emails, several kinds of wallets and a contract's permissions as one more thing only a key can do: `WalletWatch` (the search and the decision), `LiveWatch` (the line to the node), `viemMoneyLogs` and `strangers` (reading the chain), `noted` (the signer), and `latchReader`/`changeLatch` with areas of your own. How that looks: [`apps/mcp/src/guard.ts`](https://github.com/0xAlpErTunga/allotr/blob/main/apps/mcp/src/guard.ts).

`Ledger` and `State` are small interfaces if you don't want SQLite. `signed` and `sent` must be on the disk when they return: a list that loses its last entry in a power cut turns your own payment into a theft.

## Updates

Selflatch is still being developed: a new version can change how it behaves, how it is set up and what it counts as a theft. Before version 1.0 that can happen in any version, so pin the exact one you have tried. Read the [release notes](https://github.com/0xAlpErTunga/allotr/releases) before you upgrade, and stage a theft on a test network again afterwards. An upgrade never opens a shut latch.

Security fixes are announced as [security advisories on GitHub](https://github.com/0xAlpErTunga/allotr/security/advisories). Choose Watch, Custom, Security alerts there and GitHub tells you. Nothing updates by itself: until you install the fixed version, you run the old one.

## If you use it

Please say so: "Selflatch by Allotr" in your docs or on your security page is enough. You don't have to, but it helps others find it. There's a badge if you like:

[![Uses Selflatch, by Allotr](https://raw.githubusercontent.com/0xAlpErTunga/allotr/main/packages/selflatch/badge/uses-selflatch-dark.svg)](https://github.com/0xAlpErTunga/allotr/tree/main/packages/selflatch)

```md
[![Uses Selflatch, by Allotr](https://raw.githubusercontent.com/0xAlpErTunga/allotr/main/packages/selflatch/badge/uses-selflatch-dark.svg)](https://github.com/0xAlpErTunga/allotr/tree/main/packages/selflatch)
```

For light pages: `uses-selflatch-light.svg`. Please don't write "secured by" or "protected by Selflatch": it can't promise that.

If you pass the code on, changed or not, the license asks you to keep the copyright notices and the [NOTICE](NOTICE) file. It doesn't include the right to use the names Selflatch and Allotr as your own.

## Links

- Source and issues: https://github.com/0xAlpErTunga/allotr
- Security reports, not as a public issue please: security@allotr.xyz

Apache-2.0.
