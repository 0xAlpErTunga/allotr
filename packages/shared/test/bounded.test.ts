// capMap: a hard cap on maps keyed by outside input.

import { test } from "node:test";
import assert from "node:assert/strict";
import { capMap } from "../src/bounded.ts";

test("capMap drops the oldest entries down to the cap; a smaller map is left alone", () => {
  const m = new Map<string, number>([["a", 1], ["b", 2], ["c", 3], ["d", 4]]);
  capMap(m, 10);
  assert.equal(m.size, 4);
  capMap(m, 2);
  assert.deepEqual([...m.keys()], ["c", "d"]);
});

test("capMap keeps the keys `keep` protects (global counters) and drops the oldest others", () => {
  const m = new Map<string, number>([["grant:*", 1], ["grant:0xa", 2], ["grant:0xb", 3], ["grant:0xc", 4]]);
  capMap(m, 2, (k) => !k.includes("0x"));
  assert.deepEqual([...m.keys()], ["grant:*", "grant:0xc"]);
});

test("wideLimitKey: IPv6 by its /48, IPv4 as it is", async () => {
  const { wideLimitKey } = await import("../src/index.ts");
  assert.equal(wideLimitKey("2001:db8:1:1::1"), "2001:db8:1::/48");
  assert.equal(wideLimitKey("2001:db8:1:ffff::1"), "2001:db8:1::/48");
  assert.notEqual(wideLimitKey("2001:db8:2:1::1"), "2001:db8:1::/48");
  for (const same of ["203.0.113.9", "unknown", "local", ""]) assert.equal(wideLimitKey(same), same);
});

test("limitKey: IPv6 by its /64 in whatever spelling, IPv4 as it is, also when an IPv6 socket reports it", async () => {
  const { limitKey } = await import("../src/index.ts");
  const net = limitKey("2001:db8:1:1::1");
  assert.equal(net, "2001:db8:1:1::/64");
  for (const same of ["2001:db8:1:1::ffff", "2001:0DB8:0001:0001:aaaa:bbbb:cccc:dddd", "2001:db8:1:1:0:0:0:9"]) assert.equal(limitKey(same), net, same);
  assert.notEqual(limitKey("2001:db8:1:2::1"), net);
  assert.equal(limitKey("203.0.113.9"), "203.0.113.9");
  assert.equal(limitKey("::ffff:203.0.113.9"), "203.0.113.9");
  assert.equal(limitKey("::1"), "0:0:0:0::/64");
  assert.equal(limitKey("fe80::1%en0"), "fe80:0:0:0::/64");
  for (const odd of ["unknown", "local", "", "-", "a:b", "not:an:address"]) assert.equal(limitKey(odd), odd);
});
