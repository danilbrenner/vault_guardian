import type { DatabaseSync } from "node:sqlite";

import { transaction } from "../storage/db.ts";
import { reportStateSchema, type ReportState } from "./schema.ts";

export type ReportMemory = {
  read(): ReportState;
  replace(state: ReportState): void;
};

const UNSCOPED_KEY = "state";

export function openReportMemory(
  db: DatabaseSync,
  chatId: number,
  now = () => new Date().toISOString(),
): ReportMemory {
  adoptUnscoped(db, chatId);
  const key = chatKey(chatId);
  const getValue = db.prepare(`
    SELECT value FROM report_memory
    WHERE key = ?
  `);
  const putValue = db.prepare(`
    INSERT INTO report_memory (key, value, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET
      value = excluded.value,
      updated_at = excluded.updated_at
  `);
  return {
    read() {
      const row = getValue.get(key);
      return row ? reportStateSchema.parse(JSON.parse(String(row.value))) : { vulnerabilities: [] };
    },
    replace(state) {
      putValue.run(key, JSON.stringify(reportStateSchema.parse(state)), now());
    },
  };
}

function chatKey(chatId: number): string {
  return `chat:${chatId}`;
}

function adoptUnscoped(db: DatabaseSync, chatId: number): void {
  const key = chatKey(chatId);
  if (db.prepare("SELECT 1 AS present FROM report_memory WHERE key = ?").get(key)) return;
  const row = db.prepare("SELECT value, updated_at FROM report_memory WHERE key = ?").get(UNSCOPED_KEY);
  if (!row || knownOwner(db) !== chatId) return;
  const value = String(row.value);
  const updatedAt = String(row.updated_at);
  reportStateSchema.parse(JSON.parse(value));
  transaction(db, () => {
    if (db.prepare("SELECT 1 AS present FROM report_memory WHERE key = ?").get(key)) return;
    db.prepare(`
      INSERT INTO report_memory (key, value, updated_at)
      VALUES (?, ?, ?)
    `).run(key, value, updatedAt);
    db.prepare("DELETE FROM report_memory WHERE key = ?").run(UNSCOPED_KEY);
  });
}

function knownOwner(db: DatabaseSync): number | undefined {
  if (!db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'messages'").get()) {
    return undefined;
  }
  const rows = db.prepare("SELECT DISTINCT chat_id FROM messages").all();
  if (rows.length !== 1) return undefined;
  const row = rows[0];
  if (typeof row !== "object" || row === null || !("chat_id" in row) || typeof row.chat_id !== "number") {
    return undefined;
  }
  return row.chat_id;
}
