// Error catalog: every translation uses exactly the English template's placeholders, and the helpers fill them.

import { test } from "node:test";
import assert from "node:assert/strict";
import { API_ERRORS, ApiError, apiErrorBody, apiErrorJson, apiErrorsTr, apiErrorsDe, apiErrorsEs, apiErrorsRu, apiErrorsJa, apiErrorsKo, apiErrorsZh, formatApiError, type ApiErrorCatalog } from "../src/index.ts";

const placeholders = (t: string) => [...t.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

for (const [lang, cat] of [["tr", apiErrorsTr], ["de", apiErrorsDe], ["es", apiErrorsEs], ["ru", apiErrorsRu], ["ja", apiErrorsJa], ["ko", apiErrorsKo], ["zh", apiErrorsZh]] as [string, ApiErrorCatalog][])
  test(`api errors: the ${lang} catalog has every code with the same placeholders as English`, () => {
    assert.deepEqual(Object.keys(cat).sort(), Object.keys(API_ERRORS).sort());
    for (const [code, en] of Object.entries(API_ERRORS))
      assert.deepEqual(placeholders(cat[code as keyof ApiErrorCatalog]), placeholders(en), `${lang}.${code}`);
  });

test("api errors: ApiError carries code + params, the body includes them, the text is the English template", () => {
  const e = new ApiError("fee_free_min_balance", { min: "0.10" }, 402);
  assert.equal(e.message, "this grant is fee-free, but the wallet giving it must hold at least 0.10 USDC (spam protection; nothing is taken)");
  assert.equal(e.status, 402);
  assert.deepEqual(apiErrorBody(e), { error: e.message, code: "fee_free_min_balance", params: { min: "0.10" } });
  assert.deepEqual(apiErrorBody(new Error("plain")), { error: "plain" });
  assert.deepEqual(apiErrorJson("rate_limited"), { error: API_ERRORS.rate_limited, code: "rate_limited" });
  assert.equal(formatApiError(apiErrorsTr.fee_free_min_balance, { min: "0.10" }).includes("0.10 USDC"), true);
  assert.equal(formatApiError("a {x} {y}", { x: 1 }), "a 1 {y}"); // an unknown placeholder stays visible
});
