import test from "node:test";
import assert from "node:assert/strict";
import { chosenName, resembles } from "../src/lookalike.ts";

test("the name somebody chose, below country and hosting endings", () => {
  for (const [h, n] of [["api.pay.example.co.uk", "example"], ["example.com", "example"], ["shop.vercel.app", "shop"], ["a.b.up.railway.app", "b"], ["EXAMPLE.xyz.", "example"]] as const) assert.equal(chosenName(h), n, h);
});
test("look-alikes of a known seller are named with the reason; others and the seller's own subdomains aren't", () => {
  const known = ["allotr.xyz", "weatherly.io", "exa.ai"];
  const why = (h: string) => resembles(h, known)?.why;
  const cyrillic = new URL("https://аllotr.xyz").hostname; // first letter is Cyrillic
  assert.ok(cyrillic.startsWith("xn--"));
  for (const h of ["al1otr.xyz", "allоtr.xyz", cyrillic, "aliotr.com", "al-lotr.com"]) assert.equal(why(new URL(`https://${h}`).hostname), "same", h);
  for (const h of ["allotr.com", "allotr.co.uk", "exa.dev", "weatherly.vercel.app"]) assert.equal(why(h), "tld", h);
  for (const h of ["alotr.xyz", "allottr.xyz", "alltor.xyz", "wheatherly.io"]) assert.equal(why(h), "typo", h);
  for (const h of ["allotr-pay.com", "getallotr.com", "my-weatherly.com", "weatherlyapi.com"]) assert.equal(why(h), "wraps", h);
  for (const h of ["allotr.xyz", "api.allotr.xyz", "weather.io", "example.com", "exo.ai", "hexa.ai"]) assert.equal(why(h), undefined, h);
});
