import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { bitwardenCli } from "./cli.ts";
import type { BwResult, BwRunner } from "./runner.ts";
import type { SecretSource } from "../secrets/secrets.ts";

const DATA_DIR = "/var/lib/bw";

test("open, sync, and close keep the token in the process", async () => {
  const runner = openRunner({ statuses: ["locked"], userIds: ["user-1"], unlockKeys: ["sess-1"] });
  const cli = bitwardenCli(runner, DATA_DIR);
  const source = secretSource({ masterPassword: bytes("master-password") });

  await cli.open(undefined, source);
  assert.deepEqual(source.loaded, ["master password"]);
  assertWiped(source.buffers);
  await cli.sync(undefined);
  await cli.close(undefined);
  await assert.rejects(() => cli.sync(undefined), /not open/);

  assert.deepEqual(runner.calls, ["status", "unlock --passwordenv BW_PASSWORD --raw", "sync", "lock"]);
  assert.deepEqual(runner.lockedWith, ["sess-1"]);
  assert.equal(runner.calls.join(" ").includes("sess-1"), false);
});

test("login and unlock put secrets only in the matching child env", async () => {
  const runner = openRunner({
    statuses: ["unauthenticated", "locked"],
    userIds: ["", "user-after-login"],
    unlockKeys: ["sess-1"],
  });
  const cli = bitwardenCli(runner, DATA_DIR);
  const source = secretSource({
    clientId: bytes("client-id"),
    clientSecret: bytes("client-secret"),
    masterPassword: bytes("master-password"),
  });

  await cli.open(undefined, source);
  assert.deepEqual(source.loaded, ["client id", "client secret", "master password"]);
  assertWiped(source.buffers);
  assert.deepEqual(runner.calls, ["status", "login --apikey", "status", "unlock --passwordenv BW_PASSWORD --raw"]);
  assert.deepEqual(runner.envs[1], [
    "BITWARDENCLI_APPDATA_DIR=/var/lib/bw",
    "BW_CLIENTID=client-id",
    "BW_CLIENTSECRET=client-secret",
  ]);
  assert.deepEqual(runner.envs[3], [
    "BITWARDENCLI_APPDATA_DIR=/var/lib/bw",
    "BW_PASSWORD=master-password",
  ]);
  await cli.close(undefined);
});

test("status never sends the session, and a failed close still drops it", async () => {
  const runner = openRunner({
    statuses: ["locked", "locked"],
    userIds: ["user-1", "user-1"],
    unlockKeys: ["sess-1"],
  });
  const cli = bitwardenCli(runner, DATA_DIR);
  await cli.open(undefined, fullSecrets());
  const status = await cli.status(undefined);
  assert.equal(status.status, "locked");
  assert.equal(status.userId, "user-1");
  const statusEnv = runner.envs.at(-1) ?? [];
  assert.equal(statusEnv.some((entry) => entry.startsWith("BW_SESSION=") || entry.startsWith("BW_PASSWORD=")), false);

  runner.lockErr = new Error("lock failed");
  await assert.rejects(() => cli.close(undefined), (err) => {
    assert.ok(err instanceof Error);
    assert.match(err.message, /lock failed/);
    assert.equal(err.message.includes("sess-1"), false);
    return true;
  });
  await assert.rejects(() => cli.sync(undefined), /not open/);
});

test("open does not retry, replace a token, or unlock an open vault", async () => {
  const unlocked = openRunner({ statuses: ["unlocked"], userIds: ["user-1"] });
  const source = secretSource();
  await bitwardenCli(unlocked, DATA_DIR).open(undefined, source);
  assert.deepEqual(source.loaded, []);
  assert.deepEqual(unlocked.calls, ["status"]);

  const failed = openRunner({ statuses: ["locked"], userIds: ["user-1"], unlockErr: new Error("bad password") });
  await assert.rejects(() => bitwardenCli(failed, DATA_DIR).open(undefined, fullSecrets()), (err) => {
    assert.ok(err instanceof Error);
    assert.equal(err.message.includes("master-password"), false);
    return true;
  });
  assert.deepEqual(failed.calls, ["status", "unlock --passwordenv BW_PASSWORD --raw"]);
  assert.deepEqual(failed.lockedWith, []);

  const twice = openRunner({
    statuses: ["locked", "locked"],
    userIds: ["user-1", "user-1"],
    unlockKeys: ["sess-1", "sess-2"],
  });
  const cli = bitwardenCli(twice, DATA_DIR);
  await cli.open(undefined, fullSecrets());
  await assert.rejects(() => cli.open(undefined, fullSecrets()), /already open/);
  assert.equal(twice.calls.filter((call) => call.startsWith("unlock")).length, 1);
  await cli.close(undefined);
  await cli.open(undefined, fullSecrets());
  await cli.close(undefined);
  assert.deepEqual(twice.lockedWith, ["sess-1", "sess-2"]);
});

