import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import type { LanguageModel } from "ai";
import { GrammyError } from "grammy";

import { ConfigError } from "../env.ts";
import { main } from "../app.ts";
import { SerialQueue } from "../conversation/queue.ts";
import {
  DAILY_PROMPT,
  scheduleFromEnv,
  startScheduler,
  watchVault,
} from "./schedule.ts";

test("cron defaults are 08:00 daily and Monday 08:00, and standard cron syntax is accepted", () => {
  assert.deepEqual(scheduleFromEnv({}), {
    daily: "0 8 * * *",
    weekly: "0 8 * * 1",
  });
  assert.deepEqual(scheduleFromEnv({
    DAILY_CRON: "*/15 9-17 * * 1-5",
    WEEKLY_CRON: "0 8 * * 0",
  }), {
    daily: "*/15 9-17 * * 1-5",
    weekly: "0 8 * * 0",
  });
  assert.throws(() => scheduleFromEnv({ DAILY_CRON: "not cron" }), ConfigError);
  assert.throws(() => scheduleFromEnv({ WEEKLY_CRON: "60 8 * * 1" }), ConfigError);
});

test("node-cron schedules both jobs, serializes coincident runs, and stops both tasks", async () => {
  const queued: Array<{ expression: string; run: () => Promise<void>; stopped: boolean }> = [];
  const runs: string[] = [];
  const handle = startScheduler({
    schedule: (expression, run) => {
      const entry = { expression, run, stopped: false };
      queued.push(entry);
      return { stop: () => { entry.stopped = true; } };
    },
    daily: "0 8 * * *",
    weekly: "0 8 * * 1",
    runDaily: async () => { runs.push("daily"); },
    runWeekly: async () => { runs.push("weekly"); },
  });
  assert.deepEqual(queued.map(({ expression }) => expression), ["0 8 * * *", "0 8 * * 1"]);
  await Promise.all([queued[0]!.run(), queued[1]!.run()]);
  assert.deepEqual(runs, ["daily", "weekly"]);

  handle.stop();
  assert.deepEqual(queued.map(({ stopped }) => stopped), [true, true]);
});

test("an invalid cron does not connect or start polling", async (t) => {
  const dir = await tempDataDir(t);
  let connected = false;
  let started = false;
  await assert.rejects(
    () => main(dir, {
      TELEGRAM_BOT_TOKEN: "123:abc",
      ALLOWED_CHAT_ID: "42",
      OPENAI_API_KEY: "sk-test",
      OPENAI_MODEL: "gpt-test",
      MCP_BASE_URL: "http://mcp:8080",
      DAILY_CRON: "not cron",
    }, {
      connect: async () => {
        connected = true;
        throw new Error("should not connect");
      },
      start: async () => {
        started = true;
      },
    }),
    ConfigError,
  );
  assert.equal(connected, false);
  assert.equal(started, false);
});

test("stopping the scheduler waits for the active run", async () => {
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started = false;
  let weekly: (() => Promise<void>) | undefined;
  const handle = startScheduler({
    schedule: (expression, run) => {
      if (expression === "0 8 * * 1") weekly = run;
      return { stop: () => {} };
    },
    daily: "0 8 * * *",
    weekly: "0 8 * * 1",
    runDaily: async () => {},
    runWeekly: async () => {
      started = true;
      await gate;
    },
  });
  const running = weekly?.();
  await waitFor(() => started);
  let stopped = false;
  const stopping = handle.stop().then(() => {
    stopped = true;
  });
  await delay(20);
  assert.equal(stopped, false);
  release?.();
  await running;
  await stopping;
  assert.equal(stopped, true);
});

