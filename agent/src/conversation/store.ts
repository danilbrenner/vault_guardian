// Reply chains live in vault-guardian.db in the agent's data directory.
// One row is one message. Message ids are unique per chat, so the key includes the chat id.
// The chain is a recursive CTE over reply_to_id, not a scan of the table.
// A cycle stops the walk. Incoming-message state is pending, ready, or done so a replay can resume.
// begin returns the open turn. A finished message returns nothing, so the caller does not interpret status.
// The database and its directory are private to this user. Message text is not logged.

import type { DatabaseSync } from "node:sqlite";

import type { ChatMessage } from "../agent/reply.ts";
import { transaction } from "../storage/db.ts";

export type Role = "user" | "assistant";

export type StoredMessage = {
  messageId: number;
  replyToId: number | null;
  role: Role;
  message: string;
  receivedAt: string;
};

type MessageState = {
  status: "pending" | "ready" | "done";
  draft: string | null;
};

export type IncomingMessage = {
  messageId: number;
  text: string;
  receivedAt: string;
  replyTo: {
    messageId: number;
    text: string;
    role: Role;
    receivedAt: string;
  } | null;
};

export type Turn = {
  prior?: ChatMessage[];
  draft?: {
    text: string;
    prior: () => ChatMessage[];
  };
  stage?: (text: string) => void;
  commit?: (sent: { messageId: number; text: string }) => void;
};

export type ConversationStore = {
  begin(message: IncomingMessage): Turn | undefined;
  stage(messageId: number, draft: string): void;
  recordReport(messageId: number, text: string, receivedAt?: string): void;
  priorMessages(replyTo: IncomingMessage["replyTo"]): ChatMessage[];
  insert(row: StoredMessage): void;
  chain(messageId: number): StoredMessage[];
  list(): StoredMessage[];
};

