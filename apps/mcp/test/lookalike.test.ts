import test from "node:test";
import assert from "node:assert/strict";
import { chosenName, resembles, siteOf } from "../src/lookalike.ts";

test("the name somebody chose, below country and hosting endings", () => {
  for (const [h, n] of [["api.pay.example.co.uk", "example"], ["example.com", "example"], ["shop.vercel.app", "shop"], ["a.b.up.railway.app", "b"], ["EXAMPLE.xyz.", "example"], ["shop.github.io", "shop"], ["weather.allotrapis.com", "weather"], ["allotrapis.com", "allotrapis"]] as const) assert.equal(chosenName(h), n, h);
  for (const [h, n] of [["api.pay.example.co.uk", "example.co.uk"], ["a.b.up.railway.app", "b.up.railway.app"], ["api.exa.ai", "exa.ai"]] as const) assert.equal(siteOf(h), n, h);
});
test("look-alikes of a known seller are named with the reason; others and the seller's own subdomains aren't", () => {
  const known = ["allotr.xyz", "weatherly.io", "exa.ai"];
  const why = (h: string) => resembles(h, known)?.why;
  const cyrillic = new URL("https://аllotr.xyz").hostname; // first letter is Cyrillic
  assert.ok(cyrillic.startsWith("xn--"));
  for (const h of ["al1otr.xyz", "allоtr.xyz", cyrillic, "aliotr.com", "al-lotr.com"]) assert.equal(why(new URL(`https://${h}`).hostname), "same", h);
  for (const h of ["allotr.com", "allotr.co.uk", "exa.dev", "weatherly.vercel.app"]) assert.equal(why(h), "tld", h);
  for (const h of ["alotr.xyz", "allottr.xyz", "alltor.xyz", "wheatherly.io"]) assert.equal(why(h), "typo", h);
  for (const h of ["allotr-pay.com", "getallotr.com", "my-weatherly.com", "weatherlyapi.com", "exa-api.com", "getexa.com"]) assert.equal(why(h), "wraps", h);
  for (const h of ["exa-ai.com", "exaai.io", "exa.ai.pay-now.com", "api.exa.ai.pay-now.com", "exa-ai.pay-now.com", "allotr-xyz.pay-now.com", "allotr.pay-now.com", "weatherly.io.example.com"]) assert.equal(why(h), "inside", h);
  assert.equal(resembles("pay.exa.ai", ["api.exa.ai"]), undefined); // one owner
  assert.equal(resembles("shop.github.io", ["news.github.io"]), undefined); // neighbours at a hosting company
  assert.equal(resembles("exa.vercel.app", ["exa.netlify.app"])?.why, "tld");
  for (const h of ["exa.pay-now.com", "weatherly.pay-now.com", "allotr.xyz", "api.allotr.xyz", "weather.io", "example.com", "exo.ai", "hexa.ai"]) assert.equal(why(h), undefined, h);
});
