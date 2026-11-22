// Coinbase SpendPermissionManager'ın ihtiyaç duyduğumuz kısmı (relay'in çağrıyı doğrulayabilmesi için).
// Struct alan sırası kontrattakiyle birebir aynı olmalı (coinbase/spend-permissions).

export const SPEND_PERMISSION_MANAGER = "0xf85210B21cC50302F477BA56686d2019dC9b67Ad" as const;

const spendPermissionTuple = {
  name: "spendPermission",
  type: "tuple",
  components: [
    { name: "account", type: "address" },
    { name: "spender", type: "address" },
    { name: "token", type: "address" },
    { name: "allowance", type: "uint160" },
    { name: "period", type: "uint48" },
    { name: "start", type: "uint48" },
    { name: "end", type: "uint48" },
    { name: "salt", type: "uint256" },
    { name: "extraData", type: "bytes" },
  ],
} as const;

export const spendPermissionManagerAbi = [
  {
    type: "function",
    name: "spend",
    stateMutability: "nonpayable",
    inputs: [spendPermissionTuple, { name: "value", type: "uint160" }],
    outputs: [],
  },
  {
    type: "function",
    name: "approveWithSignature",
    stateMutability: "nonpayable",
    inputs: [spendPermissionTuple, { name: "signature", type: "bytes" }],
    outputs: [{ name: "", type: "bool" }],
  },
] as const;
