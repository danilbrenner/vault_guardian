// Bitwarden CLI session. The token stays in this process.
// Secrets go only to the matching bw command. Passwords are wiped after metrics.
// Login.username is the Bitwarden username. It is not masked.

import { codePointLength, entropy, hash, strength } from "../metrics/metrics.ts";
import { publicLogin, parseStatus, type Login, type Status } from "../model/model.ts";
import { ExitError, type BwResult, type BwRunner } from "./runner.ts";
import type { SecretSource } from "../secrets/secrets.ts";

const DAY_NS = 86_400_000_000_000n;
const RFC3339_NANO = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/;

export type BitwardenCli = {
  open(signal: AbortSignal | undefined, source: SecretSource): Promise<void>;
  close(signal: AbortSignal | undefined): Promise<void>;
  sync(signal: AbortSignal | undefined): Promise<void>;
  read(signal: AbortSignal | undefined, now: Date): Promise<Login[]>;
  status(signal: AbortSignal | undefined): Promise<Status>;
};

export type BwCommand = "status" | "login" | "unlock" | "sync" | "list folders" | "list items" | "lock";
export type BwFailureKind = "exit" | "runner";
export type BwOutputFailure = "invalid_json" | "invalid_shape";

export class BwCommandError extends Error {
  readonly command: BwCommand | "other";
  readonly failure: BwFailureKind;
  readonly exitCode?: number;

  constructor(
    message: string,
    command: BwCommand | "other",
    failure: BwFailureKind,
    exitCode?: number,
  ) {
    super(message);
    this.name = "BwCommandError";
    this.command = command;
    this.failure = failure;
    this.exitCode = exitCode;
  }
}

export class BwOutputError extends Error {
  readonly command: BwCommand | "other";
  readonly failure: BwOutputFailure;
  readonly fields: string[];
  readonly issueCodes: string[];
  readonly safeOutput?: string;

  constructor(
    message: string,
    command: BwCommand | "other",
    failure: BwOutputFailure,
    details: { fields?: string[]; issueCodes?: string[]; safeOutput?: string } = {},
  ) {
    super(message);
    this.name = "BwOutputError";
    this.command = command;
    this.failure = failure;
    this.fields = details.fields ?? [];
    this.issueCodes = details.issueCodes ?? [];
    this.safeOutput = details.safeOutput;
  }
}

