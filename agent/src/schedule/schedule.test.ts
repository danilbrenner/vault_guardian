import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { ConfigError } from "../env.ts";
import { findingFingerprint, type Finding } from "../important/findings.ts";
import { upsertImportant } from "../important/store.ts";
import { main } from "../index.ts";
import type { Login } from "../vault/items.ts";
import {
  DAILY_PROMPT,
  findingsStatePath,
  loadFindings,
  nextOccurrence,
  parseCron,
  readFindingsState,
  runDaily,
  runWeekly,
  scheduleFromEnv,
  startScheduler,
  watchVault,
  writeFindingsState,
} from "./schedule.ts";

test("cron defaults are 08:00 daily and Monday 08:00, and invalid cron fails closed", () => {
  assert.deepEqual(scheduleFromEnv({}), {
    daily: { minute: 0, hour: 8 },
    weekly: { minute: 0, hour: 8, weekday: 1 },
  });
  assert.deepEqual(parseCron("15 9 * * *", "daily"), { minute: 15, hour: 9 });
  assert.deepEqual(parseCron("0 8 * * 7", "weekly"), { minute: 0, hour: 8, weekday: 0 });
  assert.throws(() => parseCron("0 8 * * 1", "daily"), ConfigError);
  assert.throws(() => parseCron("0 8 * * *", "weekly"), ConfigError);
  assert.throws(() => parseCron("60 8 * * *", "daily"), ConfigError);
  assert.throws(() => parseCron("0 24 * * *", "daily"), ConfigError);
});

test("next run is the following occurrence, not the current instant", () => {
  const fridayMorning = new Date(2026, 10, 27, 7, 0, 0, 0);
  const daily = nextOccurrence(fridayMorning, { minute: 0, hour: 8 });
  assert.equal(daily.getTime(), new Date(2026, 10, 27, 8, 0, 0, 0).getTime());
  const afterDaily = nextOccurrence(new Date(2026, 10, 27, 8, 0, 0, 0), { minute: 0, hour: 8 });
  assert.equal(afterDaily.getTime(), new Date(2026, 10, 28, 8, 0, 0, 0).getTime());
  const weekly = nextOccurrence(fridayMorning, { minute: 0, hour: 8, weekday: 1 });
  assert.equal(weekly.getTime(), new Date(2026, 10, 30, 8, 0, 0, 0).getTime());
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

test("loadFindings ignores non-critical items and allow_weak", async () => {
  const file = await tempFile("important.csv");
  await upsertImportant(file, { id: "weak", allowWeak: false });
  await upsertImportant(file, { id: "allowed", allowWeak: true });
  const findings = await loadFindings(file, {
    listItems: async () => [
      login({ id: "weak", name: "GitHub", strength: "Weak" }),
      login({ id: "allowed", name: "Mail", strength: "VeryWeak" }),
      login({ id: "other", name: "News", strength: "VeryWeak" }),
    ],
  });
  assert.deepEqual(findings.map((item) => item.id), ["weak"]);
  assert.equal(JSON.stringify(findings).includes("pwned_count"), false);
  await rm(path.dirname(file), { recursive: true, force: true });
});

test("the scheduler runs the earliest job, including both when they coincide, then reschedules", async () => {
  let current = new Date(2026, 10, 27, 7, 0, 0, 0);
  const queued: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
  const runs: string[] = [];
  const handle = startScheduler({
    now: () => current,
    setTimer: (fn, ms) => {
      const entry = { fn, ms, cancelled: false };
      queued.push(entry);
      return { cancel: () => { entry.cancelled = true; } };
    },
    daily: { minute: 0, hour: 8 },
    weekly: { minute: 0, hour: 8, weekday: 1 },
    runDaily: async () => { runs.push("daily"); },
    runWeekly: async () => { runs.push("weekly"); },
  });
  assert.equal(queued.length, 1);
  assert.equal(queued[0]?.ms, 60 * 60 * 1000);
  current = new Date(2026, 10, 27, 8, 0, 0, 0);
  queued[0]?.fn();
  await flush();
  assert.deepEqual(runs, ["daily"]);
  assert.equal(queued.length, 2);

  handle.stop();
  const pending = queued[queued.length - 1];
  assert.equal(pending?.cancelled, true);
  pending?.fn();
  await flush();
  assert.deepEqual(runs, ["daily"]);
});

test("Monday 08:00 runs the daily check and the weekly report", async () => {
  const current = new Date(2026, 10, 30, 8, 0, 0, 0);
  const runs: string[] = [];
  let fired: (() => void) | undefined;
  startScheduler({
    now: () => new Date(current.getTime() - 1000),
    setTimer: (fn) => {
      fired = fn;
      return { cancel: () => {} };
    },
    daily: { minute: 0, hour: 8 },
    weekly: { minute: 0, hour: 8, weekday: 1 },
    runDaily: async () => { runs.push("daily"); },
    runWeekly: async () => { runs.push("weekly"); },
  });
  fired?.();
  await flush();
  assert.deepEqual(runs, ["daily", "weekly"]);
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
      IMPORTANT_PATH: "/tmp/vault-guardian-unused.csv",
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

test("entrypoint schedules before polling and stops after", async () => {
  const order: string[] = [];
  await main({
    TELEGRAM_BOT_TOKEN: "123:abc",
    ALLOWED_CHAT_ID: "42",
    OPENAI_API_KEY: "sk-test",
    OPENAI_MODEL: "gpt-test",
    MCP_BASE_URL: "http://mcp:8080",
    IMPORTANT_PATH: "/tmp/vault-guardian-unused.csv",
  }, {
    connect: async () => ({
      tools: async () => ({}),
      listItems: async () => [],
      close: async () => { order.push("close"); },
    }),
    schedule: () => {
      order.push("schedule");
      return { stop: () => order.push("stop") };
    },
    start: async () => { order.push("start"); },
  });
  assert.deepEqual(order, ["schedule", "start", "stop", "close"]);
});

test("the weekly run sends /report through the agent to the allowed chat", async () => {
  const state = await tempFile("important.csv.findings");
  const prompts: string[] = [];
  const sent: Array<{ chatId: number; text: string }> = [];
  let fired: (() => void) | undefined;
  const handle = watchVault({
    bot: {
      api: {
        sendMessage: async (chatId, text) => {
          sent.push({ chatId, text: String(text) });
        },
      },
    },
    chatId: 42,
    daily: { minute: 0, hour: 8 },
    weekly: { minute: 0, hour: 8, weekday: 1 },
    findings: async () => [],
    stateFile: state,
    reply: async (text) => {
      prompts.push(text);
      return "weekly body";
    },
    now: () => new Date(2026, 10, 30, 7, 59, 59, 0),
    setTimer: (fn) => {
      fired = fn;
      return { cancel: () => {} };
    },
  });
  fired?.();
  await waitFor(() => sent.length > 0);
  handle.stop();
  assert.deepEqual(prompts, ["/report"]);
  assert.deepEqual(sent, [{ chatId: 42, text: "weekly body" }]);
  assert.equal(await readFindingsState(state), "");
  await rm(path.dirname(state), { recursive: true, force: true });
});

function finding(overrides: Partial<Finding> & { id: string }): Finding {
  return {
    name: "GitHub",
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

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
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