test("entrypoint waits for the scheduler to finish before closing", async (t) => {
  const order: string[] = [];
  await main(await tempDataDir(t), {
    TELEGRAM_BOT_TOKEN: "123:abc",
    ALLOWED_CHAT_ID: "42",
    OPENAI_API_KEY: "sk-test",
    OPENAI_MODEL: "gpt-test",
    MCP_BASE_URL: "http://mcp:8080",
  }, {
    connect: async () => ({
      tools: async () => ({}),
      sync: async () => ({ synced_at: "2026-11-29T08:00:00Z", items_count: 0 }),
      status: async () => ({
        last_sync: null,
        cache_age_minutes: 0,
        items_in_cache: 0,
        bw_status: "unlocked",
      }),
      close: async () => { order.push("close"); },
    }),
    schedule: () => ({
      stop: async () => {
        order.push("draining");
        await delay(20);
        order.push("drained");
      },
    }),
    start: async () => { order.push("start"); },
  });
  assert.deepEqual(order, ["start", "draining", "drained", "close"]);
});

test("entrypoint schedules before polling and stops after", async (t) => {
  const order: string[] = [];
  await main(await tempDataDir(t), {
    TELEGRAM_BOT_TOKEN: "123:abc",
    ALLOWED_CHAT_ID: "42",
    OPENAI_API_KEY: "sk-test",
    OPENAI_MODEL: "gpt-test",
    MCP_BASE_URL: "http://mcp:8080",
  }, {
    connect: async () => ({
      tools: async () => ({}),
      sync: async () => ({ synced_at: "2026-11-29T08:00:00Z", items_count: 0 }),
      status: async () => ({
        last_sync: null,
        cache_age_minutes: 0,
        items_in_cache: 0,
        bw_status: "unlocked",
      }),
      close: async () => { order.push("close"); },
    }),
    schedule: () => {
      order.push("schedule");
      return { stop: () => { order.push("stop"); } };
    },
    start: async () => { order.push("start"); },
  });
  assert.deepEqual(order, ["schedule", "start", "stop", "close"]);
});

test("daily and weekly reports always generate and record only after sending", async () => {
  assert.equal(
    DAILY_PROMPT,
    "Daily check. Review the current vulnerabilities in important items and write the report.",
  );
  const generated = { report: "generated report", memory: { vulnerabilities: [] } };
  const calls: Array<{ text: string; prior: unknown }> = [];
  const events: string[] = [];
  const sent: Array<{ chatId: number; text: string; skipEntityDetection: boolean }> = [];
  let dailyRun: (() => Promise<void>) | undefined;
  let weeklyRun: (() => Promise<void>) | undefined;
  const handle = watchVault({
    bot: {
      api: {
        sendRichMessage: async (chatId, rich) => {
          events.push("send");
          sent.push({
            chatId,
            text: rich.markdown,
            skipEntityDetection: rich.skip_entity_detection,
          });
        },
        sendMessage: async () => {
          throw new Error("plain send");
        },
      },
    },
    chatId: 42,
    daily: "0 8 * * *",
    weekly: "0 8 * * 1",
    sync: async () => {
      events.push("sync");
    },
    answer: async (text) => {
      calls.push({ text, prior: undefined });
      events.push(`generate:${text}`);
      return {
        text: generated.report,
        accepted() { events.push(`record:${generated.report}`); },
      };
    },
    schedule: (expression, run) => {
      if (expression === "0 8 * * *") dailyRun = run;
      if (expression === "0 8 * * 1") weeklyRun = run;
      return { stop: () => {} };
    },
  });
  await dailyRun?.();
  await weeklyRun?.();
  await handle.stop();
  assert.deepEqual(calls, [
    { text: DAILY_PROMPT, prior: undefined },
    { text: "/report", prior: undefined },
  ]);
  assert.deepEqual(sent, [
    { chatId: 42, text: "generated report", skipEntityDetection: true },
    { chatId: 42, text: "generated report", skipEntityDetection: true },
  ]);
  assert.deepEqual(events, [
    "sync",
    `generate:${DAILY_PROMPT}`,
    "send",
    "record:generated report",
    "sync",
    "generate:/report",
    "send",
    "record:generated report",
  ]);
});