export function bitwardenCli(runner: BwRunner | null, dataDir: string): BitwardenCli {
  let session: Uint8Array | null = null;
  let userId = "";
  let tail: Promise<void> = Promise.resolve();

  function locked<T>(fn: () => Promise<T>): Promise<T> {
    const previous = tail;
    let release!: () => void;
    tail = new Promise((resolve) => {
      release = resolve;
    });
    return previous.then(fn, fn).finally(release);
  }

  async function run(signal: AbortSignal | undefined, args: string[], env: string[]): Promise<Uint8Array> {
    try {
      if (!runner) throw new Error("bw: runner is nil");
      let result: BwResult;
      try {
        result = await runner.run(signal, args, env);
      } catch (err) {
        if (err instanceof ExitError) err.stdout.fill(0);
        const stderr = err instanceof ExitError ? err.stderr : new Uint8Array();
        throw commandError(args, err, stderr, err instanceof ExitError ? err.exitCode : undefined);
      }
      if (result.exitCode !== 0) {
        result.stdout.fill(0);
        throw commandError(args, new ExitError(result.exitCode), result.stderr, result.exitCode);
      }
      return result.stdout;
    } finally {
      wipeStrings(env);
    }
  }

  function baseEnv(): string[] {
    if (dataDir === "") throw new Error("bw: data dir is required");
    if (dataDir.includes("\0") || dataDir.includes("\n") || dataDir.includes("\r")) {
      throw new Error("bw: data dir contains a newline or NUL");
    }
    return [`BITWARDENCLI_APPDATA_DIR=${dataDir}`];
  }

  function sessionEnv(token: Uint8Array): string[] {
    if (token.length === 0) throw new Error("bw: session key is empty");
    return [...baseEnv(), envPair("BW_SESSION", token)];
  }

  async function fetchStatus(signal: AbortSignal | undefined): Promise<Status> {
    const stdout = await run(signal, ["status"], baseEnv());
    try {
      return parseJson(stdout, ["status"], parseStatus);
    } finally {
      stdout.fill(0);
    }
  }

  async function login(signal: AbortSignal | undefined, source: SecretSource): Promise<Status> {
    const clientId = source.loadClientId();
    try {
      if (clientId.length === 0) throw new Error("secrets: client id is empty");
      const clientSecret = source.loadClientSecret();
      try {
        if (clientSecret.length === 0) throw new Error("bw login: client id and client secret are required");
        await run(signal, ["login", "--apikey"], [
          ...baseEnv(),
          envPair("BW_CLIENTID", clientId),
          envPair("BW_CLIENTSECRET", clientSecret),
        ]);
      } finally {
        clientSecret.fill(0);
      }
    } finally {
      clientId.fill(0);
    }
    return fetchStatus(signal);
  }

  async function unlock(signal: AbortSignal | undefined, source: SecretSource): Promise<Uint8Array> {
    const masterPassword = source.loadMasterPassword();
    let stdout: Uint8Array | null = null;
    try {
      if (masterPassword.length === 0) throw new Error("bw unlock: master password is required");
      stdout = await run(signal, ["unlock", "--passwordenv", "BW_PASSWORD", "--raw"], [
        ...baseEnv(),
        envPair("BW_PASSWORD", masterPassword),
      ]);
      return sessionKey(stdout);
    } finally {
      stdout?.fill(0);
      masterPassword.fill(0);
    }
  }

  async function listFolders(signal: AbortSignal | undefined, token: Uint8Array): Promise<Folder[]> {
    const stdout = await run(signal, ["list", "folders"], sessionEnv(token));
    try {
      return parseJson(stdout, ["list", "folders"], parseFolders);
    } finally {
      stdout.fill(0);
    }
  }

  async function listItems(signal: AbortSignal | undefined, token: Uint8Array): Promise<RawItem[]> {
    const stdout = await run(signal, ["list", "items"], sessionEnv(token));
    try {
      return parseJson(stdout, ["list", "items"], parseItems);
    } finally {
      stdout.fill(0);
    }
  }

  return {
    open(signal, source) {
      return locked(async () => {
        throwIfAborted(signal);
        if (!source) throw new Error("bw: secret source is nil");
        if (session?.length) throw new Error("bw: already open");
        let st = await fetchStatus(signal);
        if (st.status === "unauthenticated") st = await login(signal, source);
        if (st.status === "unlocked") {
          userId = st.userId;
          return;
        }
        if (st.status !== "locked") {
          throw new Error(`bw status: expected authenticated, got ${JSON.stringify(st.status)}`);
        }
        const key = await unlock(signal, source);
        session = key;
        userId = st.userId;
      });
    },

    close(signal) {
      return locked(async () => {
        if (!session?.length) {
          userId = "";
          return;
        }
        const token = session;
        session = null;
        userId = "";
        try {
          await run(signal, ["lock"], sessionEnv(token));
        } finally {
          token.fill(0);
        }
      });
    },

    sync(signal) {
      return locked(async () => {
        throwIfAborted(signal);
        if (!session?.length) throw new Error("bw: not open");
        await run(signal, ["sync"], sessionEnv(session));
      });
    },

    read(signal, now) {
      return locked(async () => {
        throwIfAborted(signal);
        if (!session?.length) throw new Error("bw: not open");
        if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw new Error("bw: now is zero");
        const token = session;
        const folders = await listFolders(signal, token);
        const items = await listItems(signal, token);
        return projectItems(items, folderNames(folders), nowNs(now), userId);
      });
    },

    status(signal) {
      throwIfAborted(signal);
      return fetchStatus(signal);
    },
  };
}

type Folder = { id: string; name: string };

type RawItem = {
  id: string;
  name: string;
  folderId: string | null;
  type: number;
  deletedDate: string | null;
  creationDate: string | null;
  username: string;
  password: Uint8Array | null;
  passwordRevisionDate: string | null;
};

function projectItems(items: RawItem[], names: Map<string, string>, now: bigint, userId: string): Login[] {
  const out: Login[] = [];
  for (const item of items) {
    const password = item.password;
    item.password = null;
    try {
      if (item.type !== 1 || item.deletedDate !== null || !password?.length) continue;
      const text = new TextDecoder().decode(password);
      const changed = passwordChanged(item.id, item.passwordRevisionDate, item.creationDate);
      out.push(publicLogin({
        id: item.id,
        name: item.name,
        username: item.username,
        folder: lookupFolder(item.folderId, names),
        age_days: ageDays(changed, now),
        length: codePointLength(text),
        entropy: entropy(text),
        strength: strength(text),
        hash: hash(text, userId),
      }));
    } finally {
      password?.fill(0);
    }
  }
  return out;
}

