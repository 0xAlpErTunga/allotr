# Allotr contracts

`SpendController`: a contract that gives AI agents limited, revocable, hierarchical spending grants without touching
the money in the user's wallet. Design: [`docs/design/spend-controller.md`](../docs/design/spend-controller.md).

```bash
git submodule update --init --recursive   # dependencies (forge-std, OpenZeppelin v5.7)
npm run contracts:test                    # unit + fuzz + invariant tests
npm run contracts:gas                     # realistic gas measurement (each call a separate transaction)
```

Deployed on Base and Base Sepolia; addresses in `packages/shared/src/networks.ts`.
