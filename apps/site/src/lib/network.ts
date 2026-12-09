// The network the site describes, from the shared registry (build time only): contract address and explorer
// links change in one place when the deployment moves to another network.
import { networkByKey } from "@allotrxyz/shared/networks";

export const network = networkByKey(process.env.ALLOTR_NETWORK ?? "base-sepolia");

/** Explorer page of the SpendController contract on the site's network. */
export const contractUrl = network.spendController
  ? `${network.explorer}/address/${network.spendController.address}`
  : network.explorer;