export function openConversation(
  db: DatabaseSync,
  chatId: number,
  now: () => string = () => new Date().toISOString(),
): ConversationStore {
  const insert = db.prepare(`
    INSERT INTO messages (chat_id, message_id, reply_to_id, role, message, received_at, processing_status, draft)
    VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)
  `);
  const insertIncoming = db.prepare(`
    INSERT INTO messages (chat_id, message_id, reply_to_id, role, message, received_at, processing_status, draft)
    VALUES (?, ?, ?, ?, ?, ?, 'pending', NULL)
  `);
  const walk = db.prepare(`
    WITH RECURSIVE chain AS (
      SELECT
        chat_id,
        message_id,
        reply_to_id,
        role,
        message,
        received_at,
        0 AS depth,
        ',' || message_id || ',' AS seen
      FROM messages
      WHERE chat_id = ? AND message_id = ?

      UNION ALL

      SELECT
        parent.chat_id,
        parent.message_id,
        parent.reply_to_id,
        parent.role,
        parent.message,
        parent.received_at,
        chain.depth + 1,
        chain.seen || parent.message_id || ','
      FROM messages AS parent
      JOIN chain ON parent.chat_id = chain.chat_id AND parent.message_id = chain.reply_to_id
      WHERE instr(chain.seen, ',' || parent.message_id || ',') = 0
    )
    SELECT message_id, reply_to_id, role, message, received_at
    FROM chain
    ORDER BY depth DESC
  `);
  const stateById = db.prepare(`
    SELECT processing_status AS status, draft FROM messages WHERE chat_id = ? AND message_id = ?
  `);
  const messageById = db.prepare(`
    SELECT message_id FROM messages WHERE chat_id = ? AND message_id = ?
  `);
  const assistantChild = db.prepare(`
    SELECT message_id FROM messages
    WHERE chat_id = ? AND reply_to_id = ? AND role = 'assistant'
    LIMIT 1
  `);
  const markReady = db.prepare(`
    UPDATE messages SET processing_status = 'ready', draft = ?
    WHERE chat_id = ? AND message_id = ? AND processing_status = 'pending'
  `);
  const markDone = db.prepare(`
    UPDATE messages SET processing_status = 'done', draft = NULL
    WHERE chat_id = ? AND message_id = ?
  `);
  const markPending = db.prepare(`
    UPDATE messages SET processing_status = 'pending', draft = NULL
    WHERE chat_id = ? AND message_id = ? AND processing_status IS NULL
  `);
  const insertIfAbsent = db.prepare(`
    INSERT OR IGNORE INTO messages (chat_id, message_id, reply_to_id, role, message, received_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const all = db.prepare(`
    SELECT message_id, reply_to_id, role, message, received_at
    FROM messages
    WHERE chat_id = ?
    ORDER BY message_id
  `);
  const insertRow = (row: StoredMessage) => {
    stored(() => {
      insert.run(chatId, row.messageId, row.replyToId, row.role, row.message, row.receivedAt);
    });
  };
  const remember = (row: StoredMessage) => {
    stored(() => {
      insertIfAbsent.run(chatId, row.messageId, row.replyToId, row.role, row.message, row.receivedAt);
    });
  };
  const chain = (messageId: number): StoredMessage[] =>
    walk.all(chatId, messageId).map((row) => {
      const parsed = readRow(row);
      if (!parsed) throw new Error("conversation row is invalid");
      return parsed;
    });
  const claim = (row: StoredMessage): MessageState => {
    const saved = stateById.get(chatId, row.messageId);
    if (saved) {
      const existing = readMessageState(saved);
      if (existing) return existing;
    }
    if (messageById.get(chatId, row.messageId)) {
      if (assistantChild.get(chatId, row.messageId)) {
        stored(() => {
          markDone.run(chatId, row.messageId);
        });
        return { status: "done", draft: null };
      }
      stored(() => {
        markPending.run(chatId, row.messageId);
      });
      return { status: "pending", draft: null };
    }
    stored(() => {
      transaction(db, () => {
        insertIncoming.run(chatId, row.messageId, row.replyToId, row.role, row.message, row.receivedAt);
      });
    });
    return { status: "pending", draft: null };
  };
  const priorMessages = (replyTo: IncomingMessage["replyTo"]): ChatMessage[] => {
    if (!replyTo) return [];
    const stored = chain(replyTo.messageId);
    if (stored.length > 0) return stored.map(asChatMessage);
    if (replyTo.text === "") return [];
    remember({
      messageId: replyTo.messageId,
      replyToId: null,
      role: replyTo.role,
      message: replyTo.text,
      receivedAt: replyTo.receivedAt,
    });
    return [{ role: replyTo.role, content: replyTo.text }];
  };
  const stage = (messageId: number, draft: string): void => {
    stored(() => {
      const result = markReady.run(draft, chatId, messageId);
      if (result.changes !== 1) throw new Error("conversation message was not stored");
    });
  };
  const complete = (row: StoredMessage): void => {
    if (row.replyToId === null) throw new Error("conversation message was not stored");
    const userMessageId = row.replyToId;
    stored(() => {
      transaction(db, () => {
        insertIfAbsent.run(chatId, row.messageId, row.replyToId, row.role, row.message, row.receivedAt);
        const result = markDone.run(chatId, userMessageId);
        if (result.changes !== 1) throw new Error("conversation message was not stored");
      });
    });
  };

  return {
    begin(message) {
      const state = claim({
        messageId: message.messageId,
        replyToId: message.replyTo?.messageId ?? null,
        role: "user",
        message: message.text,
        receivedAt: message.receivedAt,
      });
      if (state.status === "done") return undefined;
      const commitSent = (sent: { messageId: number; text: string }) => {
        complete({
          messageId: sent.messageId,
          replyToId: message.messageId,
          role: "assistant",
          message: sent.text,
          receivedAt: now(),
        });
      };
      if (state.status === "ready" && state.draft) {
        const saved = state.draft;
        return {
          draft: {
            text: saved,
            prior: () => priorMessages(message.replyTo),
          },
          commit: commitSent,
        };
      }
      return {
        prior: priorMessages(message.replyTo),
        stage: (text: string) => {
          stage(message.messageId, text);
        },
        commit: commitSent,
      };
    },
    stage,
    recordReport(messageId, text, receivedAt = now()) {
      insertRow({
        messageId,
        replyToId: null,
        role: "assistant",
        message: text,
        receivedAt,
      });
    },
    priorMessages,
    insert: insertRow,
    chain,
    list() {
      return all.all(chatId).map((row) => {
        const parsed = readRow(row);
        if (!parsed) throw new Error("conversation row is invalid");
        return parsed;
      });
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

function readMessageState(row: unknown): MessageState | undefined {
  if (typeof row !== "object" || row === null) return undefined;
  if (!("status" in row) || (row.status !== "pending" && row.status !== "ready" && row.status !== "done")) {
    return undefined;
  }
  const draft = "draft" in row && typeof row.draft === "string" ? row.draft : null;
  return { status: row.status, draft };
}

function asChatMessage(row: StoredMessage): ChatMessage {
  return { role: row.role, content: row.message };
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
