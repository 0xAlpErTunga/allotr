# SpendController — design (draft, 2026-11-22)

> Original design draft. Where it differs from `contracts/src/SpendController.sol`, the contract source is
> authoritative (for example, the struct layout and the optional submission fees added on 2026-11-27).

A contract that gives agents **capped, revocable, hierarchical** spending permissions without touching the money in
the user's wallet. It performs the "top-up" step of the hybrid model: funds go **directly** from the user's wallet to
the agent's spending wallet, and payments to sellers are made from there with standard EIP-3009 (x402 compatible).
The contract holds no funds.

## Flow

```
Setup (once, without the user holding ETH):
  createGrantWithPermit(grant parameters, permit, user signature) ← ONE transaction, submitted by the relay:
    - the user signs the USDC permit (owner → SpendController, total budget) and a CreateGrantWithPermit message that
      also covers the permit's value, deadline and token nonce (so the grant signature can't be used without that permit)
    - after the permit (or if someone submitted it first), allowance ≥ the permit's value AND the token's permit nonce
      is past the signed one (the permit was really used), else the whole call reverts: the permit can't be stripped
      while an older, larger allowance still covers the value
  (createGrantWithSig: the same without a permit, for an owner who already approved)

Top-up (when needed, without the agent holding ETH):
  agent signs TopUp(grantId, amount, nonce, deadline) → relay submits topUp(...)
  contract: are the grant and all its parents valid, are any limits exceeded → USDC.transferFrom(owner → agent, amount)

Revocation: the user calls revoke(grantId) (or resets the permit/approve). Revoking a parent invalidates its sub-grants.
```

## Data

```solidity
struct Grant {
    // immutable
    address owner;        // the user providing the funds (the signer for a root grant; inherited from the root for sub-grants)
    address agent;        // the only recipient of top-ups and the address that signs top-up requests
    address token;        // e.g. USDC
    bytes32 parent;       // 0 for a root grant
    uint96  periodLimit;  // maximum per period (0 = no periodic limit)
    uint32  period;       // seconds (e.g. 86400)
    uint96  totalLimit;   // maximum over the grant's lifetime (0 = none)
    uint64  expiry;       // invalid after this time (REQUIRED)
    bool    canDelegate;  // whether the agent may create sub-grants (orchestrator)
    bool    revoked;
    // state: three counters in one storage slot (96 + 96 + 64 bits) → one write per top-up
    uint96  spent;        // total topped up
    uint96  spentInPeriod;
    uint64  periodStart;
}
```

## Rules (enforced by the contract)

1. **Funds only go to `grant.agent`.** A top-up request has no recipient parameter.
2. **Limits:** a top-up must pass the periodic limit, the total limit and the expiry. The expiry is required; at
   least one of the periodic and total limits must be set (both together also work: "1 per day, 10 in total over
   30 days").
   **There is NO per-top-up cap in the contract** (decision 2026-11-22): an attacker could pull the same money with
   many small top-ups in the same period, so it wouldn't change the worst-case loss per period. That cap is enforced
   in the relay (budget service `maxTopUp`) and in the client (spending wallet `maxTopUp`), where it protects
   against a bug in agent code requesting a huge top-up.
3. **Hierarchy:** each limit of a sub-grant must be less than or equal to the parent's, and its expiry must come
   before the parent's. A top-up from a sub-grant is also recorded against the counters of **every parent** (a
   sub-agent cannot spend beyond the orchestrator's limit). Maximum depth is 4 (gas bound).
4. **Revocation:** the owner or the agent of any parent grant can revoke. A top-up checks the whole chain; if any
   link is revoked or expired, the top-up is rejected.
5. **Signatures:** EIP-712 (domain: name, version, chainId, contract address), per-signer nonces, a deadline.
   ERC-1271 for smart-wallet owners (OpenZeppelin `SignatureChecker`). The agent can also call directly as
   `msg.sender`.
6. **Token safety:** `SafeERC20.safeTransferFrom`, state updated before the transfer (CEI) + `nonReentrant`.
7. **Immutable:** no admin, pause or upgrade. A new version means a new address.

## What the contract does NOT do

- Pay sellers (that happens from the spending wallet with EIP-3009).
- Refunds (the relay submits `/refund` with the agent's EIP-3009 signature).
- Set fee levels. Since 2026-11-27 signed actions can carry a submission fee and its recipient, both signed by the
  signer; the fee amount itself is decided by the relay, not the contract.

## Gas target

A top-up from a root grant at ~70–100k gas (today's delegation path is ~400k). Each sub-grant link adds 1 read +
1 counter write. Actual values to be measured with `forge test --gas-report`.

## Test plan

- Unit: a positive and negative case for every rule (exact equality at a limit, period rollover, revocation, expiry,
  signature reuse, signatures for the wrong chain/contract, ERC-1271 owners).
- Fuzz: across random sequences of amounts and times, `spentInPeriod ≤ periodLimit` in every period and
  `spent ≤ totalLimit` always.
- Invariant: for every grant, the total topped up ≤ the limits of each of its parents; the contract's token balance
  is always 0.
- A live test on Base Sepolia + a gas comparison with today's delegation path.
- An independent audit (planned after launch).
