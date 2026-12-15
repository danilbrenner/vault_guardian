import assert from "node:assert/strict";
import { mkdirSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";

import type { BotFullInfo, Update } from "grammy/types";

import { DAILY_PROMPT, watchVault } from "../schedule/schedule.ts";
import { createBot } from "../telegram/telegram.ts";
import { createQueue } from "./queue.ts";
import { chainsDbPath, openConversation, type ConversationStore } from "./store.ts";
import { conversationHooks, priorMessages, recordReport } from "./turn.ts";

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

test("the database and its directory are private to this user", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "vault-guardian-perms-"));
  const data = path.join(dir, "data");
  mkdirSync(data, { mode: 0o755 });
  const file = path.join(data, "vault-guardian.db");
  const store = openConversation(file, 42);
  try {
    assert.equal(statSync(data).mode & 0o777, 0o700);
    assert.equal(statSync(file).mode & 0o777, 0o600);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("message ids from another chat do not collide or leak", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "vault-guardian-chats-"));
  const file = path.join(dir, "vault-guardian.db");
  const first = openConversation(file, 42);
  try {
    first.insert(row(1, null, "user", "secret from the old chat"));
  } finally {
    first.close();
  }
  const second = openConversation(file, 99);
  try {
    assert.deepEqual(second.list(), []);
    assert.deepEqual(second.chain(1), []);
    second.insert(row(1, null, "user", "new chat"));
    assert.deepEqual(second.chain(1).map((item) => item.message), ["new chat"]);
    assert.equal(JSON.stringify(second.list()).includes("secret from the old chat"), false);
  } finally {
    second.close();
  }
  const again = openConversation(file, 42);
  try {
    assert.deepEqual(again.chain(1).map((item) => item.message), ["secret from the old chat"]);
  } finally {
    again.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("an unscoped database is attributed to the chat that opens it", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "vault-guardian-migrate-"));
  const file = path.join(dir, "vault-guardian.db");
  const legacy = new DatabaseSync(file);
  legacy.exec(`
    CREATE TABLE messages (
      message_id INTEGER PRIMARY KEY,
      reply_to_id INTEGER,
      role TEXT NOT NULL,
      message TEXT NOT NULL,
      received_at TEXT NOT NULL
    )
  `);
  legacy.exec(`
    CREATE TABLE turns (
      message_id INTEGER PRIMARY KEY,
      status TEXT NOT NULL,
      draft TEXT
    )
  `);
  legacy.prepare("INSERT INTO turns (message_id, status, draft) VALUES (?, ?, ?)").run(1, "pending", null);
  legacy.prepare("INSERT INTO messages (message_id, reply_to_id, role, message, received_at) VALUES (?, ?, ?, ?, ?)").run(
    1,
    null,
    "user",
    "old secret",
    "2026-12-12T00:00:00.000Z",
  );
  legacy.close();
  const owner = openConversation(file, 42);
  try {
    assert.deepEqual(owner.chain(1).map((item) => item.message), ["old secret"]);
  } finally {
    owner.close();
  }
  const other = openConversation(file, 7);
  try {
    assert.deepEqual(other.chain(1), []);
    assert.equal(JSON.stringify(other.list()).includes("old secret"), false);
    other.insert(row(1, null, "user", "other chat"));
    assert.deepEqual(other.chain(1).map((item) => item.message), ["other chat"]);
  } finally {
    other.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("the database sits next to the important-item CSV", () => {
  assert.equal(
    chainsDbPath("/var/lib/vault-guardian/important.csv"),
    "/var/lib/vault-guardian/vault-guardian.db",
  );
});

test("a parent walk loads only that chain and a fork does not include the other path", async () => {
  const { store, cleanup } = await tempStore();
  try {
    store.insert(row(1, null, "user", "List gmail logins"));
    store.insert(row(2, 1, "assistant", "Gmail (a***@gmail.com), Work (b***@gmail.com)"));
    store.insert(row(3, 2, "user", "make second one important"));
    store.insert(row(4, 3, "assistant", "I added Work (b***@gmail.com) to important"));
    store.insert(row(6, 2, "user", "make the first one important"));

    assert.deepEqual(store.chain(2).map((item) => item.messageId), [1, 2]);
    assert.deepEqual(store.chain(6).map((item) => item.message), [
      "List gmail logins",
      "Gmail (a***@gmail.com), Work (b***@gmail.com)",
      "make the first one important",
    ]);
    assert.equal(store.chain(6).some((item) => item.messageId === 3), false);
    assert.equal(store.chain(6).some((item) => item.messageId === 4), false);
    assert.deepEqual(store.chain(99), []);
  } finally {
    store.close();
    await cleanup();
  }
});

test("a cycle stops the parent walk", async () => {
  const { store, cleanup } = await tempStore();
  try {
    store.insert(row(1, 2, "user", "first"));
    store.insert(row(2, 1, "assistant", "second"));
    store.insert(row(5, 5, "user", "self"));
    assert.deepEqual(store.chain(1).map((item) => item.messageId), [2, 1]);
    assert.deepEqual(store.chain(5).map((item) => item.messageId), [5]);
  } finally {
    store.close();
    await cleanup();
  }
});

test("a missing parent is stored so the next reply keeps that ancestor", async () => {
  const { store, cleanup } = await tempStore();
  try {
    const parent = {
      messageId: 99,
      text: "I couldn't complete that request. Please try again.",
      role: "assistant" as const,
      receivedAt: "2026-12-12T00:00:00.000Z",
    };
    assert.deepEqual(priorMessages(store, parent), [{
      role: "assistant",
      content: parent.text,
    }]);
    store.insert(row(8, 99, "user", "make this one important"));
    assert.deepEqual(store.chain(8).map((item) => item.messageId), [99, 8]);
    assert.deepEqual(priorMessages(store, { ...parent, text: "" }), [{
      role: "assistant",
      content: parent.text,
    }]);
    assert.deepEqual(priorMessages(store, null), []);
  } finally {
    store.close();
    await cleanup();
  }
});

test("a replayed update resumes a stored turn instead of sending a failure reply", async () => {
  const { store, cleanup } = await tempStore();
  try {
    const hooks = conversationHooks(store, () => "2026-12-12T00:00:00.000Z");
    hooks.begin({
      messageId: 12,
      text: "what is weak?",
      receivedAt: "2026-12-12T00:00:00.000Z",
      replyTo: null,
    });
    let calls = 0;
    const bot = createBot("123:test", {
      allowedChatId: 42,
      reply: async () => {
        calls += 1;
        return "GitHub is weak.";
      },
      conversation: hooks,
    });
    bot.botInfo = botInfo;
    const sent: string[] = [];
    bot.api.config.use(async (_prev, method, payload) => {
      if (method === "sendRichMessage" || method === "sendMessage") {
        const text = payload && typeof payload === "object" && "rich_message" in payload
          && payload.rich_message !== null
          && typeof payload.rich_message === "object"
          && "markdown" in payload.rich_message
          ? String(payload.rich_message.markdown)
          : "";
        sent.push(text);
      }
      return {
        ok: true,
        result: { message_id: 13, date: 1, chat: { id: 42, type: "private", first_name: "Danil" } },
      } as never;
    });
    await bot.handleUpdate(textUpdate("what is weak?", 12));
    assert.equal(calls, 1);
    assert.deepEqual(sent, ["GitHub is weak."]);
    assert.equal(store.list().filter((item) => item.role === "user").length, 1);
    assert.equal(store.list().some((item) => item.message === "I couldn't complete that request. Please try again."), false);
  } finally {
    store.close();
    await cleanup();
  }
});

test("a completed turn is not repeated and a stored reply is sent without another model call", async () => {
  const { store, cleanup } = await tempStore();
  try {
    const hooks = conversationHooks(store, () => "2026-12-12T00:00:00.000Z");
    let calls = 0;
    const bot = createBot("123:test", {
      allowedChatId: 42,
      reply: async () => {
        calls += 1;
        return "from the model";
      },
      conversation: hooks,
    });
    bot.botInfo = botInfo;
    const sent: string[] = [];
    bot.api.config.use(async (_prev, method, payload) => {
      if (method === "sendRichMessage" || method === "sendMessage") {
        const text = payload && typeof payload === "object" && "rich_message" in payload
          && payload.rich_message !== null
          && typeof payload.rich_message === "object"
          && "markdown" in payload.rich_message
          ? String(payload.rich_message.markdown)
          : "";
        sent.push(text);
      }
      return {
        ok: true,
        result: { message_id: 13, date: 1, chat: { id: 42, type: "private", first_name: "Danil" } },
      } as never;
    });
    hooks.begin({
      messageId: 12,
      text: "what is weak?",
      receivedAt: "2026-12-12T00:00:00.000Z",
      replyTo: null,
    });
    hooks.stage(12, "already answered");
    await bot.handleUpdate(textUpdate("what is weak?", 12));
    await bot.handleUpdate(textUpdate("what is weak?", 12));
    assert.equal(calls, 0);
    assert.deepEqual(sent, ["already answered"]);
    assert.equal(store.list().some((item) => item.role === "assistant" && item.message === "already answered"), true);
  } finally {
    store.close();
    await cleanup();
  }
});

test("a failed send keeps the user row and does not store the reply or the failure sentence", async () => {
  const { store, cleanup } = await tempStore();
  try {
    const bot = createBot("123:test", {
      allowedChatId: 42,
      reply: async () => "GitHub (d***l@gmail.com) is weak.",
      conversation: conversationHooks(store),
    });
    bot.botInfo = botInfo;
    bot.api.config.use(async (_prev, method) => {
      if (method === "sendRichMessage" || method === "sendMessage") {
        throw new Error("telegram unavailable");
      }
      return { ok: true, result: true } as never;
    });
    await bot.handleUpdate(textUpdate("what is weak?", 12));
    assert.deepEqual(store.list().map((item) => item.message), ["what is weak?"]);
    assert.equal(store.list().some((item) => item.role === "assistant"), false);
  } finally {
    store.close();
    await cleanup();
  }
});

test("a rejected generation keeps the user row and does not store the failure sentence", async () => {
  const { store, cleanup } = await tempStore();
  try {
    const bot = createBot("123:test", {
      allowedChatId: 42,
      reply: async () => {
        throw new Error("provider rejected the path");
      },
      conversation: conversationHooks(store),
    });
    bot.botInfo = botInfo;
    bot.api.config.use(async () => ({ ok: true, result: true }) as never);
    await bot.handleUpdate(textUpdate("make this one important", 12));
    assert.deepEqual(store.list().map((item) => item.message), ["make this one important"]);
    assert.equal(store.list().some((item) => item.role === "assistant"), false);
  } finally {
    store.close();
    await cleanup();
  }
});

test("a reply passes the stored chain and not the other fork", async () => {
  const { store, cleanup } = await tempStore();
  try {
    store.insert(row(1, null, "user", "List gmail logins"));
    store.insert(row(2, 1, "assistant", "Gmail (a***@gmail.com), Work (b***@gmail.com)"));
    store.insert(row(4, 2, "assistant", "I added Work (b***@gmail.com) to important"));
    const seen: Array<{ text: string; prior: unknown }> = [];
    const bot = createBot("123:test", {
      allowedChatId: 42,
      reply: async (text, prior) => {
        seen.push({ text, prior });
        return "I added Gmail (a***@gmail.com) to important";
      },
      conversation: conversationHooks(store, () => "2026-12-12T00:00:00.000Z"),
    });
    bot.botInfo = botInfo;
    bot.api.config.use(async () => ({
      ok: true,
      result: {
        message_id: 7,
        date: 1,
        chat: { id: 42, type: "private", first_name: "Danil" },
      },
    }) as never);
    await bot.handleUpdate(replyUpdate(6, 2, "make the first one important"));
    assert.deepEqual(seen, [{
      text: "make the first one important",
      prior: [
        { role: "user", content: "List gmail logins" },
        { role: "assistant", content: "Gmail (a***@gmail.com), Work (b***@gmail.com)" },
      ],
    }]);
    const saved = store.chain(7);
    assert.equal(saved.at(-1)?.role, "assistant");
    assert.equal(saved.at(-1)?.replyToId, 6);
    assert.equal(saved.some((item) => item.messageId === 4), false);
  } finally {
    store.close();
    await cleanup();
  }
});

test("a direct command is stored so a later reply keeps that path", async () => {
  const { store, cleanup } = await tempStore();
  try {
    const seen: Array<{ text: string; prior: unknown }> = [];
    const bot = createBot("123:test", {
      allowedChatId: 42,
      reply: async (text, prior) => {
        seen.push({ text, prior });
        return text === "/help" ? "help text" : "continued";
      },
      conversation: conversationHooks(store, () => "2026-12-12T00:00:00.000Z"),
    });
    bot.botInfo = botInfo;
    let sentId = 3;
    bot.api.config.use(async (_prev, method) => {
      const messageId = method === "sendRichMessage" || method === "sendMessage" ? sentId++ : 1;
      return {
        ok: true,
        result: { message_id: messageId, date: 1, chat: { id: 42, type: "private", first_name: "Danil" } },
      } as never;
    });
    await bot.handleUpdate(textUpdate("/help", 5));
    await bot.handleUpdate(replyUpdate(8, 3, "what does sync do?"));
    assert.deepEqual(store.chain(4).map((item) => item.message), [
      "/help",
      "help text",
      "what does sync do?",
      "continued",
    ]);
    assert.deepEqual(seen[1], {
      text: "what does sync do?",
      prior: [
        { role: "user", content: "/help" },
        { role: "assistant", content: "help text" },
      ],
    });
  } finally {
    store.close();
    await cleanup();
  }
});

test("a reply to a rich message uses its text when text and caption are absent", async () => {
  const { store, cleanup } = await tempStore();
  try {
    const seen: Array<{ text: string; prior: unknown }> = [];
    const bot = createBot("123:test", {
      allowedChatId: 42,
      reply: async (text, prior) => {
        seen.push({ text, prior });
        return "continued";
      },
      conversation: conversationHooks(store),
    });
    bot.botInfo = botInfo;
    bot.api.config.use(async () => ({
      ok: true,
      result: { message_id: 9, date: 1, chat: { id: 42, type: "private", first_name: "Danil" } },
    }) as never);
    await bot.handleUpdate(richReplyUpdate(8, 7, "make this one important"));
    assert.deepEqual(seen, [{
      text: "make this one important",
      prior: [{ role: "assistant", content: "GitHub is weak." }],
    }]);
  } finally {
    store.close();
    await cleanup();
  }
});

test("a sent report is stored without its prompt or a parent", async () => {
  const { store, cleanup } = await tempStore();
  const prompts: string[] = [];
  let weeklyRun: (() => Promise<void>) | undefined;
  try {
    const handle = watchVault({
      bot: {
        api: {
          sendRichMessage: async () => ({ message_id: 20 }),
          sendMessage: async () => {
            throw new Error("plain send");
          },
        },
      },
      chatId: 42,
      daily: "0 8 * * *",
      weekly: "0 8 * * 1",
      refresh: async () => {},
      findings: async () => [],
      stateFile: path.join(tmpdir(), "unused.findings"),
      reply: async (text) => {
        prompts.push(text);
        return "1. GitHub (d***l@gmail.com) is weak.";
      },
      rememberSent: (messageId, text) => {
        recordReport(store, messageId, text, "2026-12-12T08:00:00.000Z");
      },
      schedule: (expression, run) => {
        if (expression === "0 8 * * 1") weeklyRun = run;
        return { stop: () => {} };
      },
    });
    await weeklyRun?.();
    handle.stop();
    assert.deepEqual(prompts, ["/report"]);
    assert.deepEqual(store.list(), [{
      messageId: 20,
      replyToId: null,
      role: "assistant",
      message: "1. GitHub (d***l@gmail.com) is weak.",
      receivedAt: "2026-12-12T08:00:00.000Z",
    }]);
    assert.equal(JSON.stringify(store.list()).includes(DAILY_PROMPT), false);
    assert.equal(JSON.stringify(store.list()).includes("/report"), false);
  } finally {
    store.close();
    await cleanup();
  }
});

test("the next turn waits, including a scheduled report", async () => {
  const enqueue = createQueue();
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let weeklyStarted = false;
  let userStarted = false;
  let weeklyRun: (() => Promise<void>) | undefined;
  const handle = watchVault({
    bot: {
      api: {
        sendRichMessage: async () => ({ message_id: 30 }),
        sendMessage: async () => {},
      },
    },
    chatId: 42,
    daily: "0 8 * * *",
    weekly: "0 8 * * 1",
    refresh: async () => {},
    findings: async () => [],
    stateFile: path.join(tmpdir(), "unused-queue.findings"),
    reply: async () => {
      weeklyStarted = true;
      await gate;
      return "report";
    },
    enqueue,
    schedule: (expression, run) => {
      if (expression === "0 8 * * 1") weeklyRun = run;
      return { stop: () => {} };
    },
  });
  const weekly = weeklyRun?.();
  await waitFor(() => weeklyStarted);
  const user = enqueue(async () => {
    userStarted = true;
  });
  await delay(20);
  assert.equal(userStarted, false);
  release?.();
  await weekly;
  await user;
  handle.stop();
  assert.equal(userStarted, true);
});

function row(
  messageId: number,
  replyToId: number | null,
  role: "user" | "assistant",
  message: string,
) {
  return {
    messageId,
    replyToId,
    role,
    message,
    receivedAt: "2026-12-12T00:00:00.000Z",
  };
}

function textUpdate(text: string, messageId: number): Update {
  return {
    update_id: 1,
    message: {
      message_id: messageId,
      date: 1_700_000_000,
      chat: { id: 42, type: "private", first_name: "Danil" },
      from: { id: 42, is_bot: false, first_name: "Danil" },
      text,
    },
  };
}

function richReplyUpdate(messageId: number, replyToId: number, text: string): Update {
  return {
    update_id: 3,
    message: {
      message_id: messageId,
      date: 1_700_000_000,
      chat: { id: 42, type: "private", first_name: "Danil" },
      from: { id: 42, is_bot: false, first_name: "Danil" },
      text,
      reply_to_message: {
        message_id: replyToId,
        date: 1_700_000_000,
        chat: { id: 42, type: "private", first_name: "Vault Guardian" },
        from: { id: 1, is_bot: true, first_name: "Vault Guardian" },
        rich_message: {
          blocks: [{ type: "paragraph", text: { type: "bold", text: "GitHub is weak." } }],
        },
      },
    },
  } as Update;
}

function replyUpdate(messageId: number, replyToId: number, text: string): Update {
  return {
    update_id: 2,
    message: {
      message_id: messageId,
      date: 1_700_000_000,
      chat: { id: 42, type: "private", first_name: "Danil" },
      from: { id: 42, is_bot: false, first_name: "Danil" },
      text,
      reply_to_message: {
        message_id: replyToId,
        date: 1_700_000_000,
        chat: { id: 42, type: "private", first_name: "Vault Guardian" },
        from: { id: 1, is_bot: true, first_name: "Vault Guardian" },
        text: "stored parent",
      },
    },
  } as Update;
}

async function tempStore(): Promise<{ store: ConversationStore; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(path.join(tmpdir(), "vault-guardian-chains-"));
  const store = openConversation(path.join(dir, "vault-guardian.db"), 42);
  return {
    store,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitFor(ready: () => boolean): Promise<void> {
  const started = Date.now();
  while (!ready()) {
    if (Date.now() - started > 1_000) throw new Error("timed out");
    await delay(5);
  }
}
