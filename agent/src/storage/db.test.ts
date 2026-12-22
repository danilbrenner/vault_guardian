import assert from "node:assert/strict";
import { mkdirSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { agentDbPath, openDatabase, transaction } from "./db.ts";

test("database path and file permissions stay private", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "vault-guardian-db-permissions-"));
  try {
    const dataDir = path.join(dir, "data");
    mkdirSync(dataDir, { mode: 0o755 });
    const file = agentDbPath(dataDir);
    const db = openDatabase(file, 42);
    try {
      assert.equal(statSync(dataDir).mode & 0o777, 0o700);
      assert.equal(statSync(file).mode & 0o777, 0o600);
      assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 2);
    } finally {
      db.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("legacy unscoped message tables migrate to the current schema", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "vault-guardian-db-legacy-"));
  const file = path.join(dir, "legacy.db");
  const legacy = new DatabaseSync(file);
  legacy.exec(`
    CREATE TABLE messages (
      message_id INTEGER PRIMARY KEY,
      reply_to_id INTEGER,
      role TEXT NOT NULL,
      message TEXT NOT NULL,
      received_at TEXT NOT NULL
    );
    INSERT INTO messages VALUES (8, 3, 'assistant', 'legacy reply', '2026-12-12T00:00:00.000Z');
  `);
  legacy.close();

  try {
    const db = openDatabase(file, 42);
    try {
      assert.deepEqual({ ...db.prepare(`
        SELECT chat_id, message_id, reply_to_id, role, message, received_at, processing_status, draft
        FROM messages
      `).get() }, {
        chat_id: 42,
        message_id: 8,
        reply_to_id: 3,
        role: "assistant",
        message: "legacy reply",
        received_at: "2026-12-12T00:00:00.000Z",
        processing_status: null,
        draft: null,
      });
    } finally {
      db.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("partially upgraded chat-scoped messages keep their processing state", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "vault-guardian-db-partial-"));
  const file = path.join(dir, "legacy.db");
  const legacy = new DatabaseSync(file);
  legacy.exec(`
    CREATE TABLE messages (
      chat_id INTEGER NOT NULL,
      message_id INTEGER NOT NULL,
      reply_to_id INTEGER,
      role TEXT NOT NULL,
      message TEXT NOT NULL,
      received_at TEXT NOT NULL,
      processing_status TEXT
    );
    INSERT INTO messages VALUES (7, 8, 3, 'user', 'pending message', '2026-12-12T00:00:00.000Z', 'ready');
  `);
  legacy.close();

  try {
    const db = openDatabase(file, 42);
    try {
      assert.deepEqual({ ...db.prepare(`
        SELECT chat_id, message_id, processing_status, draft FROM messages
      `).get() }, {
        chat_id: 7,
        message_id: 8,
        processing_status: "ready",
        draft: null,
      });
    } finally {
      db.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("legacy report fingerprint migration preserves active memory metadata", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "vault-guardian-db-memory-"));
  const file = path.join(dir, "legacy.db");
  const legacy = new DatabaseSync(file);
  legacy.exec(`
    CREATE TABLE report_memory (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      is_deleted INTEGER NOT NULL DEFAULT 0
    );
  `);
  const fingerprint = [
    JSON.stringify(["opaque-z", "critical", "update"]),
    JSON.stringify(["opaque-a", "critical", "rotate"]),
    JSON.stringify(["opaque-z", "critical", "update"]),
  ].join("\n");
  const put = legacy.prepare("INSERT INTO report_memory (key, value, updated_at, is_deleted) VALUES (?, ?, ?, ?)");
  put.run("last_critical_fingerprint", JSON.stringify(fingerprint), "2026-12-12T10:00:00.000Z", 0);
  put.run("last_report_sent_at", JSON.stringify("old timestamp"), "2026-12-12T10:00:00.000Z", 0);
  put.run("user-preference", JSON.stringify("keep"), "2026-12-11T00:00:00.000Z", 0);
  legacy.close();

  try {
    const db = openDatabase(file, 42);
    try {
      const state = db.prepare("SELECT value, updated_at, is_deleted FROM report_memory WHERE key = 'state'").get();
      assert.deepEqual({ ...state }, {
        value: JSON.stringify({ vulnerabilities: ["opaque-a", "opaque-z"] }),
        updated_at: "2026-12-12T10:00:00.000Z",
        is_deleted: 0,
      });
      assert.equal(db.prepare("SELECT 1 FROM report_memory WHERE key LIKE 'last_%'").get(), undefined);
      assert.equal(db.prepare("SELECT value FROM report_memory WHERE key = 'user-preference'").get()?.value, JSON.stringify("keep"));
    } finally {
      db.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an invalid legacy fingerprint does not override an existing state row", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "vault-guardian-db-memory-"));
  const file = path.join(dir, "legacy.db");
  const legacy = new DatabaseSync(file);
  legacy.exec(`
    CREATE TABLE report_memory (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      is_deleted INTEGER NOT NULL DEFAULT 0
    );
  `);
  const put = legacy.prepare("INSERT INTO report_memory (key, value, updated_at, is_deleted) VALUES (?, ?, ?, ?)");
  put.run("last_critical_fingerprint", JSON.stringify("not json lines"), "2026-12-12T10:00:00.000Z", 0);
  put.run("state", JSON.stringify({ vulnerabilities: ["existing"] }), "2026-12-12T11:00:00.000Z", 0);
  put.run("last_report_summary", JSON.stringify("deleted"), "2026-12-12T12:00:00.000Z", 1);
  legacy.close();

  try {
    const db = openDatabase(file, 42);
    try {
      assert.deepEqual({ ...db.prepare("SELECT value, updated_at FROM report_memory WHERE key = 'state'").get() }, {
        value: JSON.stringify({ vulnerabilities: ["existing"] }),
        updated_at: "2026-12-12T11:00:00.000Z",
      });
      assert.equal(db.prepare("SELECT 1 FROM report_memory WHERE key = 'last_report_summary'").get(), undefined);
    } finally {
      db.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a tombstoned legacy fingerprint is discarded without filling state", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "vault-guardian-db-memory-"));
  const file = path.join(dir, "legacy.db");
  const legacy = new DatabaseSync(file);
  legacy.exec(`
    CREATE TABLE report_memory (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      is_deleted INTEGER NOT NULL DEFAULT 0
    );
  `);
  legacy.prepare("INSERT INTO report_memory (key, value, updated_at, is_deleted) VALUES (?, ?, ?, 1)").run(
    "last_critical_fingerprint",
    JSON.stringify(JSON.stringify(["opaque", "critical", "rotate"])),
    "2026-12-12T10:00:00.000Z",
  );
  legacy.close();

  try {
    const db = openDatabase(file, 42);
    try {
      assert.equal(db.prepare("SELECT 1 FROM report_memory WHERE key = 'state'").get(), undefined);
      assert.equal(db.prepare("SELECT 1 FROM report_memory WHERE key = 'last_critical_fingerprint'").get(), undefined);
    } finally {
      db.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("transactions roll back when their callback fails", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE values_table (value TEXT)");
  try {
    assert.throws(() => transaction(db, () => {
      db.prepare("INSERT INTO values_table VALUES ('temporary')").run();
      throw new Error("failed");
    }), /failed/);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM values_table").get()?.count, 0);
  } finally {
    db.close();
  }
});