test("unlock output and an empty master password do not leak", async () => {
  const unexpected = openRunner({ statuses: ["locked"], userIds: ["user-1"] });
  const run = unexpected.run.bind(unexpected);
  unexpected.run = async (signal, args, env) => {
    if (args.join(" ") === "unlock --passwordenv BW_PASSWORD --raw") return ok("export BW_SESSION=\"secret-key\"\n");
    return run(signal, args, env);
  };
  await assert.rejects(() => bitwardenCli(unexpected, DATA_DIR).open(undefined, fullSecrets()), (err) => {
    assert.ok(err instanceof Error);
    assert.equal(err.message.includes("secret-key"), false);
    assert.equal(err.message.includes("BW_SESSION"), false);
    assert.equal(err.message.includes("master-password"), false);
    return true;
  });

  const empty = openRunner({ statuses: ["locked"], userIds: ["user-1"] });
  await assert.rejects(
    () => bitwardenCli(empty, DATA_DIR).open(undefined, secretSource({ masterPassword: new Uint8Array() })),
    /master password is required/,
  );
  assert.deepEqual(empty.calls, ["status"]);
});

test("a canceled open makes no calls, and a newline in a secret is not echoed", async () => {
  const runner = openRunner({});
  const signal = AbortSignal.abort(new Error("canceled"));
  await assert.rejects(() => bitwardenCli(runner, DATA_DIR).open(signal, fullSecrets()), /canceled/);
  assert.deepEqual(runner.calls, []);

  const login = openRunner({ statuses: ["unauthenticated"], userIds: [""] });
  const source = secretSource({ clientId: bytes("id"), clientSecret: bytes("sec\nret") });
  await assert.rejects(() => bitwardenCli(login, DATA_DIR).open(undefined, source), (err) => {
    assert.ok(err instanceof Error);
    assert.equal(err.message.includes("sec"), false);
    return true;
  });
  assert.deepEqual(login.calls, ["status"]);
  await assert.rejects(() => bitwardenCli({
    async run() {
      return { stdout: new Uint8Array(), stderr: new Uint8Array(), exitCode: 0 };
    },
  }, "").status(undefined), /data dir is required/);
});

test("command and parse errors omit stdout", async () => {
  const password = "stdout-password";
  const failed = scriptRunner([], []);
  const runFailed = failed.run.bind(failed);
  failed.run = async (signal, args, env) => {
    if (args.join(" ") === "list items") return { stdout: bytes(password), stderr: bytes("locked"), exitCode: 1 };
    return runFailed(signal, args, env);
  };
  await assert.rejects(() => readOpen(bitwardenCli(failed, DATA_DIR)), (err) => {
    assert.ok(err instanceof Error);
    assert.equal(err.message.includes(password), false);
    assert.match(err.message, /locked/);
    return true;
  });

  const bad = scriptRunner([], []);
  const runBad = bad.run.bind(bad);
  bad.run = async (signal, args, env) => {
    if (args.join(" ") === "list items") return { stdout: bytes("not-json-password"), stderr: bytes(""), exitCode: 0 };
    return runBad(signal, args, env);
  };
  await assert.rejects(() => readOpen(bitwardenCli(bad, DATA_DIR)), (err) => {
    assert.ok(err instanceof Error);
    assert.equal(err.message.includes("not-json-password"), false);
    return true;
  });
});

