import { chmodSync, closeSync, mkdirSync, openSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export function agentDbPath(dataDir: string): string {
  return path.join(dataDir, "vault-guardian.db");
}

export function openDatabase(file: string, chatId: number): DatabaseSync {
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const fd = openSync(file, "a", 0o600);
  closeSync(fd);
  chmodSync(file, 0o600);

  const db = new DatabaseSync(file);
  try {
    chmodSync(file, 0o600);
    migrate(db, chatId);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function transaction(db: DatabaseSync, run: () => void): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    run();
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // The transaction is already closed.
    }
    throw error;
  }
}

function migrate(db: DatabaseSync, chatId: number): void {
  const migrations = [
    () => {
      migrateMessages(db, chatId);
      ensureReportMemory(db);
    },
    () => migrateReportMemory(db),
  ];
  transaction(db, () => {
    const version = Number(db.prepare("PRAGMA user_version").get()?.user_version);
    if (!Number.isInteger(version) || version < 0 || version > migrations.length) {
      throw new Error(`unsupported agent database version: ${version}`);
    }
    for (const [index, migration] of migrations.entries()) {
      if (index < version) continue;
      migration();
      db.exec(`PRAGMA user_version = ${index + 1}`);
    }
  });
}

function migrateMessages(db: DatabaseSync, chatId: number): void {
  const columns = new Set(db.prepare("PRAGMA table_info(messages)").all().map(({ name }) => name));
  if (columns.size === 0) {
    createMessages(db, "messages");
    return;
  }
  if (!columns.has("chat_id")) {
    createMessages(db, "messages_next");
    db.prepare(`
      INSERT INTO messages_next (chat_id, message_id, reply_to_id, role, message, received_at, processing_status, draft)
      SELECT ?, message_id, reply_to_id, role, message, received_at,
        ${columns.has("processing_status") ? "processing_status" : "NULL"},
        ${columns.has("draft") ? "draft" : "NULL"}
      FROM messages
    `).run(chatId);
    db.exec("DROP TABLE messages; ALTER TABLE messages_next RENAME TO messages;");
    return;
  }
  if (!columns.has("processing_status")) {
    db.exec(`ALTER TABLE messages ADD COLUMN processing_status TEXT
      CHECK (processing_status IS NULL OR processing_status IN ('pending', 'ready', 'done'))`);
  }
  if (!columns.has("draft")) db.exec("ALTER TABLE messages ADD COLUMN draft TEXT");
}

function createMessages(db: DatabaseSync, table: string): void {
  db.exec(`
    CREATE TABLE ${table} (
      chat_id INTEGER NOT NULL,
      message_id INTEGER NOT NULL,
      reply_to_id INTEGER,
      role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
      message TEXT NOT NULL,
      received_at TEXT NOT NULL,
      processing_status TEXT CHECK (processing_status IS NULL OR processing_status IN ('pending', 'ready', 'done')),
      draft TEXT,
      PRIMARY KEY (chat_id, message_id)
    )
  `);
}

function ensureReportMemory(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS report_memory (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      is_deleted INTEGER NOT NULL DEFAULT 0
    )
  `);
}

function migrateReportMemory(db: DatabaseSync): void {
  const get = db.prepare("SELECT value, updated_at, is_deleted FROM report_memory WHERE key = ?");
  const legacy = get.get("last_critical_fingerprint");
  if (legacy && typeof legacy === "object" && legacy.is_deleted === 0 && typeof legacy.value === "string") {
    const state = get.get("state");
    if (state === undefined) {
      const vulnerabilities = parseLegacyFingerprint(legacy.value);
      if (vulnerabilities !== undefined && typeof legacy.updated_at === "string") {
        db.prepare(`
          INSERT INTO report_memory (key, value, updated_at, is_deleted)
          VALUES ('state', ?, ?, 0)
        `).run(JSON.stringify({ vulnerabilities }), legacy.updated_at);
      }
    }
  }
  db.prepare(`
    DELETE FROM report_memory
    WHERE key IN ('last_critical_fingerprint', 'last_report_sent_at', 'last_report_summary')
  `).run();
}

function parseLegacyFingerprint(serialized: string): string[] | undefined {
  let fingerprint: unknown;
  try {
    fingerprint = JSON.parse(serialized) as unknown;
  } catch {
    return undefined;
  }
  if (typeof fingerprint !== "string") return undefined;
  const ids: string[] = [];
  for (const line of fingerprint.split(/\r?\n/)) {
    if (line.trim() === "") continue;
    let row: unknown;
    try {
      row = JSON.parse(line) as unknown;
    } catch {
      return undefined;
    }
    if (!Array.isArray(row) || row.length !== 3) return undefined;
    const [id, strength, recommendation] = row;
    if (typeof id !== "string" || id === "" || typeof strength !== "string" || typeof recommendation !== "string") {
      return undefined;
    }
    ids.push(id);
  }
  return [...new Set(ids)].sort();
}
