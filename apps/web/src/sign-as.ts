// Signing typed data with a SPECIFIC account (a linked wallet, a payTo address), not just the wallet's "current" one.
//
// Selecting an account inside the wallet isn't enough: a site only sees the accounts the wallet has connected to it. If none of
// those is acceptable, the wallet's account picker is opened (wallet_requestPermissions) so the user can tick the right account,
// then the signature is requested from that account explicitly.

import { useCallback } from "react";
import { createWalletClient, custom, getAddress, type Address, type EIP1193Provider, type Hex, type TypedDataDefinition } from "viem";
import { useConnect, useConnection, useDisconnect, useSwitchChain } from "wagmi";
import { UserError } from "./errors.ts";
import { dict } from "./i18n/index.ts";

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/**
 * Opens the wallet's account picker for this site. Selecting another account inside the wallet doesn't change what the site
 * sees until that account is connected to it, so "switch in your wallet" alone often does nothing. A wallet without a picker
 * (Base Account) is disconnected and connected again instead. Returns null when the user closed the picker.
 */
function usePicker() {
  const { connector } = useConnection();
  const { mutateAsync: connect } = useConnect();
  const { mutateAsync: disconnect } = useDisconnect();
  return useCallback(async (): Promise<EIP1193Provider | null> => {
    if (!connector) throw new UserError(dict().common.connectFirst);
    const provider = (await connector.getProvider()) as EIP1193Provider;
    try {
      await provider.request({ method: "wallet_requestPermissions", params: [{ eth_accounts: {} }] });
      return provider;
    } catch (e) {
      const code = (e as { code?: number }).code;
      if (code === 4001) return null; // closed by the user
      if (code === -32002) throw e; // a picker is already open in the wallet
      await disconnect();
      await connect({ connector });
      return (await connector.getProvider()) as EIP1193Provider;
    }
  }, [connector, connect, disconnect]);
}

/** Asks the wallet which accounts this site sees until `pick` finds one; the list may update a moment after the picker closes. */
async function waitForAccount(provider: EIP1193Provider, pick: (accounts: Address[]) => Address | undefined): Promise<Address | undefined> {
  for (let i = 0; i < 5; i++) {
    const found = pick(((await provider.request({ method: "eth_accounts" })) as string[]).map((a) => getAddress(a)));
    if (found) return found;
    await new Promise((r) => setTimeout(r, 200));
  }
  return undefined;
}

const same = (a?: string, b?: string) => a?.toLowerCase() === b?.toLowerCase();

/**
 * Switches the account the panel works with. Ticking a second account isn't a switch: the wallet decides the order and may keep
 * the old one first, and the account may not be in this wallet at all. When the wallet still gives the same account, this throws
 * a message that says so.
 */
export function useChangeWallet() {
  const { address } = useConnection();
  const openPicker = usePicker();
  return useCallback(async () => {
    const provider = await openPicker();
    if (!provider || !address) return;
    if (!(await waitForAccount(provider, ([first]) => (same(first, address) ? undefined : first)))) throw new UserError(dict().common.sameWallet(short(address)));
  }, [address, openPicker]);
}

/** Lets the user pick an account that isn't in `linked` yet; it doesn't have to be the wallet's current one. Null: picker closed. */
export function useNewAccount() {
  const openPicker = usePicker();
  return useCallback(async (linked: readonly Address[]): Promise<Address | null> => {
    const provider = await openPicker();
    if (!provider) return null;
    const found = await waitForAccount(provider, (all) => all.find((a) => !linked.some((l) => same(l, a))));
    if (!found) throw new UserError(dict().wallets.noNewAccount);
    return found;
  }, [openPicker]);
}

/** A plain message signed by one specific connected account, the wallet's current one or not. */
export function useSignMessageAs() {
  const { connector } = useConnection();
  return useCallback(async (account: Address, message: string): Promise<Hex> => {
    if (!connector) throw new UserError(dict().common.connectFirst);
    const provider = (await connector.getProvider()) as EIP1193Provider;
    return createWalletClient({ account, transport: custom(provider) }).signMessage({ message });
  }, [connector]);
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
      if (!connector) throw new UserError(dict().common.connectFirst);
      const provider = (await connector.getProvider()) as EIP1193Provider;
      // the current account first, then the other connected ones
      const known = [...(address ? [address] : []), ...(addresses ?? [])];
      let signer = known.find(accept);
      let accounts: Address[] = known;
      if (!signer) {
        await provider.request({ method: "wallet_requestPermissions", params: [{ eth_accounts: {} }] }).catch((e: Error) => {
          console.warn("[Allotr] the wallet's account picker:", e);
        });
        accounts = ((await provider.request({ method: "eth_accounts" })) as string[]).map((a) => getAddress(a));
        signer = accounts.find(accept);
      }
      if (!signer) {
        // Say what the wallet gave and what was expected, so a wrong pick (or a picker that didn't open) is visible
        const c = dict().common;
        const list = (xs: readonly string[]) => (xs.length ? xs.map(short).join(", ") : "—");
        throw new UserError(`${o.notFound}. ${c.walletGave(list(accounts))}${o.expected ? ` ${c.expectedOne(list(o.expected))}` : ""}`);
      }
      if (chainId !== o.chainId) await switchChainAsync({ chainId: o.chainId as Parameters<typeof switchChainAsync>[0]["chainId"] });
      const wallet = createWalletClient({ account: signer, transport: custom(provider) });
      const signature = await wallet.signTypedData(typedData as Parameters<typeof wallet.signTypedData>[0]);
      return { signer, signature };
    },
    [address, addresses, chainId, connector, switchChainAsync],
  );
}
