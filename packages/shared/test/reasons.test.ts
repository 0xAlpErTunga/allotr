// Known English sentences: every translation has every reason with the English placeholders, every pattern is recognized as its
// own reason and supplies what the text needs, and sentences inside sentences are translated too.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  API_ERRORS, REASONS, REASON_PATTERNS, apiErrorsTr, parseReason, reasonsDe, reasonsEs, reasonsJa, reasonsKo, reasonsRu, reasonsTr, reasonsZh, translateParams, translateReason,
  type ReasonCatalog,
} from "../src/index.ts";

const placeholders = (t: string) => [...new Set([...t.matchAll(/\{#?(\w+)\}/g)].map((m) => m[1]!))].sort();
const tr = (s: string) => translateReason(s, reasonsTr, apiErrorsTr);

for (const [lang, cat] of [["tr", reasonsTr], ["de", reasonsDe], ["es", reasonsEs], ["ru", reasonsRu], ["ja", reasonsJa], ["ko", reasonsKo], ["zh", reasonsZh]] as [string, ReasonCatalog][])
  test(`reasons: the ${lang} catalog has every reason with the same placeholders as English, and nothing left in English`, () => {
    assert.deepEqual(Object.keys(cat).sort(), Object.keys(REASONS).sort());
    for (const [code, en] of Object.entries(REASONS)) {
      const t = cat[code as keyof ReasonCatalog];
      assert.deepEqual(placeholders(t), placeholders(en), `${lang}.${code}`);
      assert.notEqual(t, en, `${lang}.${code} isn't translated`);
    }
  });

test("reasons: every pattern is recognized as its own reason and fills the text's placeholders", () => {
  assert.deepEqual([...new Set(REASON_PATTERNS.map(([c]) => c))].sort(), Object.keys(REASONS).sort());
  for (const [code, ...templates] of REASON_PATTERNS)
    for (const t of templates) {
      const sample = t.replace(/\{#\w+\}/g, "12").replace(/\{\w+\}/g, "xyz");
      const p = parseReason(sample);
      assert.ok(p && "code" in p, sample);
      assert.equal(p.code, code, sample);
      for (const name of placeholders(REASONS[code])) assert.ok(name in p.params, `${code}: "${t}" doesn't give {${name}}`);
    }
});

test("reasons: the chain's answer, alerts and approval reasons in Turkish", () => {
  assert.equal(tr("ERC20: transfer amount exceeds balance"), "cüzdanda yeterli USDC yok");
  assert.equal(tr("GrantInactive"), "izin iptal edilmiş ya da süresi dolmuş");
  assert.equal(tr("getaddrinfo ENOTFOUND shop.example"), "shop.example alan adı bulunamadı");
  // a sentence inside a sentence inside a sentence
  assert.equal(
    tr("#3/writer paused due to unusual behavior (3 payments trying to exceed the share were rejected within 10 min)"),
    "#3/writer olağandışı davranış yüzünden durduruldu (10 dakika içinde 3 kez payını aşmaya çalıştı)",
  );
  assert.equal(
    tr("spent 82% of its share (0.041 / 0.05 USDC; 4 payments, 2 different URLs, most https://a.example/x?q=(1) (3×))"),
    "payının %82 kadarını harcadı (0.041 / 0.05 USDC; 4 ödeme, 2 farklı adres, en çok https://a.example/x?q=(1) (3 kez))",
  );
  assert.equal(
    tr("there's a warning from Allotr about bad.example (user setting: paying a suspended/flagged seller needs approval)"),
    "Allotr bad.example için uyarı koydu (böyle satıcılara ödemeden önce sana sorulmasını seçtin)",
  );
  assert.equal(
    tr("there's a proven complaint flag about bad.example, payment address 0xabc (user setting: paying a suspended/flagged seller needs approval)")!.startsWith("bad.example, ödeme adresi 0xabc hakkında"), true,
  );
});

test("reasons: paying a new seller, and one that shows something else than it asks for", () => {
  assert.equal(tr("s.example is new to this account: a payment above 0.05 USDC to it needs approval until more was bought there"), "s.example senin için yeni bir satıcı: oradan biraz daha alışveriş yapana kadar 0.05 USDC üstündeki ödemeler onayını bekler");
  assert.equal(tr("payments to new sellers would exceed 0.5 USDC in 24 hours (s.example is new to this account)"), "yeni satıcılara yapılan ödemeler 24 saatte 0.5 USDC tutarını geçecek (s.example senin için yeni)");
  assert.equal(tr("s.example asks for the payment to another wallet than its listing shows (0xaaaaaa…1111 instead of 0xbbbbbb…2222)"), "s.example ödemeyi aramada görünenden başka bir cüzdana istiyor (0xbbbbbb…2222 yerine 0xaaaaaa…1111). Nedenini bilmiyorsan onaylama");
  assert.equal(tr("s.example asks for 0.04 USDC, clearly more than the 0.01 USDC it is listed with"), "s.example, aramada 0.01 USDC görünürken 0.04 USDC istiyor");
  assert.equal(tr("s.example asks for 0.3 USDC, clearly more than the 0.05 USDC you agreed to there or paid first"), "s.example 0.3 USDC istiyor; daha önce orada onayladığın ya da ilk ödediğin tutar 0.05 USDC idi");
});

test("reasons: a stored API error is recognized by its English text, with the reason inside it", () => {
  assert.equal(
    tr("verification: couldn't read https://shop.example/.well-known/allotr.json: timed out (20 s)"),
    "sahiplik kontrolü: https://shop.example/.well-known/allotr.json okunamadı: 20 saniye içinde yanıt gelmedi",
  );
  assert.deepEqual(translateParams({ detail: "PeriodLimitExceeded", id: 3, url: "timed out (5 s)" }, reasonsTr, apiErrorsTr),
    { detail: "iznin bu dönemki limitini aşıyor", id: 3, url: "timed out (5 s)" }); // only the parts that hold a sentence
});

test("reasons: an unknown text isn't guessed", () => {
  for (const s of ["", "something nobody wrote", "x".repeat(5000), "HTTP abc", API_ERRORS.bad_request]) assert.equal(tr(s), null, s.slice(0, 30));
});
