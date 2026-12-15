// Reply chains live in vault-guardian.db next to the important-item CSV.
// One row is one message. The chain is a recursive CTE over reply_to_id, not a scan of the table.
// A cycle stops the walk. A turn is pending, ready, or done so a replay can resume.
// The database and its directory are private to this user. Message text is not logged.

import { chmodSync, closeSync, mkdirSync, openSync } from "node:fs";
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

export type TurnStatus = "pending" | "ready" | "done";

export type TurnState = {
  status: TurnStatus;
  draft: string | null;
};

export type ConversationStore = {
  insert(row: StoredMessage): void;
  claim(row: StoredMessage): TurnState;
  stage(messageId: number, draft: string): void;
  complete(row: StoredMessage): void;
  chain(messageId: number): StoredMessage[];
  list(): StoredMessage[];
  close(): void;
};

export function chainsDbPath(importantPath: string): string {
  return path.join(path.dirname(importantPath), "vault-guardian.db");
}

export function openConversation(file: string): ConversationStore {
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const fd = openSync(file, "a", 0o600);
  closeSync(fd);
  chmodSync(file, 0o600);
  const db = new DatabaseSync(file);
  chmodSync(file, 0o600);
  db.exec(`
    CREATE TABLE IF NOT EXISTS messages (
      message_id INTEGER PRIMARY KEY,
      reply_to_id INTEGER,
      role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
      message TEXT NOT NULL,
      received_at TEXT NOT NULL
    )
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS turns (
      message_id INTEGER PRIMARY KEY,
      status TEXT NOT NULL CHECK (status IN ('pending', 'ready', 'done')),
      draft TEXT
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
  const insertTurn = db.prepare(`
    INSERT INTO turns (message_id, status, draft) VALUES (?, 'pending', NULL)
  `);
  const turnById = db.prepare(`
    SELECT status, draft FROM turns WHERE message_id = ?
  `);
  const messageById = db.prepare(`
    SELECT message_id FROM messages WHERE message_id = ?
  `);
  const assistantChild = db.prepare(`
    SELECT message_id FROM messages WHERE reply_to_id = ? AND role = 'assistant' LIMIT 1
  `);
  const markReady = db.prepare(`
    UPDATE turns SET status = 'ready', draft = ? WHERE message_id = ? AND status = 'pending'
  `);
  const markDone = db.prepare(`
    INSERT INTO turns (message_id, status, draft) VALUES (?, 'done', NULL)
    ON CONFLICT(message_id) DO UPDATE SET status = 'done', draft = NULL
  `);
  const insertAssistant = db.prepare(`
    INSERT OR IGNORE INTO messages (message_id, reply_to_id, role, message, received_at)
    VALUES (?, ?, ?, ?, ?)
  `);
  const all = db.prepare(`
    SELECT message_id, reply_to_id, role, message, received_at
    FROM messages
    ORDER BY message_id
  `);
  return {
    insert(row) {
      stored(() => {
        insert.run(row.messageId, row.replyToId, row.role, row.message, row.receivedAt);
      });
    },
    claim(row) {
      const saved = turnById.get(row.messageId);
      if (saved) {
        const existing = readTurn(saved);
        if (!existing) throw new Error("conversation row is invalid");
        return existing;
      }
      if (messageById.get(row.messageId)) {
        if (assistantChild.get(row.messageId)) {
          stored(() => {
            markDone.run(row.messageId);
          });
          return { status: "done", draft: null };
        }
        stored(() => {
          insertTurn.run(row.messageId);
        });
        return { status: "pending", draft: null };
      }
      stored(() => {
        transaction(db, () => {
          insert.run(row.messageId, row.replyToId, row.role, row.message, row.receivedAt);
          insertTurn.run(row.messageId);
        });
      });
      return { status: "pending", draft: null };
    },
    stage(messageId, draft) {
      stored(() => {
        const result = markReady.run(draft, messageId);
        if (result.changes !== 1) throw new Error("conversation message was not stored");
      });
    },
    complete(row) {
      if (row.replyToId === null) throw new Error("conversation message was not stored");
      const userMessageId = row.replyToId;
      stored(() => {
        transaction(db, () => {
          insertAssistant.run(row.messageId, row.replyToId, row.role, row.message, row.receivedAt);
          markDone.run(userMessageId);
        });
      });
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

function stored(run: () => void): void {
  try {
    run();
  } catch (err) {
    if (err instanceof Error && err.message === "conversation message was not stored") throw err;
    throw new Error("conversation message was not stored");
  }
}

function transaction(db: DatabaseSync, run: () => void): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    run();
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // The transaction is already closed.
    }
    throw err;
  }
}

function readTurn(row: unknown): TurnState | undefined {
  if (typeof row !== "object" || row === null) return undefined;
  if (!("status" in row) || (row.status !== "pending" && row.status !== "ready" && row.status !== "done")) {
    return undefined;
  }
  const draft = "draft" in row && typeof row.draft === "string" ? row.draft : null;
  return { status: row.status, draft };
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