test("a scheduled report rejection is logged and is not sent or recorded", async () => {
  const events: string[] = [];
  const errors: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
  let dailyRun: (() => Promise<void>) | undefined;
  try {
    const handle = watchVault({
      chatId: 42,
      daily: "0 8 * * *",
      weekly: "0 8 * * 1",
      sync: async () => {
        events.push("sync");
      },
      answer: async (text) => {
        events.push(`generate:${text}`);
        throw new Error("generation failed");
      },
      bot: {
        api: {
          sendRichMessage: async () => { events.push("send"); },
          sendMessage: async () => {},
        },
      },
      schedule: (expression, run) => {
        if (expression === "0 8 * * *") dailyRun = run;
        return { stop: () => {} };
      },
    });
    await dailyRun?.();
    await handle.stop();
    assert.deepEqual(events, ["sync", `generate:${DAILY_PROMPT}`]);
    assert.deepEqual(errors, ["scheduler: Error"]);
  } finally {
    console.error = original;
  }
});

test("a scheduled formatting rejection is resent as plain text", async () => {
  const sent: string[] = [];
  const events: string[] = [];
  let weeklyRun: (() => Promise<void>) | undefined;
  const handle = watchVault({
    bot: {
      api: {
        sendRichMessage: async () => {
          events.push("rich");
          throw formattingRejection("Bad Request: can't parse rich message");
        },
        sendMessage: async (_chatId, text) => {
          events.push("plain");
          sent.push(String(text));
        },
      },
    },
    chatId: 42,
    daily: "0 8 * * *",
    weekly: "0 8 * * 1",
    sync: async () => {
      events.push("sync");
    },
    answer: async () => {
      events.push("generate");
      return {
        text: "weekly body",
        accepted() { events.push("record"); },
      };
    },
    schedule: (expression, run) => {
      if (expression === "0 8 * * 1") weeklyRun = run;
      return { stop: () => {} };
    },
  });
  await weeklyRun?.();
  await waitFor(() => sent.length > 0);
  await handle.stop();
  assert.deepEqual(sent, ["weekly body"]);
  assert.deepEqual(events, ["sync", "generate", "rich", "plain", "record"]);
});

test("a scheduled non-formatting failure is logged and not resent", async () => {
  const sent: string[] = [];
  const events: string[] = [];
  const errors: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
  let weeklyRun: (() => Promise<void>) | undefined;
  try {
    const handle = watchVault({
      bot: {
        api: {
          sendRichMessage: async () => {
            events.push("rich");
            throw formattingRejection("Bad Request: RICH_MESSAGE_TEXT_TOO_LONG");
          },
          sendMessage: async (_chatId, text) => {
            events.push("plain");
            sent.push(String(text));
          },
        },
      },
      chatId: 42,
      daily: "0 8 * * *",
      weekly: "0 8 * * 1",
      sync: async () => {
        events.push("sync");
      },
      answer: async () => {
        events.push("generate");
        return {
          text: "weekly body",
          accepted() { events.push("record"); },
        };
      },
      schedule: (expression, run) => {
        if (expression === "0 8 * * 1") weeklyRun = run;
        return { stop: () => {} };
      },
    });
    await weeklyRun?.();
    await waitFor(() => errors.length > 0);
    await handle.stop();
    assert.deepEqual(sent, []);
    assert.deepEqual(errors, ["scheduler: GrammyError"]);
    assert.deepEqual(events, ["sync", "generate", "rich"]);
  } finally {
    console.error = original;
  }
});

