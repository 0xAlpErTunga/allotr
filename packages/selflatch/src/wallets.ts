// What the chain says about the wallets themselves, without going through what happened to them. Three things nobody can change without the key:
//
//   code     an ordinary wallet has none. Since EIP-7702 its key can sign it over to a contract, which then does with it what it likes
//   number   how many transactions the key has signed here (the account's nonce): like the counter in a bank card's chip, it only goes up
//   balance  falls by what left, and by nothing else
//
// The first and the third come for 200 wallets in one request; the second is asked for one by one.

import { numberToHex, type Address, type Hex } from "viem";
import type { Node } from "./chain.ts";

/** `code`: its size. `token`: undefined if the token doesn't answer. */
export type WalletPage = { code: number; native: bigint; token: bigint | undefined };
export type WalletPages = {
  /** As of this block, in the order asked. */
  read(wallets: readonly Address[], block: bigint): Promise<WalletPage[]>;
  /** undefined where the node didn't say. Throws if it said nothing at all. */
  numbers(wallets: readonly Address[], block: bigint): Promise<(number | undefined)[]>;
  /** The contract the wallet was signed over to, if it is that. */
  signedOverTo(wallet: Address, block: bigint): Promise<Address | undefined>;
};

// A program run once inside eth_call, never deployed. After it: the token, then the wallets, 32 bytes each. It gives back 96 bytes for each.
//   20 @wallets 40 CODECOPY  70a08231 e0 SHL 00 MSTORE  80 @wallets+32                the token, balanceOf's selector, where to write, where to read
//   loop: CODESIZE DUP2 LT ISZERO @end JUMPI  20 DUP2 04 CODECOPY  04 MLOAD           the next wallet
//   DUP1 EXTCODESIZE DUP4 MSTORE  DUP1 BALANCE DUP4 20 ADD MSTORE  POP                its code's size, its native coin
//   00 NOT 60 MSTORE  20 60 24 00 40 MLOAD GAS STATICCALL  ISZERO 00 SUB 60 MLOAD OR  the token's balanceOf; all ones when it fails
//   DUP3 40 ADD MSTORE  20 ADD SWAP1 60 ADD SWAP1 @loop JUMP
//   end: POP 80 SWAP1 SUB 80 RETURN
const PROGRAM = "0x602060676040396370a0823160e01b600052608060875b38811015605e57602081600439600451803b8352803183602001525060001960605260206060602460006040515afa1560000360605117826040015260200190606001906016565b50608090036080f3";
const PER_CALL = 200; // what a call like this gives back may be 24 KB
const AT_ONCE = 10; // questions at a time: some nodes take no more in one go
const NONE = 2n ** 256n - 1n;
const word = (a: string) => a.slice(2).toLowerCase().padStart(64, "0");

export function viemWallets(node: Pick<Node, "request">, token: Address): WalletPages {
  const ask = <T>(method: string, params: unknown[]) => node.request({ method, params } as never) as Promise<T>;
  return {
    async read(wallets, block) {
      const out: WalletPage[] = [];
      for (let i = 0; i < wallets.length; i += PER_CALL) {
        const part = wallets.slice(i, i + PER_CALL);
        const r = await ask<Hex>("eth_call", [{ data: PROGRAM + word(token) + part.map(word).join("") }, numberToHex(block)]);
        if (typeof r !== "string" || r.length !== 2 + part.length * 192) throw new Error("the node didn't say how the wallets stand");
        for (let j = 0; j < part.length; j++) {
          const [code, native, balance] = [0, 1, 2].map((k) => BigInt(`0x${r.slice(2 + j * 192 + k * 64, 2 + j * 192 + (k + 1) * 64)}`)) as [bigint, bigint, bigint];
          out.push({ code: Number(code), native, token: balance === NONE ? undefined : balance });
        }
      }
      return out;
    },
    async numbers(wallets, block) {
      const out: (number | undefined)[] = [];
      let failed: unknown;
      for (let i = 0; i < wallets.length; i += AT_ONCE) out.push(...(await Promise.all(wallets.slice(i, i + AT_ONCE).map(async (w) => {
        try {
          const n = await ask<Hex>("eth_getTransactionCount", [w, numberToHex(block)]);
          if (!/^0x[0-9a-f]{1,12}$/i.test(n)) throw new Error("the node didn't say how many transactions a wallet has signed"); // never to be taken for 0
          return Number(n);
        } catch (e) {
          return void (failed = e);
        }
      }))));
      if (wallets.length && out.every((n) => n === undefined)) throw failed;
      return out;
    },
    async signedOverTo(wallet, block) {
      const code = await ask<Hex>("eth_getCode", [wallet, numberToHex(block)]);
      return /^0xef0100[0-9a-f]{40}$/i.test(code) ? `0x${code.slice(8)}` : undefined;
    },
  };
}
