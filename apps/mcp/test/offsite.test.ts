// Off-site backup: public-key encryption, signed PUT to R2 (fake fetch), configuration check.

import { test } from "node:test";
import { randomBytes } from "node:crypto";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOffsiteUploader, decryptBackup, encryptBackup, encryptBackupFile, generateOffsiteKeys, generateOffsiteKeysV1, isHybridOffsiteKey, offsiteConfigFromEnv } from "../src/offsite.ts";

test("encryption: what's encrypted with the public key only opens with the matching private key; different every time; a modified file doesn't open", () => {
  const k = generateOffsiteKeys();
  const data = Buffer.from("SQLite format 3\0 ... accounts, emails ...");
  const a = encryptBackup(data, k.publicKey);
  const b = encryptBackup(data, k.publicKey);
  assert.ok(!a.includes(Buffer.from("emails")));
  assert.notDeepEqual(a, b); // one-time key + IV
  assert.deepEqual(decryptBackup(a, k.privateKey), data);
  assert.throws(() => decryptBackup(a, generateOffsiteKeys().privateKey)); // another private key
  for (const i of [3, 12, 45, 600, 1130, 1135, a.length - 20, a.length - 1]) { // magic, X25519 key, ML-KEM ciphertext, IV, body, tag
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
      assert.equal(enc.length, 9 + 32 + 1088 + 12 + data.length + 16);
      assert.ok(decryptBackup(enc, k.privateKey).equals(data));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("post-quantum hybrid (format 2): new keys are v2 (X25519 + ML-KEM-768); the file says ALLOTRBK2 and carries the ML-KEM ciphertext", () => {
  const k = generateOffsiteKeys();
  assert.ok(isHybridOffsiteKey(k.publicKey) && k.privateKey.startsWith("v2."));
  const enc = encryptBackup(Buffer.from("hello"), k.publicKey);
  assert.equal(enc.subarray(0, 9).toString(), "ALLOTRBK2");
  assert.equal(enc.length, 9 + 32 + 1088 + 12 + 5 + 16);
  assert.equal(decryptBackup(enc, k.privateKey).toString(), "hello");
  // Only half of the key isn't enough: a v2 private key whose ML-KEM part belongs to another pair doesn't open it.
  const other = generateOffsiteKeys();
  const mixed = "v2." + Buffer.concat([Buffer.from(k.privateKey.slice(3), "base64url").subarray(0, 32), Buffer.from(other.privateKey.slice(3), "base64url").subarray(32)]).toString("base64url");
  assert.throws(() => decryptBackup(enc, mixed));
  assert.throws(() => offsiteConfigFromEnv({ R2_ENDPOINT: "https://a.r2.cloudflarestorage.com", R2_BUCKET: "b", R2_ACCESS_KEY_ID: "a", R2_SECRET_ACCESS_KEY: "s", MCP_OFFSITE_PUBLIC_KEY: "v2.AAAA" }), /v2 key/);
});

test("format 1 still works: an old X25519 key writes and opens format 1, and each format asks for its own private key", () => {
  const old = generateOffsiteKeysV1();
  const k = generateOffsiteKeys();
  assert.ok(!isHybridOffsiteKey(old.publicKey));
  const v1 = encryptBackup(Buffer.from("before the switch"), old.publicKey);
  assert.equal(v1.subarray(0, 9).toString(), "ALLOTRBK1");
  assert.equal(decryptBackup(v1, old.privateKey).toString(), "before the switch");
  assert.throws(() => decryptBackup(v1, k.privateKey), /old private key/);
  assert.throws(() => decryptBackup(encryptBackup(Buffer.from("x"), k.publicKey), old.privateKey), /v2 private key/);
});

test("upload timeout grows with the file (a minute + its size at a slow link), up to half an hour", async () => {
  const { putTimeoutMs } = await import("../src/offsite.ts");
  assert.equal(putTimeoutMs(0), 60_000);
  assert.equal(putTimeoutMs(256 * 1024 * 100), 160_000); // 25.6 MB: 100 s on top
  assert.equal(putTimeoutMs(10 * 1024 ** 3), 30 * 60_000);
});