test("read copies the username and drops secrets", async () => {
  const now = new Date("2024-01-31T00:00:00.000Z");
  const password = "cur\"rent\\secret";
  const items = await readItems([
    item("github", { username: "d@example.com", password, passwordRevisionDate: "2024-01-01T00:00:00.000Z", folderId: "folder-1" }),
    item("legacy", { username: "legacy-user", password: "legacy-secret", creationDate: "2023-12-01T00:00:00.000Z" }),
    item("empty", { username: "empty-user", password: "" }),
    item("null-password", { username: "n", password: null }),
    item("no-login", {}),
    item("trashed", { password: "trash-secret", deletedDate: "2024-01-01T00:00:00.000Z" }),
    { id: "note", name: "Note", type: 2, notes: "note-type-secret" },
    item("unknown", { password: "unknown-secret", passwordRevisionDate: "2024-01-21T00:00:00.000Z", folderId: "missing-folder-id" }),
    item("future", { password: "future-secret", passwordRevisionDate: "2024-02-01T00:00:00.000Z" }),
  ], [{ id: "folder-1", name: "Work" }, { id: "", name: "ignored" }], now);

  assert.deepEqual(items.map((entry) => entry.id), ["github", "legacy", "unknown", "future"]);
  assert.equal(items[0]?.username, "d@example.com");
  assert.equal(items[0]?.folder, "Work");
  assert.equal(items[0]?.age_days, 30);
  assert.equal(items[1]?.folder, null);
  assert.equal(items[1]?.age_days, 61);
  assert.equal(items[2]?.folder, null);
  assert.equal(items[2]?.age_days, 10);
  assert.equal(items[3]?.age_days, 0);
  const encoded = JSON.stringify(items);
  for (const secret of [password, "legacy-secret", "unknown-secret", "future-secret", "trash-secret", "totp-secret", "note-secret"]) {
    assert.equal(encoded.includes(secret), false, secret);
  }
  assert.equal(encoded.includes("masked_username"), false);
  assert.equal(encoded.includes("\"password\""), false);
});

test("age uses passwordRevisionDate, then creationDate, and not revisionDate", async () => {
  const now = new Date("2024-01-31T00:00:00Z");
  const cases: Array<[string, string, number]> = [
    ["2024-01-30T00:00:00Z", "exact day", 1],
    ["2024-01-30T00:00:00.000000001Z", "just under a day", 0],
    ["2024-01-01T00:00:00.000Z", "millis", 30],
    ["2024-01-31T00:00:00Z", "equal", 0],
  ];
  for (const [when, name, want] of cases) {
    const items = await readItems([
      item("a", { password: "boundary-secret", passwordRevisionDate: when, creationDate: "2019-01-01T00:00:00Z" }),
    ], [], now);
    assert.equal(items[0]?.age_days, want, name);
  }

  await assert.rejects(() => readItems([
    item("nodate", { password: "nodate-secret", revisionDate: "2024-01-30T00:00:00.000Z" }),
  ], [], now), (err) => {
    assert.ok(err instanceof Error);
    assert.match(err.message, /nodate/);
    assert.match(err.message, /missing passwordRevisionDate/);
    assert.equal(err.message.includes("nodate-secret"), false);
    return true;
  });
  await assert.rejects(() => readItems([
    item("bad", { password: "bad-secret", passwordRevisionDate: "yesterday" }),
  ], [], now), (err) => {
    assert.ok(err instanceof Error);
    assert.match(err.message, /bad/);
    assert.match(err.message, /passwordRevisionDate/);
    assert.equal(err.message.includes("bad-secret"), false);
    return true;
  });
});

