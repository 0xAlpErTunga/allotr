// Signing typed data with a SPECIFIC account (a linked wallet, a payTo address), not just the wallet's "current" one.
//
// Selecting an account inside the wallet isn't enough: a site only sees the accounts the wallet has connected to it. If none of
// those is acceptable, the wallet's account picker is opened (wallet_requestPermissions) so the user can tick the right account,
// then the signature is requested from that account explicitly.

import { useCallback } from "react";
import { createWalletClient, custom, getAddress, type Address, type EIP1193Provider, type Hex, type TypedDataDefinition } from "viem";
import { useConnection, useSwitchChain } from "wagmi";
import { dict } from "./i18n/index.ts";

export function useSignAs() {
  const { address, addresses, chainId, connector } = useConnection();
  const { switchChainAsync } = useSwitchChain();

  return useCallback(
    async (
      accept: (a: Address) => boolean,
      typedData: TypedDataDefinition,
      o: { chainId: number; notFound: string },
    ): Promise<{ signer: Address; signature: Hex }> => {
      if (!connector) throw new Error(dict().common.connectFirst);
      const provider = (await connector.getProvider()) as EIP1193Provider;
      // the current account first, then the other connected ones
      const known = [...(address ? [address] : []), ...(addresses ?? [])];
      let signer = known.find(accept);
      if (!signer) {
        await provider.request({ method: "wallet_requestPermissions", params: [{ eth_accounts: {} }] }).catch(() => {});
        const accounts = ((await provider.request({ method: "eth_accounts" })) as string[]).map((a) => getAddress(a));
        signer = accounts.find(accept);
      }
      if (!signer) throw new Error(o.notFound);
      if (chainId !== o.chainId) await switchChainAsync({ chainId: o.chainId as Parameters<typeof switchChainAsync>[0]["chainId"] });
      const wallet = createWalletClient({ account: signer, transport: custom(provider) });
      const signature = await wallet.signTypedData(typedData as Parameters<typeof wallet.signTypedData>[0]);
      return { signer, signature };
    },
    [address, addresses, chainId, connector, switchChainAsync],
  );
}