test("a scheduled sync runs inside the queue and a failure does not generate or send", async () => {
  const events: string[] = [];
  const errors: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
  const queue = new SerialQueue();
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let dailyRun: (() => Promise<void>) | undefined;
  try {
    const handle = watchVault({
      bot: {
        api: {
          sendRichMessage: async () => {
            events.push("send");
          },
          sendMessage: async () => {},
        },
      },
      chatId: 42,
      daily: "0 8 * * *",
      weekly: "0 8 * * 1",
      sync: async () => {
        events.push("sync");
        await gate;
      },
      answer: async () => {
        events.push("generate");
        return { text: "report", accepted() { events.push("record"); } };
      },
      queue,
      schedule: (expression, run) => {
        if (expression === "0 8 * * *") dailyRun = run;
        return { stop: () => {} };
      },
    });
    const running = dailyRun?.();
    await waitFor(() => events.includes("sync"));
    let userStarted = false;
    const user = queue.enqueue(async () => {
      userStarted = true;
      events.push("user");
    });
    await delay(20);
    assert.equal(userStarted, false);
    assert.deepEqual(events, ["sync"]);
    release?.();
    await running;
    await user;
    await handle.stop();
    assert.deepEqual(events, ["sync", "generate", "send", "record", "user"]);

    events.length = 0;
    errors.length = 0;
    let failedRun: (() => Promise<void>) | undefined;
    const failed = watchVault({
      bot: {
        api: {
          sendRichMessage: async () => {
            events.push("send");
          },
          sendMessage: async () => {},
        },
      },
      chatId: 42,
      daily: "0 8 * * *",
      weekly: "0 8 * * 1",
      sync: async () => {
        throw new Error("sync failed");
      },
      answer: async () => {
        events.push("generate");
        return { text: "report", accepted() { events.push("record"); } };
      },
      schedule: (expression, run) => {
        if (expression === "0 8 * * *") failedRun = run;
        return { stop: () => {} };
      },
    });
    await failedRun?.();
    await failed.stop();
    assert.deepEqual(events, []);
    assert.deepEqual(errors, ["scheduler: Error"]);
  } finally {
    console.error = original;
  }
});

test("entrypoint scheduled jobs sync before generating", async (t) => {
  const events: string[] = [];
  let dailyRun: (() => Promise<void>) | undefined;
  let weeklyRun: (() => Promise<void>) | undefined;
  await main(await tempDataDir(t), {
    TELEGRAM_BOT_TOKEN: "123:abc",
    ALLOWED_CHAT_ID: "42",
    OPENAI_API_KEY: "sk-test",
    OPENAI_MODEL: "gpt-test",
    MCP_BASE_URL: "http://mcp:8080",
  }, {
    connect: async () => ({
      tools: async () => ({}),
      sync: async () => {
        events.push("sync");
        return { synced_at: "2026-11-29T08:00:00Z", items_count: 1 };
      },
      status: async () => ({
        last_sync: "2026-11-29T08:00:00Z",
        cache_age_minutes: 0,
        items_in_cache: 1,
        bw_status: "unlocked" as const,
      }),
      close: async () => {},
    }),
    generate: async (request) => {
      events.push(`generate:${request.messages.at(-1)?.content}`);
      return {
        text: "scheduled report",
        output: { report: "scheduled report", memory: { vulnerabilities: [] } },
      };
    },
    languageModel: () => ({}) as LanguageModel,
    cron: (expression, run) => {
      if (expression === "0 8 * * *") dailyRun = run;
      if (expression === "0 8 * * 1") weeklyRun = run;
      return { stop: () => {} };
    },
    start: async (bot) => {
      bot.api.config.use(async (_prev, method) => {
        events.push(method);
        return {
          ok: true,
          result: { message_id: 50, date: 1, chat: { id: 42, type: "private", first_name: "Danil" } },
        } as Awaited<ReturnType<typeof _prev>>;
      });
      await dailyRun?.();
      await weeklyRun?.();
    },
  });
  assert.deepEqual(events, [
    "sync",
    `generate:${DAILY_PROMPT}`,
    "sendRichMessage",
    "sync",
    "generate:/report",
    "sendRichMessage",
  ]);
});

function formattingRejection(description: string): GrammyError {
  return new GrammyError("Call to 'sendRichMessage' failed!", {
    ok: false,
    error_code: 400,
    description,
  }, "sendRichMessage", {});
}

async function tempDataDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "vault-guardian-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function waitFor(ready: () => boolean): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (ready()) resolve();
      else if (Date.now() - start > 1_000) reject(new Error("timed out waiting for the scheduler"));
      else setTimeout(tick, 10);
    };
    tick();
  });
}
