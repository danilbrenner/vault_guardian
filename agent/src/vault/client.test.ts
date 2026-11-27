import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import type { LanguageModel, ToolSet } from "ai";
import type { BotFullInfo, Update } from "grammy/types";

import { completeReply, type ReplyRequest } from "../agent/reply.ts";
import { ConfigError, mcpEndpoint } from "../env.ts";
import { main } from "../index.ts";
import { createBot } from "../telegram/telegram.ts";
import { connectVault } from "./client.ts";

const FORBIDDEN = [
  "BW_CLIENTID",
  "BW_CLIENTSECRET",
  "BW_CLIENT_ID",
  "BW_CLIENT_SECRET",
  "BW_PASSWORD",
  "BW_SESSION",
  "BW_MASTER",
  "bw_client_id",
  "bw_client_secret",
  "bw_master_password",
  "BITWARDENCLI",
  "/run/secrets",
];

const readyEnv = {
  TELEGRAM_BOT_TOKEN: "123:abc",
  ALLOWED_CHAT_ID: "42",
  OPENAI_API_KEY: "sk-test",
  OPENAI_MODEL: "gpt-test",
  MCP_BASE_URL: "http://mcp:8080",
};

test("MCP_BASE_URL is required and becomes the streamable HTTP endpoint", () => {
  assert.throws(() => mcpEndpoint({}), ConfigError);
  assert.throws(() => mcpEndpoint({ MCP_BASE_URL: "  " }), ConfigError);
  assert.throws(() => mcpEndpoint({ MCP_BASE_URL: "not-a-url" }), ConfigError);
  assert.throws(() => mcpEndpoint({ MCP_BASE_URL: "ftp://mcp" }), ConfigError);
  assert.throws(() => mcpEndpoint({ MCP_BASE_URL: "http://user:secret@mcp:8080" }), ConfigError);
  assert.throws(() => mcpEndpoint({ MCP_BASE_URL: "http://mcp:8080/mcp" }), ConfigError);
  assert.throws(() => mcpEndpoint({ MCP_BASE_URL: "http://mcp:8080?token=1" }), ConfigError);
  assert.equal(mcpEndpoint({ MCP_BASE_URL: " http://mcp:8080/ " }), "http://mcp:8080/mcp");
  assert.equal(mcpEndpoint({ MCP_BASE_URL: "https://vault.internal" }), "https://vault.internal/mcp");
});

test("connectVault uses streamable HTTP and does not follow redirects", async () => {
  const seen: unknown[] = [];
  const session = await connectVault("http://mcp:8080/mcp", async (config) => {
    seen.push(config);
    return fakeSession();
  });
  assert.equal(seen.length, 1);
  const config = seen[0] as {
    transport: { type: string; url: string; redirect?: string; headers?: unknown };
    clientName?: string;
  };
  assert.equal(config.transport.type, "http");
  assert.equal(config.transport.url, "http://mcp:8080/mcp");
  assert.equal(config.transport.redirect, "error");
  assert.equal(config.transport.headers, undefined);
  assert.equal(config.clientName, "vault-guardian");
  const tools = await session.tools();
  assert.deepEqual(Object.keys(tools), ["list_items"]);
  await session.close();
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
  assert.equal(requests[0]?.prompt, "/sync");
  assert.equal(requests[0]?.tools, tools);
  assert.ok(requests[0]?.stopWhen);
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
      const { calls } = await deliver(bot, textUpdate("/status", 42));
      assert.deepEqual(calls, [{ method: "sendMessage", chatId: 42, text: "locked" }]);
    },
  });
  assert.equal(endpoint, "http://mcp:8080/mcp");
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.prompt, "/status");
  assert.equal(requests[0]?.tools, tools);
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

test("the agent process does not read Bitwarden secrets or call the vault by hand", () => {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
  for (const file of walk(root)) {
    if (file.endsWith(".test.ts")) continue;
    const text = readFileSync(file, "utf8");
    for (const name of FORBIDDEN) {
      assert.equal(text.includes(name), false, `${file} mentions ${name}`);
    }
    assert.equal(text.includes("stdio"), false, file);
    assert.equal(/\bfetch\s*\(/.test(text), false, file);
  }
  const client = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "client.ts"), "utf8");
  assert.match(client, /@ai-sdk\/mcp/);
  assert.match(client, /createMCPClient/);
  assert.match(client, /type:\s*"http"/);
});

function fakeSession() {
  return {
    tools: async () => ({ list_items: { description: "list" } }) as unknown as ToolSet,
    close: async () => {},
  };
}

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

type Call = { method: string; chatId?: number; text?: string };

async function deliver(
  bot: ReturnType<typeof createBot>,
  update: Update,
): Promise<{ calls: Call[] }> {
  bot.botInfo = botInfo;
  const calls: Call[] = [];
  bot.api.config.use(async (_prev, method, payload) => {
    const chatId = "chat_id" in payload ? Number(payload.chat_id) : undefined;
    const text = "text" in payload ? String(payload.text) : undefined;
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
      entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0]?.length ?? text.length }],
    },
  };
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
