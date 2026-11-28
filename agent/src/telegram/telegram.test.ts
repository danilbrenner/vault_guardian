import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import type { BotFullInfo, Update } from "grammy/types";

import { createBot, startPolling, type Reply } from "./telegram.ts";

const REPLY = "Vault Guardian is listening.";

const botInfo: BotFullInfo = {
  id: 1,
  is_bot: true,
  first_name: "Vault Guardian",
  username: "vault_guardian_bot",
  can_join_groups: false,
  can_read_all_group_messages: false,
  supports_guest_queries: false,
  supports_inline_queries: false,
  needs_inline_query_location: false,
  can_connect_to_business: false,
  has_main_web_app: false,
  has_topics_enabled: false,
  allows_users_to_create_topics: false,
  has_topic_sidebar: false,
  can_manage_bots: false,
  supports_join_request_queries: false,
};

test("a text update is received and answered with one reply", { timeout: 2_000 }, async () => {
  const { calls } = await deliver(textUpdate("hello", 42));
  assert.deepEqual(calls, answered(42, REPLY));
});

test("a command is an ordinary message, not a separate handler", { timeout: 2_000 }, async () => {
  const { calls } = await deliver(textUpdate("/start", 7));
  assert.deepEqual(calls, answered(7, REPLY));
});

test("startPolling uses long polling and does not pass webhook options", async () => {
  const args: unknown[][] = [];
  await startPolling({
    api: {
      setMyCommands: async () => true,
    },
    start: async (...received: unknown[]) => {
      args.push(received);
    },
  });
  assert.deepEqual(args, [[]]);
});

test("source does not call the Telegram HTTP API", () => {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".ts") || name.endsWith(".test.ts")) continue;
    const text = readFileSync(path.join(dir, name), "utf8");
    assert.equal(text.includes("api.telegram.org"), false, name);
    assert.equal(/\bfetch\s*\(/.test(text), false, name);
    assert.equal(text.includes("readFileSync"), false, name);
  }
});

type Call = { method: string; chatId?: number; text?: string };

function recordedText(payload: object): string | undefined {
  if ("text" in payload && payload.text != null) return String(payload.text);
  if (!("reaction" in payload) || !Array.isArray(payload.reaction)) return undefined;
  const first: unknown = payload.reaction[0];
  if (first !== null && typeof first === "object" && "emoji" in first && typeof first.emoji === "string") {
    return first.emoji;
  }
  return undefined;
}

function answered(chatId: number, text: string): Call[] {
  return [
    { method: "setMessageReaction", chatId, text: "👀" },
    { method: "sendMessage", chatId, text },
    { method: "setMessageReaction", chatId, text: "👍" },
  ];
}

async function deliver(
  update: Update,
  reply: Reply = async () => REPLY,
): Promise<{ calls: Call[] }> {
  const chatId = update.message?.chat.id;
  if (chatId === undefined) throw new Error("test update has no chat");
  const bot = createBot("123:test", { allowedChatId: chatId, reply });
  bot.botInfo = botInfo;
  const calls: Call[] = [];
  bot.api.config.use(async (_prev, method, payload) => {
    const chatId = "chat_id" in payload ? Number(payload.chat_id) : undefined;
    const text = recordedText(payload);
    calls.push({ method, chatId, text });
    const result = method === "sendMessage"
      ? {
          message_id: 2,
          date: 1,
          chat: { id: chatId ?? 0, type: "private" as const, first_name: "Danil" },
          text: text ?? "",
        }
      : true;
    return { ok: true, result } as Awaited<ReturnType<typeof _prev>>;
  });
  await bot.handleUpdate(update);
  return { calls };
}

function textUpdate(text: string, chatId: number): Update {
  const command = text.startsWith("/")
    ? {
        entities: [
          {
            type: "bot_command" as const,
            offset: 0,
            length: text.split(" ")[0]?.length ?? text.length,
          },
        ],
      }
    : {};
  return {
    update_id: 1,
    message: {
      message_id: 10,
      date: 1_700_000_000,
      chat: { id: chatId, type: "private", first_name: "Danil" },
      from: { id: chatId, is_bot: false, first_name: "Danil" },
      text,
      ...command,
    },
  };
}