test("open, sync, read, and close is one session", async () => {
  const password = "aA1!bcDE";
  const username = "danil@gmail.com";
  const now = new Date("2024-01-31T00:00:00Z");
  const runner = scriptRunner(
    [item("github", {
      username,
      password,
      passwordRevisionDate: "2024-01-01T00:00:00Z",
      folderId: "folder-1",
      creationDate: "2020-01-01T00:00:00Z",
    })],
    [{ id: "folder-1", name: "Work" }],
  );
  const cli = bitwardenCli(runner, DATA_DIR);
  await cli.open(undefined, fullSecrets());
  await cli.sync(undefined);
  const items = await cli.read(undefined, now);
  await cli.close(undefined);
  await assert.rejects(() => cli.sync(undefined), /not open/);

  assert.equal(items[0]?.username, username);
  assert.equal(items[0]?.folder, "Work");
  assert.equal(items[0]?.age_days, 30);
  assert.equal(items[0]?.length, password.length);
  assert.equal(items[0]?.entropy, 24);
  assert.equal(items[0]?.strength, "Weak");
  assert.equal(items[0]?.hash, createHash("sha256").update(password).update("user-1").digest("hex"));
  const encoded = JSON.stringify(items);
  assert.equal(encoded.includes(password), false);
  assert.equal(encoded.includes("masked_username"), false);
  assert.deepEqual(runner.calls, ["status", "unlock --passwordenv BW_PASSWORD --raw", "sync", "list folders", "list items", "lock"]);
});

test("reported length counts Unicode code points", async () => {
  const password = `aA1!${"😀".repeat(2)}${"a".repeat(6)}`;
  const items = await readItems([
    item("marked", {
      username: "login@example.test",
      password,
      passwordRevisionDate: "2024-01-01T00:00:00Z",
    }),
  ], [], new Date("2024-01-31T00:00:00Z"));
  assert.equal(password.length, 14);
  assert.equal(items[0]?.length, 12);
  assert.equal(items[0]?.strength, "Moderate");
  assert.equal(JSON.stringify(items).includes(password), false);
});

test("read lists folders before items and rejects a closed or canceled read", async () => {
  const runner = scriptRunner([], []);
  const cli = bitwardenCli(runner, DATA_DIR);
  await assert.rejects(() => cli.read(undefined, new Date("2024-01-31T00:00:00Z")), /not open/);
  assert.equal(runner.calls.length, 0);

  await cli.open(undefined, fullSecrets());
  await assert.rejects(() => cli.read(undefined, new Date(Number.NaN)), /now is zero/);
  const signal = AbortSignal.abort(new Error("canceled"));
  await assert.rejects(() => cli.read(signal, new Date("2024-01-31T00:00:00Z")), /canceled/);
  await cli.read(undefined, new Date("2024-01-31T00:00:00Z"));
  assert.deepEqual(runner.calls.filter((call) => call.startsWith("list")), ["list folders", "list items"]);

  const folders = scriptRunner([], []);
  const runFolders = folders.run.bind(folders);
  folders.run = async (signal, args, env) => {
    if (args.join(" ") === "list folders") return fail("folders down");
    return runFolders(signal, args, env);
  };
  await assert.rejects(() => readOpen(bitwardenCli(folders, DATA_DIR)), /list folders/);
  assert.equal(folders.calls.includes("list items"), false);
});

type RecordedRunner = BwRunner & {
  calls: string[];
  envs: string[][];
  lockedWith: string[];
  lockErr?: Error;
};

function openRunner(options: {
  statuses?: string[];
  userIds?: string[];
  unlockKeys?: string[];
  unlockErr?: Error;
  lockErr?: Error;
}): RecordedRunner {
  const statuses = options.statuses ?? [];
  const userIds = options.userIds ?? [];
  const unlockKeys = options.unlockKeys ?? [];
  let statusN = 0;
  let unlockN = 0;
  const calls: string[] = [];
  const envs: string[][] = [];
  const lockedWith: string[] = [];
  const runner: RecordedRunner = {
    calls,
    envs,
    lockedWith,
    lockErr: options.lockErr,
    async run(_signal, args, env) {
      const cmd = args.join(" ");
      calls.push(cmd);
      envs.push([...env]);
      if (cmd === "status") {
        if (env.some((entry) => entry.startsWith("BW_SESSION=") || entry.startsWith("BW_PASSWORD=") || entry.startsWith("BW_CLIENTSECRET="))) {
          return fail("status saw a secret");
        }
        const status = statuses[statusN] ?? "";
        const userId = userIds[statusN] ?? "";
        statusN++;
        const body = userId === ""
          ? `{"status":"${status}","serverUrl":"https://bw.example","userId":null}`
          : `{"status":"${status}","serverUrl":"https://bw.example","userId":"${userId}"}`;
        return ok(body);
      }
      if (cmd === "login --apikey") return ok("");
      if (cmd === "unlock --passwordenv BW_PASSWORD --raw") {
        if (options.unlockErr) return fail(options.unlockErr.message);
        const key = unlockKeys[unlockN++];
        return ok(`${key ?? ""}\n`);
      }
      if (cmd === "lock") {
        const token = env.find((entry) => entry.startsWith("BW_SESSION="))?.slice("BW_SESSION=".length);
        if (token) lockedWith.push(token);
        if (runner.lockErr) return fail(runner.lockErr.message);
        return ok("");
      }
      if (cmd === "sync" || cmd === "list folders" || cmd === "list items") return ok(cmd.startsWith("list") ? "[]" : "");
      return fail(`unexpected ${cmd}`);
    },
  };
  return runner;
}

