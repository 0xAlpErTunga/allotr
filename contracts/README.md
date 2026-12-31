# Allotr contracts

`SpendController`: a contract that gives AI agents limited, revocable, hierarchical spending grants without touching
the money in the user's wallet. Design: [`docs/design/spend-controller.md`](../docs/design/spend-controller.md).

`SettleGuard`: passes a signed USDC transfer on to the token after a look at whether it can still go through, so that one that can't
costs the sender about half the gas or less. No owner, no storage, holds nothing. Optional (`FACILITATOR_SETTLE_GUARD`; with `auto` the facilitator puts it in place itself, so a change here also needs the new code in `packages/facilitator/src/settle-guard.ts`).

```bash
git submodule update --init --recursive   # dependencies (forge-std, OpenZeppelin v5.7)
npm run contracts:test                    # unit + fuzz + invariant tests
npm run contracts:gas                     # realistic gas measurement (each call a separate transaction)
```

Deployed on Base and Base Sepolia; addresses in `packages/shared/src/networks.ts`.
