// Reply chains live in vault-guardian.db next to the important-item CSV.
// One row is one message. The chain is a recursive CTE over reply_to_id, not a scan of the table.
// A cycle stops the walk. Message text is not logged.

import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export type Role = "user" | "assistant";

export type StoredMessage = {
  messageId: number;
  replyToId: number | null;
  role: Role;
  message: string;
  receivedAt: string;
};

export type ConversationStore = {
  insert(row: StoredMessage): void;
  chain(messageId: number): StoredMessage[];
  list(): StoredMessage[];
  close(): void;
};

export function chainsDbPath(importantPath: string): string {
  return path.join(path.dirname(importantPath), "vault-guardian.db");
}

export function openConversation(file: string): ConversationStore {
  mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE IF NOT EXISTS messages (
      message_id INTEGER PRIMARY KEY,
      reply_to_id INTEGER,
      role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
      message TEXT NOT NULL,
      received_at TEXT NOT NULL
    )
  `);
  const insert = db.prepare(`
    INSERT INTO messages (message_id, reply_to_id, role, message, received_at)
    VALUES (?, ?, ?, ?, ?)
  `);
  const walk = db.prepare(`
    WITH RECURSIVE chain AS (
      SELECT
        message_id,
        reply_to_id,
        role,
        message,
        received_at,
        0 AS depth,
        ',' || message_id || ',' AS seen
      FROM messages
      WHERE message_id = ?

      UNION ALL

      SELECT
        parent.message_id,
        parent.reply_to_id,
        parent.role,
        parent.message,
        parent.received_at,
        chain.depth + 1,
        chain.seen || parent.message_id || ','
      FROM messages AS parent
      JOIN chain ON parent.message_id = chain.reply_to_id
      WHERE instr(chain.seen, ',' || parent.message_id || ',') = 0
    )
    SELECT message_id, reply_to_id, role, message, received_at
    FROM chain
    ORDER BY depth DESC
  `);
  const all = db.prepare(`
    SELECT message_id, reply_to_id, role, message, received_at
    FROM messages
    ORDER BY message_id
  `);
  return {
    insert(row) {
      try {
        insert.run(row.messageId, row.replyToId, row.role, row.message, row.receivedAt);
      } catch {
        throw new Error("conversation message was not stored");
      }
    },
    chain(messageId) {
      return walk.all(messageId).map((row) => {
        const parsed = readRow(row);
        if (!parsed) throw new Error("conversation row is invalid");
        return parsed;
      });
    },
    list() {
      return all.all().map((row) => {
        const parsed = readRow(row);
        if (!parsed) throw new Error("conversation row is invalid");
        return parsed;
      });
    },
    close() {
      db.close();
    },
  };
}

function readRow(row: unknown): StoredMessage | undefined {
  if (typeof row !== "object" || row === null) return undefined;
  if (!("message_id" in row) || typeof row.message_id !== "number") return undefined;
  if (!("role" in row) || (row.role !== "user" && row.role !== "assistant")) return undefined;
  if (!("message" in row) || typeof row.message !== "string") return undefined;
  if (!("received_at" in row) || typeof row.received_at !== "string") return undefined;
  const replyToId = "reply_to_id" in row ? row.reply_to_id : null;
  if (replyToId !== null && typeof replyToId !== "number") return undefined;
  return {
    messageId: row.message_id,
    replyToId,
    role: row.role,
    message: row.message,
    receivedAt: row.received_at,
  };
}
