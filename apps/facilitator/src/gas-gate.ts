// The settlement wallet's gas: the balance monitor (the log warning, /health, the admins' email) and, from the same readings, the
// answer to "could we settle right now?" that /verify asks. The balance and the gas price are read together every few minutes and
// when there's a reason to look again, never per request.

import { createGasMonitor, type GasMonitorOptions } from "@allotrxyz/shared";
import { SETTLEMENT_GAS_LIMIT, type GasGate } from "@allotrxyz/facilitator";

// A node takes a transaction only if the wallet covers its whole gas limit, and several can be on their way at once.
const SETTLEMENTS_LEFT = 5n;
const RECHECK_MS = 15_000;

/** `others`: do other wallets of ours pay for settlements too, and can they (the tills)? */
export function createSettlementGas(o: GasMonitorOptions & { price: () => Promise<bigint>; others?: () => boolean; clock?: () => number }) {
  const clock = o.clock ?? Date.now;
  let price: bigint | null = null;
  let readAt = -Infinity;
  const monitor = createGasMonitor({
    ...o,
    async read() {
      readAt = clock();
      const [balance, p] = await Promise.all([o.read(), o.price().catch(() => null)]);
      price = p;
      return balance;
    },
  });
  const gate: GasGate = {
    canPay() {
      const balance = monitor.wei();
      // Unknown isn't empty: verification goes on, /settle finds out.
      if (balance === null || price === null || o.others?.() || balance >= price * SETTLEMENT_GAS_LIMIT * SETTLEMENTS_LEFT) return true;
      gate.recheck(); // so that a wallet that was topped up is noticed soon
      return false;
    },
    recheck() {
      if (clock() - readAt < RECHECK_MS) return;
      readAt = clock();
      void monitor.check(); // never rejects
    },
  };
  return { monitor, gate };
}
