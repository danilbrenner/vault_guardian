// A user row is stored before the model call. An assistant row is stored
// only after Telegram accepts the send. The failure sentence is not stored.
// A report is an assistant row with no parent. Its prompt is not stored.

import type { ChatMessage } from "../agent/reply.ts";
import { type ConversationStore, type Role, type StoredMessage } from "./store.ts";

export type IncomingTurn = {
  messageId: number;
  text: string;
  receivedAt: string;
  replyTo: {
    messageId: number;
    text: string;
    role: Role;
  } | null;
};

export type ConversationHooks = {
  begin(turn: IncomingTurn): ChatMessage[];
  commit(sent: { messageId: number; text: string; replyToId: number }): void;
};

export function conversationHooks(store: ConversationStore, now: () => string = () => new Date().toISOString()): ConversationHooks {
  return {
    begin(turn) {
      store.insert({
        messageId: turn.messageId,
        replyToId: turn.replyTo?.messageId ?? null,
        role: "user",
        message: turn.text,
        receivedAt: turn.receivedAt,
      });
      return priorMessages(store, turn.replyTo);
    },
    commit(sent) {
      store.insert({
        messageId: sent.messageId,
        replyToId: sent.replyToId,
        role: "assistant",
        message: sent.text,
        receivedAt: now(),
      });
    },
  };
}

export function recordReport(
  store: ConversationStore,
  messageId: number,
  text: string,
  receivedAt: string = new Date().toISOString(),
): void {
  store.insert({
    messageId,
    replyToId: null,
    role: "assistant",
    message: text,
    receivedAt,
  });
}

export function priorMessages(
  store: ConversationStore,
  replyTo: IncomingTurn["replyTo"],
): ChatMessage[] {
  if (!replyTo) return [];
  const stored = store.chain(replyTo.messageId);
  if (stored.length > 0) return stored.map(asChatMessage);
  if (replyTo.text === "") return [];
  return [{ role: replyTo.role, content: replyTo.text }];
}

function asChatMessage(row: StoredMessage): ChatMessage {
  return { role: row.role, content: row.message };
}
