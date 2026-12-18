import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import type { Bot } from "grammy";
import type { BotFullInfo, MessageEntity, Update } from "grammy/types";

import { createBot, startPolling, type Reply } from "./telegram.ts";

const REPLY = "Vault Guardian is listening.";
const FAILURE_REPLY = "I couldn't complete that request. Please try again.";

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

test("reply quotes are bounded and preserve matching formatting entities", async () => {
  const text = `${"🙂".repeat(500)}bold${"x".repeat(600)}`;
  const { bot, quotes } = setupBot(42, async () => REPLY);
  await bot.handleUpdate(textUpdate(text, 42, [{
    type: "bold",
    offset: 1_000,
    length: text.length - 1_000,
  }]));
  assert.equal(quotes[0]?.quote, `${"🙂".repeat(500)}bold${"x".repeat(20)}`);
  assert.equal(quotes[0]?.quote.length, 1_024);
  assert.deepEqual(quotes[0]?.quote_entities, [{
    type: "bold",
    offset: 1_000,
    length: 24,
  }]);

  const surrogateText = `${"a".repeat(1_023)}🙂more`;
  const surrogateHarness = setupBot(42, async () => REPLY);
  await surrogateHarness.bot.handleUpdate(textUpdate(surrogateText, 42));
  assert.equal(surrogateHarness.quotes[0]?.quote, "a".repeat(1_023));
});

test("a failed reply is reported safely and later messages are still handled", async () => {
  const errors: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { errors.push(String(args[0])); };
  try {
    let attempts = 0;
    const { bot, calls, quotes, payloads } = setupBot(42, async () => {
      if (attempts++ === 0) throw new Error("private provider detail");
      return REPLY;
    });
    await bot.handleUpdate(textUpdate("first", 42));
    await bot.handleUpdate(textUpdate("second", 42));
    assert.deepEqual(calls.filter((call) => call.method === "sendRichMessage").map((call) => call.text), [
      FAILURE_REPLY,
      REPLY,
    ]);
    assert.equal(quotes[0]?.quote, "first");
    const failure = payloads.find((payload) => recordedText(payload) === FAILURE_REPLY);
    assert.equal(
      failure !== undefined && "rich_message" in failure && isRecord(failure.rich_message) && failure.rich_message.skip_entity_detection,
      true,
    );
    assert.deepEqual(errors, ["telegram: message failed"]);
  } finally {
    console.error = original;
  }
});

test("reaction failures do not prevent the reply", async () => {
  const errors: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { errors.push(String(args[0])); };
  try {
    let failReaction = true;
    const { bot, calls } = setupBot(42, async () => REPLY, (method) => {
      if (method === "setMessageReaction" && failReaction) {
        failReaction = false;
        throw new Error("private reaction detail");
      }
    });
    await bot.handleUpdate(textUpdate("hello", 42));
    assert.deepEqual(calls, [
      { method: "sendRichMessage", chatId: 42, text: REPLY },
      { method: "setMessageReaction", chatId: 42, text: "👍" },
    ]);
    assert.deepEqual(errors, ["telegram: reaction failed"]);
  } finally {
    console.error = original;
  }
});

test("a Telegram reply failure is contained and later messages are handled", async () => {
  const errors: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { errors.push(String(args[0])); };
  try {
    let failReply = true;
    const { bot, calls } = setupBot(42, async () => REPLY, (method) => {
      if (method === "sendRichMessage" && failReply) {
        failReply = false;
        throw new Error("private Telegram response");
      }
    });
    await bot.handleUpdate(textUpdate("first", 42));
    await bot.handleUpdate(textUpdate("second", 42));
    assert.deepEqual(calls.filter((call) => call.method === "sendRichMessage").map((call) => call.text), [
      FAILURE_REPLY,
      REPLY,
    ]);
    assert.deepEqual(errors, ["telegram: message failed"]);
    assert.equal(calls.some((call) => call.method === "sendMessage"), false);
  } finally {
    console.error = original;
  }
});

test("a formatting rejection is resent as plain text and the next reply tries rich again", async () => {
  const descriptions = [
    "Bad Request: can't parse rich message",
    "Bad Request: RICH_MESSAGE_TEXT_INVALID",
    "Bad Request: can't find end of the entity starting at byte offset 1",
  ];
  const pending = [...descriptions];
  const { bot, calls, quotes, payloads } = setupBot(42, async () => REPLY, (method) => {
    if (method === "sendRichMessage" && pending.length > 0) {
      return { ok: false, error_code: 400, description: pending.shift() ?? "" };
    }
  });
  await bot.handleUpdate(textUpdate("hello", 42));
  await bot.handleUpdate(textUpdate("again", 42));
  await bot.handleUpdate(textUpdate("third", 42));
  await bot.handleUpdate(textUpdate("next", 42));

  const sends = calls.filter((call) => call.method === "sendRichMessage" || call.method === "sendMessage");
  assert.deepEqual(sends.map((call) => call.method), [
    "sendRichMessage",
    "sendMessage",
    "sendRichMessage",
    "sendMessage",
    "sendRichMessage",
    "sendMessage",
    "sendRichMessage",
  ]);
  assert.deepEqual(sends.map((call) => call.text), [REPLY, REPLY, REPLY, REPLY, REPLY, REPLY, REPLY]);
  assert.equal(quotes.length, sends.length);
  assert.equal(quotes[0]?.quote, "hello");
  assert.equal(quotes[1]?.quote, "hello");
  assert.equal(quotes.at(-1)?.quote, "next");
  assert.equal(payloads.some((payload) => "parse_mode" in payload), false);
  const rich = payloads.find((payload) => "rich_message" in payload);
  assert.equal(rich !== undefined && "rich_message" in rich && isRecord(rich.rich_message) && rich.rich_message.skip_entity_detection, true);
});

