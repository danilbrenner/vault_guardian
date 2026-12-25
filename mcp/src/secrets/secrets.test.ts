import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { fileSource, loadMasterPasswordHmacKey } from "./secrets.ts";

const CLIENT_ID_FILE = "bw_client_id";
const CLIENT_SECRET_FILE = "bw_client_secret";
const MASTER_PASSWORD_FILE = "bw_master_password";

test("a file source reads only the requested secret", () => {
  const dir = tempDir();
  try {
    writeSecret(dir, CLIENT_ID_FILE, "client-id\n");
    const source = fileSource(dir);

    assert.deepEqual(source.loadClientId(), bytes("client-id"));
    assert.throws(() => source.loadClientSecret(), /bw_client_secret/);
    assert.throws(() => source.loadMasterPassword(), /bw_master_password/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a file source trims only one trailing newline", () => {
  const dir = tempDir();
  try {
    writeSecret(dir, CLIENT_ID_FILE, "id\n\n");
    writeSecret(dir, CLIENT_SECRET_FILE, "secret\r\n\r\n");
    writeSecret(dir, MASTER_PASSWORD_FILE, "pass\n");
    const source = fileSource(dir);

    assert.deepEqual(source.loadClientId(), bytes("id\n"));
    assert.deepEqual(source.loadClientSecret(), bytes("secret\r\n"));
    assert.deepEqual(source.loadMasterPassword(), bytes("pass"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a missing secret names the file", () => {
  const dir = tempDir();
  try {
    assert.throws(() => fileSource(dir).loadMasterPassword(), /bw_master_password/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a file source requires a directory", () => {
  assert.throws(() => fileSource("").loadClientId(), /directory is required/);
});

test("an empty secret file is an error", () => {
  const dir = tempDir();
  try {
    writeSecret(dir, CLIENT_SECRET_FILE, "\n");
    assert.throws(() => fileSource(dir).loadClientSecret(), /empty/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an absent master-password HMAC key is unconfigured", () => {
  const dir = tempDir();
  try {
    assert.equal(loadMasterPasswordHmacKey(dir), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loads a canonical Base64 HMAC key with the shared final-newline handling", () => {
  const dir = tempDir();
  const key = Uint8Array.from({ length: 33 }, (_value, index) => index);
  try {
    writeSecret(dir, "bw_master_password_hmac_key", `${Buffer.from(key).toString("base64")}\r\n`);
    assert.deepEqual(loadMasterPasswordHmacKey(dir), key);
  } finally {
    key.fill(0);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rejects malformed, noncanonical, and undersized HMAC keys without exposing content", () => {
  const dir = tempDir();
  const invalid = [
    "not base64",
    "AAAA AAAA", // whitespace
    Buffer.from(new Uint8Array(32)).toString("base64").replace(/=+$/, ""), // unpadded
    "",
    // Decodes to 32 bytes, but has non-zero trailing pad bits.
    `${"A".repeat(42)}B=`,
    Buffer.from("short").toString("base64"),
  ];
  try {
    for (const encoded of invalid) {
      writeSecret(dir, "bw_master_password_hmac_key", encoded);
      assert.throws(
        () => loadMasterPasswordHmacKey(dir),
        (error: unknown) => error instanceof Error &&
          error.message === "secrets: HMAC key is invalid" &&
          (encoded === "" || !error.message.includes(encoded)),
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reports non-missing HMAC secret read failures with a sanitized error", () => {
  const parent = tempDir();
  const file = path.join(parent, "not-a-directory");
  writeFileSync(file, "synthetic");
  try {
    assert.throws(
      () => loadMasterPasswordHmacKey(file),
      (error: unknown) => error instanceof Error && error.message === "secrets: HMAC key could not be loaded",
    );
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("a file source does not keep bytes or export credential environment variables", () => {
  const dir = tempDir();
  const previous = {
    BW_CLIENTSECRET: process.env.BW_CLIENTSECRET,
    BW_PASSWORD: process.env.BW_PASSWORD,
  };
  delete process.env.BW_CLIENTSECRET;
  delete process.env.BW_PASSWORD;
  try {
    writeSecret(dir, CLIENT_SECRET_FILE, "secret");
    const source = fileSource(dir);
    const first = source.loadClientSecret();
    writeSecret(dir, CLIENT_SECRET_FILE, "other");
    const second = source.loadClientSecret();

    first.fill(0);
    assert.deepEqual(second, bytes("other"));
    assert.equal(process.env.BW_CLIENTSECRET, undefined);
    assert.equal(process.env.BW_PASSWORD, undefined);
  } finally {
    restoreEnv("BW_CLIENTSECRET", previous.BW_CLIENTSECRET);
    restoreEnv("BW_PASSWORD", previous.BW_PASSWORD);
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  return mkdtempSync(path.join(tmpdir(), "mcp-secrets-"));
}

function writeSecret(dir: string, name: string, value: string): void {
  writeFileSync(path.join(dir, name), value, { mode: 0o600 });
}

function bytes(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

function restoreEnv(name: "BW_CLIENTSECRET" | "BW_PASSWORD", value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
