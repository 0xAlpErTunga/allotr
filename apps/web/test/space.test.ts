import assert from "node:assert/strict";
import { test } from "node:test";
import { homeOf, showSwitch } from "../src/space.ts";

const none = { agents: false, sellers: false }, agents = { agents: true, sellers: false }, sellers = { agents: false, sellers: true }, both = { agents: true, sellers: true };

test("first panel: a new account is asked; otherwise what it uses, then the panel it opened last in this browser", () => {
  assert.equal(homeOf("a", none, null), null);
  assert.equal(homeOf("a", agents, null), "agents");
  assert.equal(homeOf("a", sellers, null), "sellers"); // a seller signing in on a new device
  assert.equal(homeOf("a", both, null), "agents");
  assert.equal(homeOf("a", both, { account: "a", space: "sellers" }), "sellers");
  assert.equal(homeOf("a", none, { account: "a", space: "sellers" }), "sellers"); // answered already, nothing set up yet
  assert.equal(homeOf("a", none, { account: "b", space: "sellers" }), null); // another account's choice in the same browser
});

test("the agents/sellers switch: only for accounts that use both, and admins", () => {
  assert.equal(showSwitch(none), false);
  assert.equal(showSwitch(agents), false);
  assert.equal(showSwitch(sellers), false);
  assert.equal(showSwitch(both), true);
  assert.equal(showSwitch(none, true), true);
});
