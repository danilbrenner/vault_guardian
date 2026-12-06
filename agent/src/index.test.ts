import assert from "node:assert/strict";
import { test } from "node:test";

import type { LanguageModel, ToolSet } from "ai";
import type { Bot } from "grammy";
import type { BotFullInfo, Update } from "grammy/types";

import type { ReplyRequest } from "./agent/reply.ts";
import { ConfigError } from "./env.ts";
import { main } from "./index.ts";
import type { DropLog } from "./telegram/allowlist.ts";
import { createBot } from "./telegram/telegram.ts";

const readyEnv = {
  TELEGRAM_BOT_TOKEN: "123:abc",
  ALLOWED_CHAT_ID: "42",
  OPENAI_API_KEY: "sk-test",
  OPENAI_MODEL: "gpt-test",
  MCP_BASE_URL: "http://mcp:8080",
  IMPORTANT_PATH: "/tmp/vault-guardian-unused.csv",
};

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

test("a missing token fails closed and does not start polling", async () => {
  let started = false;
  await assert.rejects(
    () => main({}, {
      start: async () => {
        started = true;
      },
    }),
    (err: unknown) => err instanceof ConfigError && /TELEGRAM_BOT_TOKEN/.test(err.message),
  );
  assert.equal(started, false);
});

test("entrypoint uses the token from the environment and starts polling", async () => {
  let token = "";
  await main(
    {
      TELEGRAM_BOT_TOKEN: " 123:from-env ",
      ALLOWED_CHAT_ID: "42",
      OPENAI_API_KEY: "sk-test",
      OPENAI_MODEL: "gpt-test",
      MCP_BASE_URL: "http://mcp:8080",
      IMPORTANT_PATH: "/tmp/vault-guardian-unused.csv",
    },
    {
      start: async (bot) => {
        token = bot.token;
      },
      connect: async () => ({
        tools: async () => ({}),
        listItems: async () => [],
        sync: async () => {},
        close: async () => {},
      }),
    },
  );
  assert.equal(token, "123:from-env");
});

test("entrypoint passes its shutdown signal to the polling lifecycle", async () => {
  const controller = new AbortController();
  let received: AbortSignal | undefined;
  await main(readyEnv, {
    shutdownSignal: controller.signal,
    connect: async () => ({
      tools: async () => ({}),
      listItems: async () => [],
      sync: async () => {},
      close: async () => {},
    }),
    start: async (_bot, signal) => {
      received = signal;
    },
  });
  assert.equal(received, controller.signal);
});

test("a missing chat id does not start polling", async () => {
  let started = false;
  await assert.rejects(
    () => main({ TELEGRAM_BOT_TOKEN: "123:abc" }, {
      start: async () => {
        started = true;
      },
    }),
    (err: unknown) => err instanceof ConfigError && /ALLOWED_CHAT_ID/.test(err.message),
  );
  assert.equal(started, false);
});

test("entrypoint uses ALLOWED_CHAT_ID and drops other chats", async () => {
  let bot: Bot | undefined;
  await main(
    {
      TELEGRAM_BOT_TOKEN: "123:from-env",
      ALLOWED_CHAT_ID: "-100",
      OPENAI_API_KEY: "sk-test",
      OPENAI_MODEL: "gpt-test",
      MCP_BASE_URL: "http://mcp:8080",
      IMPORTANT_PATH: "/tmp/vault-guardian-unused.csv",
    },
    {
      start: async (started) => {
        bot = started;
      },
      connect: async () => ({
        tools: async () => ({}),
        listItems: async () => [],
        sync: async () => {},
        close: async () => {},
      }),
    },
  );
  assert.ok(bot);
  const { calls, lines } = await capture(textUpdate("secret-text", 7), -100, undefined, bot);
  assert.deepEqual(calls, []);
  assert.deepEqual(lines, [["dropped chat 7"]]);
  assert.equal(JSON.stringify(lines).includes("secret-text"), false);
});