function passwordChanged(id: string, revision: string | null, creation: string | null): bigint {
  let raw = revision?.trim() ?? "";
  let field = "passwordRevisionDate";
  if (raw === "") {
    raw = creation?.trim() ?? "";
    field = "creationDate";
  }
  if (raw === "") throw new Error(`bw: item ${id}: missing passwordRevisionDate and creationDate`);
  try {
    return parseInstant(raw);
  } catch {
    throw new Error(`bw: item ${id}: ${field}: invalid date`);
  }
}

function ageDays(changed: bigint, now: bigint): number {
  if (now <= changed) return 0;
  return Number((now - changed) / DAY_NS);
}

function parseInstant(raw: string): bigint {
  const match = RFC3339_NANO.exec(raw);
  if (!match) throw new Error("invalid date");
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fraction = match[7] ?? "";
  const zone = match[8] ?? "Z";
  const ms = Date.UTC(year, month - 1, day, hour, minute, second);
  const check = new Date(ms);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute ||
    check.getUTCSeconds() !== second
  ) {
    throw new Error("invalid date");
  }
  const fractionNs = BigInt((fraction + "000000000").slice(0, 9));
  return BigInt(ms) * 1_000_000n + fractionNs - offsetNs(zone);
}

function offsetNs(zone: string): bigint {
  if (zone === "Z") return 0n;
  const sign = zone.startsWith("-") ? -1n : 1n;
  const hours = BigInt(zone.slice(1, 3));
  const minutes = BigInt(zone.slice(4, 6));
  return sign * (hours * 3_600n + minutes * 60n) * 1_000_000_000n;
}

function nowNs(now: Date): bigint {
  return BigInt(now.getTime()) * 1_000_000n;
}

function folderNames(folders: Folder[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const folder of folders) {
    if (folder.id !== "") names.set(folder.id, folder.name);
  }
  return names;
}

function lookupFolder(id: string | null, names: Map<string, string>): string | null {
  if (!id) return null;
  const name = names.get(id);
  return name === undefined ? null : name;
}

function parseFolders(value: unknown): Folder[] {
  if (!Array.isArray(value)) throw new Error("not an array");
  return value.map((entry) => {
    const record = recordOf(entry);
    return {
      id: stringField(record, "id"),
      name: stringField(record, "name"),
    };
  });
}

function parseItems(value: unknown): RawItem[] {
  if (!Array.isArray(value)) throw new Error("not an array");
  const items: RawItem[] = [];
  try {
    for (const entry of value) {
      const record = recordOf(entry);
      const login = record.login == null ? null : recordOf(record.login, "login");
      items.push({
        id: stringField(record, "id"),
        name: stringField(record, "name"),
        folderId: optionalString(record, "folderId"),
        type: typeof record.type === "number" ? record.type : 0,
        deletedDate: optionalString(record, "deletedDate"),
        creationDate: optionalString(record, "creationDate"),
        username: login ? stringField(login, "username") : "",
        password: passwordBytes(login),
        passwordRevisionDate: login ? optionalString(login, "passwordRevisionDate") : null,
      });
    }
    return items;
  } catch (err) {
    for (const item of items) item.password?.fill(0);
    throw err;
  }
}

function passwordBytes(login: Record<string, unknown> | null): Uint8Array | null {
  if (!login || !Object.hasOwn(login, "password") || login.password == null) return null;
  if (typeof login.password !== "string") throw new Error("password is not a string");
  const bytes = new TextEncoder().encode(login.password);
  login.password = "";
  return bytes.length === 0 ? null : bytes;
}

function recordOf(value: unknown, field?: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(field ? `${field}: not an object` : "not an object");
  }
  return value as Record<string, unknown>;
}

function stringField(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (value == null) return "";
  if (typeof value !== "string") throw new Error(`${key} is not a string`);
  return value;
}

function optionalString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  if (value == null) return null;
  if (typeof value !== "string") throw new Error(`${key}: expected a string`);
  return value;
}

function parseJson<T>(stdout: Uint8Array, args: string[], parse: (value: unknown) => T): T {
  const command = bwCommand(args);
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(stdout).toString("utf8"));
  } catch {
    const safeOutput = command === "status" ? `invalid JSON (${stdout.byteLength} bytes)` : undefined;
    throw new BwOutputError(`bw ${args.join(" ")}: parse json`, command, "invalid_json", { safeOutput });
  }
  try {
    return parse(value);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    const issues = validationIssues(err, command);
    if (command === "status") issues.safeOutput = safeStatusOutput(value);
    throw new BwOutputError(`bw ${args.join(" ")}: ${detail}`, command, "invalid_shape", issues);
  }
}

