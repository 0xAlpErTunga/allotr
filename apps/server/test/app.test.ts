// Sample API helpers (no network).

import { test } from "node:test";
import assert from "node:assert/strict";
import { foldCity } from "../src/app.ts";

test("city names match in Turkish and English spellings", () => {
  for (const s of ["istanbul", "Istanbul", "ISTANBUL", "İstanbul", "İSTANBUL", "ıstanbul", " istanbul "]) assert.equal(foldCity(s), "istanbul", s);
  for (const s of ["izmir", "Izmir", "İzmir", "IZMIR"]) assert.equal(foldCity(s), "izmir", s);
  assert.equal(foldCity("Ankara"), "ankara");
  assert.equal(foldCity(""), "");
});
