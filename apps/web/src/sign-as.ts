// Signing typed data with a SPECIFIC account (a linked wallet, a payTo address), not just the wallet's "current" one.
//
// Selecting an account inside the wallet isn't enough: a site only sees the accounts the wallet has connected to it. If none of
// those is acceptable, the wallet's account picker is opened (wallet_requestPermissions) so the user can tick the right account,
// then the signature is requested from that account explicitly.

import { useCallback } from "react";
import { createWalletClient, custom, getAddress, type Address, type EIP1193Provider, type Hex, type TypedDataDefinition } from "viem";
import { useConnect, useConnection, useDisconnect, useSwitchChain } from "wagmi";
import { dict } from "./i18n/index.ts";

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/**
 * Opens the wallet's account picker for this site. Selecting another account inside the wallet doesn't change what the site
 * sees until that account is connected to it, so "switch in your wallet" alone often does nothing. A wallet without a picker
 * (Base Account) is disconnected and connected again instead. Closing the picker keeps the current account.
 */
export function useChangeWallet() {
  const { connector } = useConnection();
  const { mutateAsync: connect } = useConnect();
  const { mutateAsync: disconnect } = useDisconnect();
  return useCallback(async () => {
    if (!connector) return;
    const provider = (await connector.getProvider()) as EIP1193Provider;
    try {
      await provider.request({ method: "wallet_requestPermissions", params: [{ eth_accounts: {} }] });
    } catch (e) {
      const code = (e as { code?: number }).code;
      if (code === 4001) return; // closed by the user
      if (code === -32002) throw e; // a picker is already open in the wallet
      await disconnect();
      await connect({ connector });
    }
  }, [connector, connect, disconnect]);
}

export function useSignAs() {
  const { address, addresses, chainId, connector } = useConnection();
  const { switchChainAsync } = useSwitchChain();

  return useCallback(
    async (
      accept: (a: Address) => boolean,
      typedData: TypedDataDefinition,
      o: { chainId: number; notFound: string; expected?: readonly Address[] },
    ): Promise<{ signer: Address; signature: Hex }> => {
      if (!connector) throw new Error(dict().common.connectFirst);
      const provider = (await connector.getProvider()) as EIP1193Provider;
      // the current account first, then the other connected ones
      const known = [...(address ? [address] : []), ...(addresses ?? [])];
      let signer = known.find(accept);
      let accounts: Address[] = known;
      let pickerError = "";
      if (!signer) {
        await provider.request({ method: "wallet_requestPermissions", params: [{ eth_accounts: {} }] }).catch((e: Error) => {
          pickerError = e.message.split("\n")[0]!.slice(0, 120);
        });
        accounts = ((await provider.request({ method: "eth_accounts" })) as string[]).map((a) => getAddress(a));
        signer = accounts.find(accept);
      }
      if (!signer) {
        // Say what the wallet gave and what was expected, so a wrong pick (or a picker that didn't open) is visible
        const c = dict().common;
        const list = (xs: readonly string[]) => (xs.length ? xs.map(short).join(", ") : "—");
        throw new Error(`${o.notFound}. ${c.walletGave(list(accounts))}${o.expected ? ` ${c.expectedOne(list(o.expected))}` : ""}${pickerError ? ` (${pickerError})` : ""}`);
      }
      if (chainId !== o.chainId) await switchChainAsync({ chainId: o.chainId as Parameters<typeof switchChainAsync>[0]["chainId"] });
      const wallet = createWalletClient({ account: signer, transport: custom(provider) });
      const signature = await wallet.signTypedData(typedData as Parameters<typeof wallet.signTypedData>[0]);
      return { signer, signature };
    },
    [address, addresses, chainId, connector, switchChainAsync],
  );
}
