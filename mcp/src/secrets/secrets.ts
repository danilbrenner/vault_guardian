// Bitwarden credentials are read from Docker secret files on demand.
// The source keeps the directory path only. It does not keep credential bytes
// and does not export them as environment variables.

import { readFileSync } from "node:fs";
import path from "node:path";

const CLIENT_ID_FILE = "bw_client_id";
const CLIENT_SECRET_FILE = "bw_client_secret";
const MASTER_PASSWORD_FILE = "bw_master_password";
const MASTER_PASSWORD_HMAC_KEY_FILE = "bw_master_password_hmac_key";

export type SecretSource = {
  loadClientId(): Uint8Array;
  loadClientSecret(): Uint8Array;
  loadMasterPassword(): Uint8Array;
};

export function fileSource(dir: string): SecretSource {
  return {
    loadClientId: () => readSecret(dir, CLIENT_ID_FILE),
    loadClientSecret: () => readSecret(dir, CLIENT_SECRET_FILE),
    loadMasterPassword: () => readSecret(dir, MASTER_PASSWORD_FILE),
  };
}

// The HMAC key is optional, unlike the credentials used by Bitwarden itself.
// Its content is never included in errors.
export function loadMasterPasswordHmacKey(dir: string): Uint8Array | undefined {
  if (dir === "") throw new Error("secrets: HMAC key could not be loaded");

  let raw: Buffer;
  try {
    raw = readFileSync(path.join(dir, MASTER_PASSWORD_HMAC_KEY_FILE));
  } catch (err) {
    if (isMissingFile(err)) return undefined;
    throw new Error("secrets: HMAC key could not be loaded");
  }

  let decoded: Buffer | undefined;
  try {
    const encoded = raw.toString("latin1", 0, trimOneNewline(raw).length);
    decoded = Buffer.from(encoded, "base64");
    if (decoded.toString("base64") !== encoded || decoded.length < 32) throw new Error();
    return Uint8Array.from(decoded);
  } catch {
    throw new Error("secrets: HMAC key is invalid");
  } finally {
    decoded?.fill(0);
    raw.fill(0);
  }
}

function readSecret(dir: string, name: string): Uint8Array {
  if (dir === "") throw new Error("secrets: directory is required");
  let raw: Buffer;
  try {
    raw = readFileSync(path.join(dir, name));
  } catch (err) {
    throw new Error(`secrets: read ${name}: ${errorText(err)}`);
  }
  const trimmed = trimOneNewline(raw);
  if (trimmed.length === 0) {
    raw.fill(0);
    throw new Error(`secrets: ${name} is empty`);
  }
  const owned = Uint8Array.from(trimmed);
  raw.fill(0);
  return owned;
}

// Removes one trailing newline, including a preceding CR. Internal newlines stay.
function trimOneNewline(bytes: Uint8Array): Uint8Array {
  if (bytes.length >= 2 && bytes[bytes.length - 2] === 0x0d && bytes[bytes.length - 1] === 0x0a) {
    return bytes.subarray(0, bytes.length - 2);
  }
  if (bytes.length > 0 && bytes[bytes.length - 1] === 0x0a) {
    return bytes.subarray(0, bytes.length - 1);
  }
  return bytes;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isMissingFile(err: unknown): boolean {
  return typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT";
}