test("a non-formatting rich rejection is not resent as plain text", async () => {
  const errors: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { errors.push(String(args[0])); };
  try {
    let rejected = false;
    const { bot, calls } = setupBot(42, async () => REPLY, (method) => {
      if (method === "sendRichMessage" && !rejected) {
        rejected = true;
        return { ok: false, error_code: 400, description: "Bad Request: RICH_MESSAGE_TEXT_TOO_LONG" };
      }
    });
    await bot.handleUpdate(textUpdate("hello", 42));
    assert.deepEqual(calls.filter((call) => call.method === "sendRichMessage").map((call) => call.text), [
      REPLY,
      FAILURE_REPLY,
    ]);
    assert.equal(calls.some((call) => call.method === "sendMessage"), false);
    assert.deepEqual(errors, ["telegram: message failed"]);
  } finally {
    console.error = original;
  }
});

test("an unexpected middleware error is logged at the update boundary", async () => {
  const errors: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { errors.push(String(args[0])); };
  try {
    const bot = createBot("123:test", {
      allowedChatId: 42,
      log: () => { throw new Error("private middleware detail"); },
      reply: async () => REPLY,
    });
    bot.botInfo = botInfo;
    await bot.handleUpdate(textUpdate("ignored", 7));
    assert.deepEqual(errors, ["telegram: update failed"]);
  } finally {
    console.error = original;
  }
});

test("Telegram logging preserves the original error, stack, and custom fields", async () => {
  const logged: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { logged.push(args); };
  try {
    const failure = Object.assign(new Error("private provider detail"), {
      case: "rate_limit",
      code: 429,
    });
    const { bot } = setupBot(42, async () => { throw failure; });
    await bot.handleUpdate(textUpdate("hello", 42));

    assert.equal(logged[0]?.[0], "telegram: message failed");
    assert.strictEqual(logged[0]?.[1], failure);
    assert.match(failure.stack ?? "", /private provider detail/);
    assert.equal((logged[0]?.[1] as typeof failure).case, "rate_limit");
    assert.equal((logged[0]?.[1] as typeof failure).code, 429);
  } finally {
    console.error = original;
  }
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
    stop: () => {},
  });
  assert.deepEqual(args, [[]]);
});

test("an aborted shutdown signal stops long polling and waits for it to finish", async () => {
  const controller = new AbortController();
  let resolveStart: (() => void) | undefined;
  let started!: () => void;
  const startCalled = new Promise<void>((resolve) => {
    started = resolve;
  });
  let stopCalls = 0;
  const polling = startPolling({
    api: {
      setMyCommands: async () => true,
    },
    start: () => {
      started();
      return new Promise<void>((resolve) => {
        resolveStart = resolve;
      });
    },
    stop: () => {
      stopCalls += 1;
      resolveStart?.();
    },
  }, controller.signal);

  await startCalled;
  controller.abort();
  await polling;
  assert.equal(stopCalls, 1);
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
type Quote = { quote: string; quote_entities?: MessageEntity[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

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
  reply: Reply = async () => REPLY,
): Promise<{ calls: Call[] }> {
  const chatId = update.message?.chat.id;
  if (chatId === undefined) throw new Error("test update has no chat");
  const { bot, calls } = setupBot(chatId, reply);
  await bot.handleUpdate(update);
  return { calls };
}

type ApiFailure = { ok: false; error_code: number; description: string };

function setupBot(
  chatId: number,
  reply: Reply,
  beforeCall?: (method: string) => void | ApiFailure,
): { bot: Bot; calls: Call[]; quotes: Quote[]; payloads: object[] } {
  const bot = createBot("123:test", { allowedChatId: chatId, reply });
  bot.botInfo = botInfo;
  const calls: Call[] = [];
  const quotes: Quote[] = [];
  const payloads: object[] = [];
  bot.api.config.use(async (_prev, method, payload) => {
    const failure = beforeCall?.(method);
    payloads.push(payload);
    const chatId = "chat_id" in payload ? Number(payload.chat_id) : undefined;
    const text = recordedText(payload);
    calls.push({ method, chatId, text });
    if ("reply_parameters" in payload && typeof payload.reply_parameters === "object") {
      const parameters = payload.reply_parameters as { quote?: string; quote_entities?: MessageEntity[] };
      if (parameters.quote !== undefined) {
        quotes.push({
          quote: parameters.quote,
          ...(parameters.quote_entities === undefined ? {} : { quote_entities: parameters.quote_entities }),
        });
      }
    }
    if (failure) return failure as Awaited<ReturnType<typeof _prev>>;
    const result = method === "sendMessage" || method === "sendRichMessage"
      ? {
          message_id: 2,
          date: 1,
          chat: { id: chatId ?? 0, type: "private" as const, first_name: "Danil" },
          text: text ?? "",
        }
      : true;
    return { ok: true, result } as Awaited<ReturnType<typeof _prev>>;
  });
  return { bot, calls, quotes, payloads };
}

function textUpdate(text: string, chatId: number, entities?: MessageEntity[]): Update {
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
      ...(entities === undefined ? {} : { entities }),
    },
  };
}
