// A user row is stored before the model call. The reply text is stored before send.
// An assistant row is stored only after Telegram accepts the send. The failure sentence is not stored as our reply.
// A parent Telegram included but we did not store is saved, so the next reply still sees it.
// A replay resumes from the stored turn and does not repeat a completed reply.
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
    receivedAt: string;
  } | null;
};

export type BeginResult =
  | { status: "done" }
  | { status: "pending"; prior: ChatMessage[] }
  | { status: "ready"; reply: string };

export type ConversationHooks = {
  begin(turn: IncomingTurn): BeginResult;
  stage(messageId: number, reply: string): void;
  commit(sent: { messageId: number; text: string; replyToId: number }): void;
};

export function conversationHooks(store: ConversationStore, now: () => string = () => new Date().toISOString()): ConversationHooks {
  return {
    begin(turn) {
      const state = store.claim({
        messageId: turn.messageId,
        replyToId: turn.replyTo?.messageId ?? null,
        role: "user",
        message: turn.text,
        receivedAt: turn.receivedAt,
      });
      if (state.status === "done") return { status: "done" };
      if (state.status === "ready" && state.draft) return { status: "ready", reply: state.draft };
      return { status: "pending", prior: priorMessages(store, turn.replyTo) };
    },
    stage(messageId, reply) {
      store.stage(messageId, reply);
    },
    commit(sent) {
      store.complete({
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
  store.remember({
    messageId: replyTo.messageId,
    replyToId: null,
    role: replyTo.role,
    message: replyTo.text,
    receivedAt: replyTo.receivedAt,
  });
  return [{ role: replyTo.role, content: replyTo.text }];
}

function asChatMessage(row: StoredMessage): ChatMessage {
  return { role: row.role, content: row.message };
}
