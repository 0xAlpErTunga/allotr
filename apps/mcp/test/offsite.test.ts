// Off-site backup: public-key encryption, signed PUT to R2 (fake fetch), configuration check.

import { test } from "node:test";
import { randomBytes } from "node:crypto";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOffsiteUploader, decryptBackup, encryptBackup, encryptBackupFile, generateOffsiteKeys, offsiteConfigFromEnv } from "../src/offsite.ts";

test("encryption: what's encrypted with the public key only opens with the matching private key; different every time; a modified file doesn't open", () => {
  const k = generateOffsiteKeys();
  const data = Buffer.from("SQLite format 3\0 ... accounts, emails ...");
  const a = encryptBackup(data, k.publicKey);
  const b = encryptBackup(data, k.publicKey);
  assert.ok(!a.includes(Buffer.from("emails")));
  assert.notDeepEqual(a, b); // one-time key + IV
  assert.deepEqual(decryptBackup(a, k.privateKey), data);
  assert.throws(() => decryptBackup(a, generateOffsiteKeys().privateKey)); // another private key
  for (const i of [3, 12, 45, a.length - 20, a.length - 1]) {
    const t = Buffer.from(a);
    t[i] = t[i]! ^ 1;
    assert.throws(() => decryptBackup(t, k.privateKey), `byte ${i}`); // header (AAD), ciphertext and tag are protected
  }
  assert.throws(() => decryptBackup(Buffer.from("another file but a long enough file content right here"), k.privateKey), /Allotr backup/);
  assert.throws(() => encryptBackup(data, "short"), /32 bytes/);
});

test("upload: encrypted body, signed PUT (SigV4), right object name; PUT only, no delete; the error state is recorded", async () => {
  const dir = mkdtempSync(join(tmpdir(), "allotr-offsite-"));
  try {
    const k = generateOffsiteKeys();
    const path = join(dir, "mcp-20261129T120000Z.db.gz");
    writeFileSync(path, Buffer.from("gzip'li yedek"));
    const calls: Request[] = [];
    let ok = true;
    const up = createOffsiteUploader(
      { endpoint: "https://abc123.r2.cloudflarestorage.com", bucket: "allotr-backup", accessKeyId: "AKID", secretAccessKey: "SECRET", publicKey: k.publicKey },
      { fetch: (async (req: Request) => (calls.push(req), ok ? new Response("", { status: 200 }) : new Response("AccessDenied", { status: 403 }))) as typeof fetch },
    );
    assert.equal(await up.upload(path), "mcp/mcp-20261129T120000Z.db.gz.enc");
    const req = calls[0]!;
    assert.equal(req.method, "PUT");
    assert.equal(req.url, "https://abc123.r2.cloudflarestorage.com/allotr-backup/mcp/mcp-20261129T120000Z.db.gz.enc");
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

test("configuration: off if none are given; a missing or wrong value is a startup error", () => {
  assert.equal(offsiteConfigFromEnv({}), undefined);
  assert.throws(() => offsiteConfigFromEnv({ R2_BUCKET: "x" }), /missing for the off-machine backup: R2_ENDPOINT/);
  const full = { R2_ENDPOINT: "https://abc.r2.cloudflarestorage.com/", R2_BUCKET: "b", R2_ACCESS_KEY_ID: "a", R2_SECRET_ACCESS_KEY: "s", MCP_OFFSITE_PUBLIC_KEY: generateOffsiteKeys().publicKey };
  assert.equal(offsiteConfigFromEnv(full)!.endpoint, "https://abc.r2.cloudflarestorage.com");
  assert.throws(() => offsiteConfigFromEnv({ ...full, R2_ENDPOINT: "http://abc.example" }), /https/);
  assert.throws(() => offsiteConfigFromEnv({ ...full, MCP_OFFSITE_PUBLIC_KEY: "abc" }), /32 bytes/);
});

test("file encryption: chunked reading gives the same format (multi-MB and empty files decrypt back)", () => {
  const k = generateOffsiteKeys();
  const dir = mkdtempSync(join(tmpdir(), "offsite-chunk-"));
  try {
    for (const data of [randomBytes(2.5 * (1 << 20)), Buffer.alloc(0), Buffer.from("x")]) {
      const p = join(dir, "b.db.gz");
      writeFileSync(p, data);
      const enc = encryptBackupFile(p, k.publicKey);
      assert.equal(enc.length, 9 + 32 + 12 + data.length + 16);
      assert.ok(decryptBackup(enc, k.privateKey).equals(data));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