test("a missing model config does not start polling", async () => {
  let started = false;
  await assert.rejects(
    () => main({
      TELEGRAM_BOT_TOKEN: "123:abc",
      ALLOWED_CHAT_ID: "42",
      OPENAI_API_KEY: "sk-test",
    }, {
      start: async () => {
        started = true;
      },
    }),
    (err: unknown) => err instanceof ConfigError && /OPENAI_MODEL/.test(err.message),
  );
  assert.equal(started, false);

  started = false;
  await assert.rejects(
    () => main({
      TELEGRAM_BOT_TOKEN: "123:abc",
      ALLOWED_CHAT_ID: "42",
    }, {
      start: async () => {
        started = true;
      },
    }),
    (err: unknown) => err instanceof ConfigError && /OPENAI_API_KEY/.test(err.message),
  );
  assert.equal(started, false);
});

test("a missing MCP base URL does not connect or start polling", async () => {
  let started = false;
  let connected = false;
  await assert.rejects(
    () => main({
      TELEGRAM_BOT_TOKEN: "123:abc",
      ALLOWED_CHAT_ID: "42",
      OPENAI_API_KEY: "sk-test",
      OPENAI_MODEL: "gpt-test",
    }, {
      start: async () => {
        started = true;
      },
      connect: async () => {
        connected = true;
        return fakeSession();
      },
    }),
    (err: unknown) => err instanceof ConfigError && /MCP_BASE_URL/.test(err.message),
  );
  assert.equal(started, false);
  assert.equal(connected, false);
});

test("entrypoint exposes vault tools and does not add a command handler", async () => {
  const tools = { cache_status: { description: "cache status" } } as unknown as ToolSet;
  const requests: ReplyRequest[] = [];
  let endpoint = "";
  let closed = false;
  await main(readyEnv, {
    connect: async (url) => {
      endpoint = url;
      return {
        tools: async () => tools,
        listItems: async () => [],
        sync: async () => {},
        close: async () => {
          closed = true;
        },
      };
    },
    generate: async (input) => {
      requests.push(input);
      return { text: "locked" };
    },
    languageModel: () => ({}) as LanguageModel,
    start: async (bot) => {
      const { calls } = await deliver(bot, commandUpdate("/status", 42));
      assert.deepEqual(calls, answered(42, "locked"));
    },
  });
  assert.equal(endpoint, "http://mcp:8080/mcp");
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.prompt, "/status");
  assert.equal(requests[0]?.tools?.cache_status, tools.cache_status);
  assert.equal(closed, true);
});

test("a failed vault connection does not start polling and a failed start still closes", async () => {
  let started = false;
  await assert.rejects(
    () => main(readyEnv, {
      start: async () => {
        started = true;
      },
      connect: async () => {
        throw new Error("mcp down");
      },
    }),
    /mcp down/,
  );
  assert.equal(started, false);

  let closed = false;
  await assert.rejects(
    () => main(readyEnv, {
      connect: async () => ({
        tools: async () => {
          throw new Error("tools failed");
        },
        listItems: async () => [],
        sync: async () => {},
        close: async () => {
          closed = true;
        },
      }),
      start: async () => {
        throw new Error("should not start");
      },
    }),
    /tools failed/,
  );
  assert.equal(closed, true);
});

function fakeSession() {
  return {
    tools: async () => ({ list_items: { description: "list" } }) as unknown as ToolSet,
    listItems: async () => [],
    sync: async () => {},
    close: async () => {},
  };
}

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
  bot: ReturnType<typeof createBot>,
  update: Update,
): Promise<{ calls: Call[] }> {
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

async function capture(
  update: Update,
  allowed: number,
  log?: DropLog,
  existing?: Bot,
): Promise<{ calls: Call[]; lines: unknown[][] }> {
  const lines: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    lines.push(args);
  };
  try {
    const bot = existing ?? createBot("123:test", {
      allowedChatId: allowed,
      log,
      reply: async () => "Vault Guardian is listening.",
    });
    bot.botInfo = botInfo;
    const calls: Call[] = [];
    bot.api.config.use(async (_prev, method, payload) => {
      const chatId = "chat_id" in payload ? Number(payload.chat_id) : undefined;
      const text = recordedText(payload);
      calls.push({ method, chatId, text });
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
    await bot.handleUpdate(update);
    return { calls, lines };
  } finally {
    console.error = original;
  }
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

function commandUpdate(text: string, chatId: number): Update {
  return {
    update_id: 1,
    message: {
      message_id: 10,
      date: 1_700_000_000,
      chat: { id: chatId, type: "private", first_name: "Danil" },
      from: { id: chatId, is_bot: false, first_name: "Danil" },
      text,
      entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0]?.length ?? text.length }],
    },
  };
}