const statusFields = new Set(["serverUrl", "lastSync", "userEmail", "userId", "status"]);
const knownStatusValues = new Set(["locked", "unlocked", "unauthenticated"]);

function validationIssues(
  error: unknown,
  command: BwCommand | "other",
): { fields: string[]; issueCodes: string[]; safeOutput?: string } {
  if (
    typeof error !== "object" ||
    error === null ||
    !("issues" in error) ||
    !Array.isArray(error.issues)
  ) {
    return { fields: [], issueCodes: [] };
  }
  const allowedFields = command === "status" ? statusFields : new Set<string>();
  const fields = new Set<string>();
  const issueCodes = new Set<string>();
  for (const issue of error.issues) {
    if (typeof issue !== "object" || issue === null) continue;
    if ("path" in issue && Array.isArray(issue.path)) {
      const field = issue.path.map(String).join(".");
      if (allowedFields.has(field)) fields.add(field);
    }
    if ("code" in issue && typeof issue.code === "string") issueCodes.add(issue.code);
  }
  return { fields: [...fields].sort(), issueCodes: [...issueCodes].sort() };
}

function safeStatusOutput(value: unknown): string {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return JSON.stringify({ output_type: jsonType(value) });
  }
  const record = value as Record<string, unknown>;
  const output: Record<string, string> = {};
  for (const field of statusFields) {
    if (!Object.hasOwn(record, field)) continue;
    const fieldValue = record[field];
    if (field === "userEmail" || field === "userId" || field === "serverUrl") {
      output[field] = fieldValue === null ? "null" : `<redacted:${jsonType(fieldValue)}>`;
    } else if (field === "status" && typeof fieldValue === "string" && knownStatusValues.has(fieldValue)) {
      output[field] = fieldValue;
    } else {
      output[field] = jsonType(fieldValue);
    }
  }
  const unknownFieldCount = Object.keys(record).filter((field) => !statusFields.has(field)).length;
  if (unknownFieldCount > 0) output.other_field_count = String(unknownFieldCount);
  return JSON.stringify(output);
}

function jsonType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function sessionKey(stdout: Uint8Array): Uint8Array {
  const key = Uint8Array.from(trimSpace(stdout));
  const text = Buffer.from(key).toString("utf8");
  if (key.length === 0 || /[\r\n "]/.test(text) || text.includes("BW_SESSION")) {
    key.fill(0);
    throw new Error("bw unlock: unexpected session output");
  }
  return key;
}

function trimSpace(bytes: Uint8Array): Uint8Array {
  let start = 0;
  let end = bytes.length;
  while (start < end && isSpace(bytes[start] ?? 0)) start++;
  while (end > start && isSpace(bytes[end - 1] ?? 0)) end--;
  return bytes.subarray(start, end);
}

function isSpace(value: number): boolean {
  return value === 0x20 || value === 0x09 || value === 0x0a || value === 0x0b || value === 0x0c || value === 0x0d;
}

function envPair(key: string, value: Uint8Array): string {
  if (value.includes(0) || value.includes(0x0a) || value.includes(0x0d)) {
    throw new Error(`bw: ${key} contains a newline or NUL`);
  }
  return `${key}=${Buffer.from(value).toString("utf8")}`;
}

function commandError(args: string[], err: unknown, stderr: Uint8Array, exitCode?: number): Error {
  const detail = stderrText(stderr);
  const message = err instanceof Error ? err.message : String(err);
  const head = `bw ${args.join(" ")}`;
  return new BwCommandError(
    detail === "" ? `${head}: ${message}` : `${head}: ${message}: ${detail}`,
    bwCommand(args),
    exitCode === undefined ? "runner" : "exit",
    exitCode,
  );
}

function bwCommand(args: string[]): BwCommand | "other" {
  const command = args[0] === "list" ? `${args[0]} ${args[1] ?? ""}` : args[0];
  switch (command) {
    case "status":
    case "login":
    case "unlock":
    case "sync":
    case "list folders":
    case "list items":
    case "lock":
      return command;
    default:
      return "other";
  }
}

function stderrText(stderr: Uint8Array): string {
  let start = 0;
  let end = stderr.length;
  while (start < end && isSpace(stderr[start] ?? 0)) start++;
  while (end > start && isSpace(stderr[end - 1] ?? 0)) end--;
  return Buffer.from(stderr.subarray(start, Math.min(end, start + 512))).toString("utf8");
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error) throw signal.reason;
  throw new Error("canceled");
}

function wipeStrings(env: string[]): void {
  for (let i = 0; i < env.length; i++) env[i] = "";
}
