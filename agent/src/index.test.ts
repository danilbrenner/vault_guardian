import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import type { LanguageModel, ToolSet } from "ai";
import type { Bot } from "grammy";
import type { BotFullInfo, Update } from "grammy/types";

import type { ReplyRequest } from "./agent/reply.ts";
import { DAILY_PROMPT } from "./schedule/schedule.ts";
import { ConfigError } from "./env.ts";
import { HELP_TEXT } from "./agent/messages.ts";
import { main } from "./app.ts";
import type { DropLog } from "./telegram/allowlist.ts";
import { createBot } from "./telegram/telegram.ts";
import type { VaultSession } from "./vault/client.ts";

const readyEnv = {
  TELEGRAM_BOT_TOKEN: "123:abc",
  ALLOWED_CHAT_ID: "42",
  OPENAI_API_KEY: "sk-test",
  OPENAI_MODEL: "gpt-test",
  MCP_BASE_URL: "http://mcp:8080",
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
    () => runMain({}, {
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
  await runMain(
    {
      TELEGRAM_BOT_TOKEN: " 123:from-env ",
      ALLOWED_CHAT_ID: "42",
      OPENAI_API_KEY: "sk-test",
      OPENAI_MODEL: "gpt-test",
      MCP_BASE_URL: "http://mcp:8080",
    },
    {
      start: async (bot) => {
        token = bot.token;
      },
      connect: async () => ({
        tools: async () => ({}),
        sync: async () => ({ synced_at: "2026-11-29T08:00:00Z", items_count: 0 }),
        status: async () => ({
          last_sync: null,
          cache_age_minutes: 0,
          items_in_cache: 0,
          bw_status: "unlocked",
        }),
        close: async () => {},
      }),
    },
  );
  assert.equal(token, "123:from-env");
});

test("entrypoint passes its shutdown signal to the polling lifecycle", async () => {
  const controller = new AbortController();
  let received: AbortSignal | undefined;
  await runMain(readyEnv, {
    shutdownSignal: controller.signal,
    connect: async () => ({
      tools: async () => ({}),
      sync: async () => ({ synced_at: "2026-11-29T08:00:00Z", items_count: 0 }),
      status: async () => ({
        last_sync: null,
        cache_age_minutes: 0,
        items_in_cache: 0,
        bw_status: "unlocked",
      }),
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
    () => runMain({ TELEGRAM_BOT_TOKEN: "123:abc" }, {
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
  await runMain(
    {
      TELEGRAM_BOT_TOKEN: "123:from-env",
      ALLOWED_CHAT_ID: "-100",
      OPENAI_API_KEY: "sk-test",
      OPENAI_MODEL: "gpt-test",
      MCP_BASE_URL: "http://mcp:8080",
    },
    {
      start: async (started) => {
        bot = started;
      },
      connect: async () => ({
        tools: async () => ({}),
        sync: async () => ({ synced_at: "2026-11-29T08:00:00Z", items_count: 0 }),
        status: async () => ({
          last_sync: null,
          cache_age_minutes: 0,
          items_in_cache: 0,
          bw_status: "unlocked",
        }),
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
    () => runMain({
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
    () => runMain({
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
    () => runMain({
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
  await runMain(readyEnv, {
    connect: async (url) => {
      endpoint = url;
      return {
        tools: async () => tools,
        sync: async () => ({ synced_at: "2026-11-29T08:00:00Z", items_count: 0 }),
        status: async () => ({
          last_sync: null,
          cache_age_minutes: 0,
          items_in_cache: 0,
          bw_status: "unlocked",
        }),
        close: async () => {
          closed = true;
        },
      };
    },
    generate: async (input) => {
      requests.push(input);
      return { text: "", output: { report: "locked", memory: { vulnerabilities: [] } } };
    },
    languageModel: () => ({}) as LanguageModel,
    start: async (bot) => {
      const { calls } = await deliver(bot, commandUpdate("/report", 42));
      assert.deepEqual(calls, answered(42, "locked"));
    },
  });
  assert.equal(endpoint, "http://mcp:8080/mcp");
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0]?.messages, [{ role: "user", content: "/report" }]);
  assert.equal(requests[0]?.tools?.cache_status, tools.cache_status);
  assert.ok(requests[0]?.output);
  assert.equal(requests[0]?.tools?.get_report_prompt, undefined);
  assert.equal(closed, true);
});

test("entrypoint answers direct commands without a model call", async () => {
  const requests: ReplyRequest[] = [];
  const vaultCalls: string[] = [];
  await runMain(readyEnv, {
    connect: async () => ({
      tools: async () => ({}),
      sync: async () => {
        vaultCalls.push("sync");
        return { synced_at: "2026-11-29T08:00:00Z", items_count: 247 };
      },
      status: async () => {
        vaultCalls.push("status");
        return {
          last_sync: null,
          cache_age_minutes: 12,
          items_in_cache: 4,
          bw_status: "unlocked",
        };
      },
      close: async () => {},
    }),
    generate: async (input) => {
      requests.push(input);
      return input.output
        ? { text: "", output: { report: "from-model", memory: { vulnerabilities: [] } } }
        : { text: "from-model" };
    },
    languageModel: () => ({}) as LanguageModel,
    start: async (bot) => {
      const help = await deliver(bot, commandUpdate("/help", 42, 10));
      const started = await deliver(bot, commandUpdate("/start", 42, 11));
      const status = await deliver(bot, commandUpdate("/status", 42, 12));
      const sync = await deliver(bot, commandUpdate("/sync", 42, 13));
      const report = await deliver(bot, textUpdate("/report", 42, 14));
      const daily = await deliver(bot, textUpdate(DAILY_PROMPT, 42, 15));
      assert.equal(sentText(help.calls), HELP_TEXT);
      assert.equal(sentText(started.calls), HELP_TEXT);
      assert.equal(sentText(status.calls), [
        "Cache status",
        "Last sync: never",
        "Age: 12 minutes",
        "Items: 4",
        "Bitwarden: unlocked",
      ].join("\n"));
      assert.equal(sentText(sync.calls), [
        "Cache refreshed.",
        "Items: 247",
        "Synced at: 2026-11-29T08:00:00Z",
      ].join("\n"));
      assert.equal(sentText(report.calls), "from-model");
      assert.equal(sentText(daily.calls), "from-model");
      for (const [index, text] of ["/SYNC", "/sync now", "/start@bot", " /help"].entries()) {
        const missed = await deliver(bot, textUpdate(text, 42, 16 + index));
        assert.equal(sentText(missed.calls), "from-model", text);
      }
    },
  });
  assert.deepEqual(vaultCalls, ["status", "sync"]);
  assert.deepEqual(requests.map((request) => request.messages.at(-1)?.content), [
    "/report",
    DAILY_PROMPT,
    "/SYNC",
    "/sync now",
    "/start@bot",
    " /help",
  ]);
});

test("a failed vault connection does not start polling and a failed start still closes", async () => {
  let started = false;
  await assert.rejects(
    () => runMain(readyEnv, {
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
    () => runMain(readyEnv, {
      connect: async () => ({
        tools: async () => {
          throw new Error("tools failed");
        },
        sync: async () => ({ synced_at: "2026-11-29T08:00:00Z", items_count: 0 }),
        status: async () => ({
          last_sync: null,
          cache_age_minutes: 0,
          items_in_cache: 0,
          bw_status: "unlocked",
        }),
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

function fakeSession(): VaultSession {
  return {
    tools: async () => ({ list_items: { description: "list" } }) as unknown as ToolSet,
    sync: async () => ({ synced_at: "2026-11-29T08:00:00Z", items_count: 0 }),
    status: async () => ({
      last_sync: null,
      cache_age_minutes: 0,
      items_in_cache: 0,
      bw_status: "unlocked",
    }),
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

function sentText(calls: Call[]): string | undefined {
  return calls.find((call) => call.method === "sendRichMessage")?.text;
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
        message_id: sentId++,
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

let sentId = 1_000;

async function runMain(
  env: NodeJS.ProcessEnv,
  deps: Parameters<typeof main>[2] = {},
): Promise<void> {
  const dataDir = await mkdtemp(path.join(tmpdir(), "vault-guardian-index-"));
  try {
    await main(dataDir, env, deps);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
}

function textUpdate(text: string, chatId: number, messageId = 10): Update {
  return {
    update_id: 1,
    message: {
      message_id: messageId,
      date: 1_700_000_000,
      chat: { id: chatId, type: "private", first_name: "Danil" },
      from: { id: chatId, is_bot: false, first_name: "Danil" },
      text,
    },
  };
}

function commandUpdate(text: string, chatId: number, messageId = 10): Update {
  return {
    update_id: 1,
    message: {
      message_id: messageId,
      date: 1_700_000_000,
      chat: { id: chatId, type: "private", first_name: "Danil" },
      from: { id: chatId, is_bot: false, first_name: "Danil" },
      text,
      entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0]?.length ?? text.length }],
    },
  };
}
