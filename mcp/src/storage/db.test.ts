import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { migrate, transaction } from "./db.ts";

test("transaction commits and returns the callback result", () => {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec("CREATE TABLE values_table (value TEXT NOT NULL)");
    const result = transaction(database, () => {
      database.prepare("INSERT INTO values_table (value) VALUES (?)").run("committed");
      return "result";
    });

    assert.equal(result, "result");
    assert.deepEqual(
      database.prepare("SELECT value FROM values_table").all().map((row) => ({ ...row })),
      [{ value: "committed" }],
    );
  } finally {
    database.close();
  }
});

test("transaction rolls back callback failures and preserves the original error", () => {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec("CREATE TABLE values_table (value TEXT NOT NULL)");
    const failure = new Error("callback failed");

    assert.throws(
      () => transaction(database, () => {
        database.prepare("INSERT INTO values_table (value) VALUES (?)").run("rolled back");
        throw failure;
      }),
      (error) => error === failure,
    );
    assert.deepEqual(database.prepare("SELECT value FROM values_table").all(), []);
  } finally {
    database.close();
  }
});

test("migrates a legacy database without changing existing important or master-password data", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "mcp-migrations-"));
  const dbPath = path.join(dir, "bw-mcp.db");
  const database = new DatabaseSync(dbPath);
  try {
    database.exec(`
      CREATE TABLE important (
        id TEXT PRIMARY KEY NOT NULL,
        note TEXT NOT NULL
      );
      INSERT INTO important (id, note) VALUES ('legacy-item', 'keep this note');

      CREATE TABLE master_password_snapshots (
        id INTEGER PRIMARY KEY,
        hmac TEXT NOT NULL,
        observed_at TEXT NOT NULL,
        length INTEGER NOT NULL,
        entropy REAL NOT NULL,
        strength TEXT NOT NULL,
        previously_used INTEGER NOT NULL CHECK (previously_used IN (0, 1))
      );
      INSERT INTO master_password_snapshots
        (id, hmac, observed_at, length, entropy, strength, previously_used)
      VALUES (7, '${"a".repeat(64)}', '2026-12-01T10:00:00.000Z', 14, 42.5, 'Strong', 0);

      CREATE TABLE master_password_check (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        last_checked_at TEXT,
        check_status TEXT NOT NULL CHECK (check_status IN ('ok', 'error'))
      );
      INSERT INTO master_password_check (id, last_checked_at, check_status)
      VALUES (1, '2026-12-01T10:00:00.000Z', 'error');
    `);

    migrate(database);

    assert.equal(
      (database.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
      1,
    );
    assert.deepEqual(
      database.prepare("SELECT id, note FROM important").all().map((row) => ({ ...row })),
      [{ id: "legacy-item", note: "keep this note" }],
    );
    assert.deepEqual(
      database.prepare(`
        SELECT id, hmac, observed_at, length, entropy, strength, previously_used
        FROM master_password_snapshots
      `).all().map((row) => ({ ...row })),
      [{
        id: 7,
        hmac: "a".repeat(64),
        observed_at: "2026-12-01T10:00:00.000Z",
        length: 14,
        entropy: 42.5,
        strength: "Strong",
        previously_used: 0,
      }],
    );
    assert.deepEqual(
      database.prepare("SELECT id, last_checked_at, check_status FROM master_password_check")
        .all().map((row) => ({ ...row })),
      [{ id: 1, last_checked_at: "2026-12-01T10:00:00.000Z", check_status: "error" }],
    );
    assert.deepEqual(
      database.prepare(`
        SELECT name FROM sqlite_master
        WHERE type = 'index' AND name = 'master_password_snapshots_hmac'
      `).all().map((row) => ({ ...row })),
      [{ name: "master_password_snapshots_hmac" }],
    );

    migrate(database);
    assert.equal(
      (database.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
      1,
    );
    assert.equal(
      (database.prepare("SELECT COUNT(*) AS count FROM master_password_check").get() as {
        count: number;
      }).count,
      1,
    );
    assert.equal(
      (database.prepare("SELECT COUNT(*) AS count FROM master_password_snapshots").get() as {
        count: number;
      }).count,
      1,
    );
  } finally {
    database.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("creates the complete schema and initial check row for a fresh database", () => {
  const database = new DatabaseSync(":memory:");
  try {
    migrate(database);

    assert.equal(
      (database.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
      1,
    );
    assert.deepEqual(
      database.prepare("SELECT id, last_checked_at, check_status FROM master_password_check")
        .all().map((row) => ({ ...row })),
      [{ id: 1, last_checked_at: null, check_status: "ok" }],
    );
    assert.deepEqual(
      database.prepare(`
        SELECT name FROM sqlite_master
        WHERE type IN ('table', 'index')
          AND name IN ('important', 'master_password_snapshots', 'master_password_check',
            'master_password_snapshots_hmac')
        ORDER BY name
      `).all().map((row) => ({ ...row })),
      [
        { name: "important" },
        { name: "master_password_check" },
        { name: "master_password_snapshots" },
        { name: "master_password_snapshots_hmac" },
      ],
    );
  } finally {
    database.close();
  }
});

test("rolls back all v1 DDL when a legacy table cannot be upgraded", () => {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec(`
      CREATE TABLE master_password_check (id INTEGER PRIMARY KEY, legacy_value TEXT);
      INSERT INTO master_password_check (id, legacy_value) VALUES (1, 'preserve this');
    `);

    assert.throws(() => migrate(database), /has no column named last_checked_at/);
    assert.equal(
      (database.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
      0,
    );
    assert.deepEqual(
      database.prepare("SELECT id, legacy_value FROM master_password_check").all()
        .map((row) => ({ ...row })),
      [{ id: 1, legacy_value: "preserve this" }],
    );
    assert.deepEqual(
      database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all()
        .map((row) => ({ ...row })),
      [{ name: "master_password_check" }],
    );
  } finally {
    database.close();
  }
});

test("rejects a future schema version without changing its data", () => {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec(`
      CREATE TABLE future_data (value TEXT NOT NULL);
      INSERT INTO future_data (value) VALUES ('leave untouched');
      PRAGMA user_version = 42;
    `);

    assert.throws(() => migrate(database), /schema version 42 is newer than supported version 1/);
    assert.equal(
      (database.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
      42,
    );
    assert.deepEqual(
      database.prepare("SELECT value FROM future_data").all().map((row) => ({ ...row })),
      [{ value: "leave untouched" }],
    );
    assert.deepEqual(
      database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all()
        .map((row) => ({ ...row })),
      [{ name: "future_data" }],
    );
  } finally {
    database.close();
  }
});