function scriptRunner(items: unknown[], folders: unknown[]): RecordedRunner {
  const runner = openRunner({ statuses: ["locked"], userIds: ["user-1"], unlockKeys: ["sess-1"] });
  const run = runner.run.bind(runner);
  runner.run = async (signal, args, env) => {
    const cmd = args.join(" ");
    if (cmd === "list folders" || cmd === "list items") {
      runner.calls.push(cmd);
      runner.envs.push([...env]);
      return ok(JSON.stringify(cmd === "list folders" ? folders : items));
    }
    return run(signal, args, env);
  };
  return runner;
}

function ok(text: string): BwResult {
  return { stdout: bytes(text), stderr: bytes(""), exitCode: 0 };
}

function fail(message: string): BwResult {
  return { stdout: bytes(""), stderr: bytes(message), exitCode: 1 };
}

function secretSource(values: {
  clientId?: Uint8Array;
  clientSecret?: Uint8Array;
  masterPassword?: Uint8Array;
} = {}): SecretSource & { loaded: string[]; buffers: Uint8Array[] } {
  const loaded: string[] = [];
  const buffers: Uint8Array[] = [];
  const load = (name: string, value: Uint8Array | undefined) => {
    loaded.push(name);
    const copy = Uint8Array.from(value ?? new Uint8Array());
    buffers.push(copy);
    return copy;
  };
  return {
    loaded,
    buffers,
    loadClientId: () => load("client id", values.clientId),
    loadClientSecret: () => load("client secret", values.clientSecret),
    loadMasterPassword: () => load("master password", values.masterPassword),
  };
}

function fullSecrets(): SecretSource {
  return secretSource({
    clientId: bytes("client-id"),
    clientSecret: bytes("client-secret"),
    masterPassword: bytes("master-password"),
  });
}

function assertWiped(buffers: Uint8Array[]): void {
  for (const buffer of buffers) assert.equal(buffer.every((value) => value === 0), true);
}

function bytes(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

function item(id: string, fields: Record<string, unknown>): Record<string, unknown> {
  const login = Object.hasOwn(fields, "password") || Object.hasOwn(fields, "username") || Object.hasOwn(fields, "passwordRevisionDate")
    ? {
      username: fields.username,
      password: fields.password,
      passwordRevisionDate: fields.passwordRevisionDate ?? null,
    }
    : undefined;
  return {
    id,
    name: id,
    type: 1,
    folderId: fields.folderId ?? null,
    deletedDate: fields.deletedDate ?? null,
    creationDate: fields.creationDate ?? null,
    revisionDate: fields.revisionDate ?? "2024-01-30T00:00:00.000Z",
    login,
  };
}

async function readItems(items: unknown[], folders: unknown[], now: Date) {
  const runner = scriptRunner(items, folders);
  const cli = bitwardenCli(runner, DATA_DIR);
  await cli.open(undefined, fullSecrets());
  return cli.read(undefined, now);
}

async function readOpen(cli: ReturnType<typeof bitwardenCli>) {
  await cli.open(undefined, fullSecrets());
  return cli.read(undefined, new Date("2024-01-31T00:00:00Z"));
}
