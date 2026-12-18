import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { GrammyError } from "grammy";

import { ConfigError } from "../env.ts";
import { findingFingerprint, type Finding } from "../important/findings.ts";
import { saveImportant } from "../important/store.ts";
import { main } from "../app.ts";
import type { Login } from "../vault/items.ts";
import {
  DAILY_PROMPT,
  findingsStatePath,
  loadFindings,
  readFindingsState,
  runDaily,
  runWeekly,
  scheduleFromEnv,
  startScheduler,
  watchVault,
  writeFindingsState,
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

test("the finding set ignores age", () => {
  const young = finding({ id: "gh", age_days: 1 });
  const old = finding({ id: "gh", age_days: 640 });
  assert.equal(findingFingerprint([young]), findingFingerprint([old]));
  assert.notEqual(findingFingerprint([young]), findingFingerprint([finding({ id: "mail", strength: "VeryWeak" })]));
});

test("daily sends only when the critical finding set changes", async () => {
  const state = await tempFile("state.findings");
  const seen: string[] = [];
  const sent: string[] = [];
  let age = 1;
  const findings = async () => [finding({ id: "gh", age_days: age })];
  const deps = {
    findings,
    readState: () => readFindingsState(state),
    writeState: (value: string) => writeFindingsState(state, value),
    reply: async (text: string) => {
      seen.push(text);
      return "report body";
    },
    send: async (text: string) => {
      sent.push(text);
    },
  };

  assert.equal(await runDaily(deps), "sent");
  age = 640;
  assert.equal(await runDaily(deps), "silent");
  assert.deepEqual(seen, [DAILY_PROMPT]);
  assert.deepEqual(sent, ["report body"]);
  assert.equal(DAILY_PROMPT.startsWith("/"), false);

  await assert.rejects(() => runDaily({
    ...deps,
    findings: async () => [finding({ id: "mail" })],
    reply: async () => "new",
    send: async () => {
      throw new Error("telegram down");
    },
  }), /telegram down/);
  assert.equal(await readFindingsState(state), findingFingerprint([finding({ id: "gh" })]));
  await rm(path.dirname(state), { recursive: true, force: true });
});

test("a first run with no findings is silent and later emptiness still sends when problems clear", async () => {
  const state = await tempFile("state.findings");
  const sent: string[] = [];
  let current: Finding[] = [];
  const deps = {
    findings: async () => current,
    readState: () => readFindingsState(state),
    writeState: (value: string) => writeFindingsState(state, value),
    reply: async () => "cleared",
    send: async (text: string) => {
      sent.push(text);
    },
  };
  assert.equal(await runDaily(deps), "silent");
  assert.deepEqual(sent, []);
  assert.equal(await readFindingsState(state), "");
  assert.equal(await runDaily(deps), "silent");
  current = [finding({ id: "gh" })];
  assert.equal(await runDaily(deps), "sent");
  current = [];
  assert.equal(await runDaily(deps), "sent");
  assert.deepEqual(sent, ["cleared", "cleared"]);
  await rm(path.dirname(state), { recursive: true, force: true });
});

test("weekly always sends /report through the agent", async () => {
  const seen: string[] = [];
  const sent: string[] = [];
  await runWeekly({
    reply: async (text) => {
      seen.push(text);
      return "weekly report";
    },
    send: async (text) => {
      sent.push(text);
    },
  });
  assert.deepEqual(seen, ["/report"]);
  assert.deepEqual(sent, ["weekly report"]);
  await assert.rejects(() => runWeekly({
    reply: async () => {
      throw new Error("model down");
    },
    send: async () => {
      sent.push("should-not-send");
    },
  }), /model down/);
  assert.deepEqual(sent, ["weekly report"]);
});

test("loadFindings includes only listed items with non-strong passwords", async () => {
  const file = await tempFile("important.csv");
  await saveImportant(file, [{ id: "weak" }, { id: "allowed" }]);
  const findings = await loadFindings(file, {
    listItems: async () => [
      login({ id: "weak", name: "GitHub", strength: "Weak" }),
      login({ id: "allowed", name: "Mail", strength: "Strong" }),
      login({ id: "other", name: "News", strength: "VeryWeak" }),
    ],
  });
  assert.deepEqual(findings.map((item) => item.id), ["weak"]);
  assert.equal(JSON.stringify(findings).includes("pwned_count"), false);
  await rm(path.dirname(file), { recursive: true, force: true });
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

test("an invalid cron does not connect or start polling", async () => {
  let connected = false;
  let started = false;
  await assert.rejects(
    () => main({
      TELEGRAM_BOT_TOKEN: "123:abc",
      ALLOWED_CHAT_ID: "42",
      OPENAI_API_KEY: "sk-test",
      OPENAI_MODEL: "gpt-test",
      MCP_BASE_URL: "http://mcp:8080",
      IMPORTANT_PATH: "/tmp/vault-guardian-unused/important.csv",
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

test("entrypoint waits for the scheduler to finish before closing", async () => {
  const order: string[] = [];
  await main({
    TELEGRAM_BOT_TOKEN: "123:abc",
    ALLOWED_CHAT_ID: "42",
    OPENAI_API_KEY: "sk-test",
    OPENAI_MODEL: "gpt-test",
    MCP_BASE_URL: "http://mcp:8080",
    IMPORTANT_PATH: "/tmp/vault-guardian-unused/important.csv",
  }, {
    connect: async () => ({
      tools: async () => ({}),
      listItems: async () => [],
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

test("entrypoint schedules before polling and stops after", async () => {
  const order: string[] = [];
  await main({
    TELEGRAM_BOT_TOKEN: "123:abc",
    ALLOWED_CHAT_ID: "42",
    OPENAI_API_KEY: "sk-test",
    OPENAI_MODEL: "gpt-test",
    MCP_BASE_URL: "http://mcp:8080",
    IMPORTANT_PATH: "/tmp/vault-guardian-unused/important.csv",
  }, {
    connect: async () => ({
      tools: async () => ({}),
      listItems: async () => [],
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

test("the weekly run sends /report through the agent to the allowed chat", async () => {
  const state = await tempFile("important.csv.findings");
  const prompts: string[] = [];
  const events: string[] = [];
  const sent: Array<{ chatId: number; text: string; skipEntityDetection: boolean }> = [];
  let weeklyRun: (() => Promise<void>) | undefined;
  const handle = watchVault({
    bot: {
      api: {
        sendRichMessage: async (chatId, rich) => {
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
    refresh: async () => { events.push("refresh"); },
    findings: async () => [],
    stateFile: state,
    reply: async (text) => {
      events.push(text);
      prompts.push(text);
      return "weekly body";
    },
    schedule: (expression, run) => {
      if (expression === "0 8 * * 1") weeklyRun = run;
      return { stop: () => {} };
    },
  });
  await weeklyRun?.();
  await waitFor(() => sent.length > 0);
  handle.stop();
  assert.deepEqual(prompts, ["/report"]);
  assert.deepEqual(events, ["refresh", "/report"]);
  assert.deepEqual(sent, [{ chatId: 42, text: "weekly body", skipEntityDetection: true }]);
  assert.equal(await readFindingsState(state), null);
  await rm(path.dirname(state), { recursive: true, force: true });
});

test("the daily check refreshes before reading findings", async () => {
  const state = await tempFile("important.csv.findings");
  const events: string[] = [];
  let dailyRun: (() => Promise<void>) | undefined;
  const handle = watchVault({
    bot: {
      api: {
        sendRichMessage: async () => {},
        sendMessage: async () => {},
      },
    },
    chatId: 42,
    daily: "0 8 * * *",
    weekly: "0 8 * * 1",
    refresh: async () => { events.push("refresh"); },
    findings: async () => {
      events.push("findings");
      return [];
    },
    stateFile: state,
    reply: async () => "unused",
    schedule: (expression, run) => {
      if (expression === "0 8 * * *") dailyRun = run;
      return { stop: () => {} };
    },
  });
  await dailyRun?.();
  handle.stop();
  assert.deepEqual(events, ["refresh", "findings"]);
  await rm(path.dirname(state), { recursive: true, force: true });
});

test("a scheduled formatting rejection is resent as plain text", async () => {
  const state = await tempFile("important.csv.findings");
  const sent: string[] = [];
  let weeklyRun: (() => Promise<void>) | undefined;
  const handle = watchVault({
    bot: {
      api: {
        sendRichMessage: async () => {
          throw formattingRejection("Bad Request: can't parse rich message");
        },
        sendMessage: async (_chatId, text) => {
          sent.push(String(text));
        },
      },
    },
    chatId: 42,
    daily: "0 8 * * *",
    weekly: "0 8 * * 1",
    refresh: async () => {},
    findings: async () => [],
    stateFile: state,
    reply: async () => "weekly body",
    schedule: (expression, run) => {
      if (expression === "0 8 * * 1") weeklyRun = run;
      return { stop: () => {} };
    },
  });
  await weeklyRun?.();
  await waitFor(() => sent.length > 0);
  handle.stop();
  assert.deepEqual(sent, ["weekly body"]);
  await rm(path.dirname(state), { recursive: true, force: true });
});

test("a scheduled non-formatting failure is logged and not resent", async () => {
  const state = await tempFile("important.csv.findings");
  const sent: string[] = [];
  const errors: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
  let weeklyRun: (() => Promise<void>) | undefined;
  try {
    const handle = watchVault({
      bot: {
        api: {
          sendRichMessage: async () => {
            throw formattingRejection("Bad Request: RICH_MESSAGE_TEXT_TOO_LONG");
          },
          sendMessage: async (_chatId, text) => {
            sent.push(String(text));
          },
        },
      },
      chatId: 42,
      daily: "0 8 * * *",
      weekly: "0 8 * * 1",
      refresh: async () => {},
      findings: async () => [],
      stateFile: state,
      reply: async () => "weekly body",
      schedule: (expression, run) => {
        if (expression === "0 8 * * 1") weeklyRun = run;
        return { stop: () => {} };
      },
    });
    await weeklyRun?.();
    await waitFor(() => errors.length > 0);
    handle.stop();
    assert.deepEqual(sent, []);
    assert.deepEqual(errors, ["scheduler: GrammyError"]);
  } finally {
    console.error = original;
    await rm(path.dirname(state), { recursive: true, force: true });
  }
});

function formattingRejection(description: string): GrammyError {
  return new GrammyError("Call to 'sendRichMessage' failed!", {
    ok: false,
    error_code: 400,
    description,
  }, "sendRichMessage", {});
}

function finding(overrides: Partial<Finding> & { id: string }): Finding {
  return {
    name: "GitHub",
    note: "",
    masked_username: "d***l@gmail.com",
    folder: null,
    strength: "Weak",
    age_days: 1,
    recommendation: "change",
    ...overrides,
  };
}

function login(overrides: Partial<Login> & Pick<Login, "id" | "name">): Login {
  return {
    masked_username: "d***l@gmail.com",
    folder: null,
    age_days: 1,
    length: 8,
    entropy: 10,
    strength: "Weak",
    hash: "abc",
    ...overrides,
  };
}

async function tempFile(name: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "vault-guardian-"));
  return path.join(dir, name);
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
