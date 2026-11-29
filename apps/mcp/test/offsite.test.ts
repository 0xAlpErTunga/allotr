// Makine dışı yedek: açık anahtarlı şifreleme, R2'ye imzalı PUT (sahte fetch), yapılandırma kontrolü.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOffsiteUploader, decryptBackup, encryptBackup, generateOffsiteKeys, offsiteConfigFromEnv } from "../src/offsite.ts";

test("şifreleme: açık anahtarla şifrelenen yalnızca eş gizli anahtarla açılır; her seferinde farklı; değiştirilen dosya açılmaz", () => {
  const k = generateOffsiteKeys();
  const data = Buffer.from("SQLite format 3\0 ... hesaplar, e-postalar ...");
  const a = encryptBackup(data, k.publicKey);
  const b = encryptBackup(data, k.publicKey);
  assert.ok(!a.includes(Buffer.from("e-postalar")));
  assert.notDeepEqual(a, b); // tek kullanımlık anahtar + IV
  assert.deepEqual(decryptBackup(a, k.privateKey), data);
  assert.throws(() => decryptBackup(a, generateOffsiteKeys().privateKey)); // başka gizli anahtar
  for (const i of [3, 12, 45, a.length - 20, a.length - 1]) {
    const t = Buffer.from(a);
    t[i] = t[i]! ^ 1;
    assert.throws(() => decryptBackup(t, k.privateKey), `bayt ${i}`); // başlık (AAD), metin ve etiket korunur
  }
  assert.throws(() => decryptBackup(Buffer.from("başka bir dosya ama yeterince uzun bir dosya içeriği burada"), k.privateKey), /Allotr yedek/);
  assert.throws(() => encryptBackup(data, "kısa"), /32 bayt/);
});

test("yükleme: şifreli gövde, imzalı PUT (SigV4), doğru nesne adı; sadece PUT, silme yok; hata durumu kaydedilir", async () => {
  const dir = mkdtempSync(join(tmpdir(), "allotr-offsite-"));
  try {
    const k = generateOffsiteKeys();
    const path = join(dir, "mcp-20261129T120000Z.db.gz");
    writeFileSync(path, Buffer.from("gzip'li yedek"));
    const calls: Request[] = [];
    let ok = true;
    const up = createOffsiteUploader(
      { endpoint: "https://abc123.r2.cloudflarestorage.com", bucket: "allotr-yedek", accessKeyId: "AKID", secretAccessKey: "SECRET", publicKey: k.publicKey },
      { fetch: (async (req: Request) => (calls.push(req), ok ? new Response("", { status: 200 }) : new Response("AccessDenied", { status: 403 }))) as typeof fetch },
    );
    assert.equal(await up.upload(path), "mcp/mcp-20261129T120000Z.db.gz.enc");
    const req = calls[0]!;
    assert.equal(req.method, "PUT");
    assert.equal(req.url, "https://abc123.r2.cloudflarestorage.com/allotr-yedek/mcp/mcp-20261129T120000Z.db.gz.enc");
    assert.match(req.headers.get("authorization") ?? "", /^AWS4-HMAC-SHA256 Credential=AKID\/\d{8}\/auto\/s3\/aws4_request/);
    assert.ok(req.headers.get("x-amz-content-sha256"));
    const body = Buffer.from(await req.arrayBuffer());
    assert.deepEqual(decryptBackup(body, k.privateKey), Buffer.from("gzip'li yedek"));
    assert.equal(up.status().lastObject, "mcp/mcp-20261129T120000Z.db.gz.enc");

    ok = false;
    await assert.rejects(up.upload(path), /R2 403/);
    assert.match(up.status().error!, /AccessDenied/);
    assert.ok(calls.every((r) => r.method === "PUT"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("yapılandırma: hiçbiri yoksa kapalı; eksik ya da hatalı değer açılışta hata", () => {
  assert.equal(offsiteConfigFromEnv({}), undefined);
  assert.throws(() => offsiteConfigFromEnv({ R2_BUCKET: "x" }), /eksik: R2_ENDPOINT/);
  const full = { R2_ENDPOINT: "https://abc.r2.cloudflarestorage.com/", R2_BUCKET: "b", R2_ACCESS_KEY_ID: "a", R2_SECRET_ACCESS_KEY: "s", MCP_OFFSITE_PUBLIC_KEY: generateOffsiteKeys().publicKey };
  assert.equal(offsiteConfigFromEnv(full)!.endpoint, "https://abc.r2.cloudflarestorage.com");
  assert.throws(() => offsiteConfigFromEnv({ ...full, R2_ENDPOINT: "http://abc.example" }), /https/);
  assert.throws(() => offsiteConfigFromEnv({ ...full, MCP_OFFSITE_PUBLIC_KEY: "abc" }), /32 bayt/);
});
