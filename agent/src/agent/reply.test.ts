import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import type { LanguageModel, ToolSet } from "ai";
import type { BotFullInfo, Update } from "grammy/types";

import type { DropLog } from "../telegram/allowlist.ts";
import { createBot } from "../telegram/telegram.ts";
import { systemPrompt } from "./prompt.ts";
import { completeReply, type ReplyRequest } from "./reply.ts";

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

test("an allowed message is one completed generation and the reply is sent to that chat", async () => {
  const requests: ReplyRequest[] = [];
  const models: Array<{ apiKey: string; model: string }> = [];
  const reply = (text: string) => completeReply(text, {
    apiKey: "sk-test",
    model: "gpt-test",
    languageModel: (apiKey, model) => {
      models.push({ apiKey, model });
      return { provider: "openai", modelId: model } as LanguageModel;
    },
    generate: async (input) => {
      requests.push(input);
      return { text: "  GitHub is weak.  " };
    },
  });

  const { calls } = await deliver(textUpdate("what should I change?", 42), 42, reply);

  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0]?.messages, [
    { role: "user", content: "what should I change?" },
  ]);
  assert.equal(requests[0]?.instructions, systemPrompt());
  assert.deepEqual(requests[0]?.telemetry, {
    recordInputs: false,
    recordOutputs: false,
  });
  assert.deepEqual(models, [{ apiKey: "sk-test", model: "gpt-test" }]);
  assert.equal(JSON.stringify(requests).includes("sk-test"), false);
  assert.deepEqual(calls, answered(42, "GitHub is weak."));
});

test("a dropped chat does not generate a reply", async () => {
  let generated = 0;
  const reply = async () => {
    generated += 1;
    return "should-not-send";
  };
  const { calls } = await deliver(textUpdate("secret-text", 99), 42, reply, () => {});
  assert.equal(generated, 0);
  assert.deepEqual(calls, []);
});

test("vault tools are passed into the completed generation", async () => {
  const tools = {
    list_items: { description: "List cached vault items" },
    force_sync: { description: "Refresh the vault cache" },
  } as unknown as ToolSet;
  const requests: ReplyRequest[] = [];
  const text = await completeReply("/sync", {
    apiKey: "sk-test",
    model: "gpt-test",
    tools,
    languageModel: () => ({}) as LanguageModel,
    generate: async (input) => {
      requests.push(input);
      return { text: "synced" };
    },
  });
  assert.equal(text, "synced");
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0]?.messages, [
    { role: "user", content: "/sync" },
  ]);
  assert.equal(requests[0]?.tools, tools);
  assert.ok(requests[0]?.stopWhen);
});

test("prior turns are messages and the latest user message is the only request", async () => {
  const requests: ReplyRequest[] = [];
  await completeReply("make second one important", {
    apiKey: "sk-test",
    model: "gpt-test",
    prior: [
      { role: "user", content: "List gmail logins" },
      { role: "assistant", content: "Gmail (a***@gmail.com), Work (b***@gmail.com)" },
    ],
    languageModel: () => ({}) as LanguageModel,
    generate: async (input) => {
      requests.push(input);
      return { text: "added" };
    },
  });
  assert.deepEqual(requests[0]?.messages, [
    { role: "user", content: "List gmail logins" },
    { role: "assistant", content: "Gmail (a***@gmail.com), Work (b***@gmail.com)" },
    { role: "user", content: "make second one important" },
  ]);
  assert.equal(requests[0]?.instructions, systemPrompt());
  assert.equal("prompt" in (requests[0] ?? {}), false);
});

test("an empty completion is not sent", async () => {
  await assert.rejects(
    () => completeReply("hello", {
      apiKey: "sk-test",
      model: "gpt-test",
      languageModel: () => ({}) as LanguageModel,
      generate: async () => ({ text: "   " }),
    }),
    /empty reply/,
  );
});

test("the prompt does not request a password and there is no password field", () => {
  const prompt = systemPrompt();
  assert.match(prompt, /Never ask for, accept, or repeat a password/);
  assert.equal(/\bpassword\s*:/.test(prompt), false);
  const src = source("reply.ts");
  assert.equal(src.includes("HARDCODED_PROMPT"), false);
  assert.equal(/\bpassword\s*:/.test(src), false);
  assert.equal(src.includes("streamText"), false);
  assert.equal(src.includes("api.openai.com"), false);
  assert.equal(/\bfetch\s*\(/.test(src), false);
});

test("model calls go through the AI SDK and the OpenAI provider", () => {
  const src = source("reply.ts");
  assert.match(src, /from "ai"/);
  assert.match(src, /generateText/);
  assert.match(src, /@ai-sdk\/openai/);
  assert.match(src, /createOpenAI/);
  assert.equal(src.includes("@ai-sdk/anthropic"), false);
  assert.equal(src.includes("streamText"), false);

  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
  for (const file of walk(root)) {
    if (file.endsWith(".test.ts")) continue;
    const text = readFileSync(file, "utf8");
    assert.equal(text.includes("api.openai.com"), false, file);
    assert.equal(text.includes("streamText"), false, file);
  }
});

type Call = { method: string; chatId?: number; text?: string };

function recordedText(payload: object): string | undefined {
  if (
    "rich_message" in payload
    && payload.rich_message !== null
    && typeof payload.rich_message === "object"
    && "markdown" in payload.rich_message
    && payload.rich_message.markdown != null
  ) {
    return String(payload.rich_message.markdown);
  }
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
    { method: "sendRichMessage", chatId, text },
    { method: "setMessageReaction", chatId, text: "👍" },
  ];
}

async function deliver(
  update: Update,
  allowed: number,
  reply: (text: string) => Promise<string>,
  log?: DropLog,
): Promise<{ calls: Call[] }> {
  const bot = createBot("123:test", { allowedChatId: allowed, reply, log });
  bot.botInfo = botInfo;
  const calls: Call[] = [];
  bot.api.config.use(async (_prev, method, payload) => {
    const chatId = "chat_id" in payload ? Number(payload.chat_id) : undefined;
    const text = recordedText(payload);
    calls.push({ method, chatId, text });
    return {
      ok: true,
      result: {
        message_id: 2,
        date: 1,
        chat: { id: chatId ?? 0, type: "private" as const, first_name: "Danil" },
        text: text ?? "",
      },
    } as Awaited<ReturnType<typeof _prev>>;
  });
  await bot.handleUpdate(update);
  return { calls };
}

function textUpdate(text: string, chatId: number): Update {
  return {
    update_id: 1,
    message: {
      message_id: 10,
      date: 1_700_000_000,
      chat: { id: chatId, type: "private", first_name: "Danil" },
      from: { id: chatId, is_bot: false, first_name: "Danil" },
      text,
    },
  };
}

function source(name: string): string {
  return readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), name), "utf8");
}

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.name.endsWith(".ts")) out.push(full);
  }
  return out;
}
