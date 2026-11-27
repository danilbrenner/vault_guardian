// In-process cron. Daily sends only when the critical finding set changes.
// Weekly always sends /report through the agent. No second dispatcher.

import { readFile, writeFile } from "node:fs/promises";

import { ConfigError, dailyCron, weeklyCron } from "../env.ts";
import { criticalFindings, findingFingerprint, type Finding } from "../important/findings.ts";
import { listImportant } from "../important/store.ts";
import type { Login } from "../vault/items.ts";

export const DAILY_PROMPT =
  "Daily check. The critical finding set changed. Write the report for the current critical problems. Do not request a password.";

export type CronTime = {
  minute: number;
  hour: number;
  weekday?: number;
};

export type Timer = { cancel: () => void };

export type VaultList = {
  listItems: () => Promise<Login[]>;
};

const DAILY = /^(\d{1,2}) (\d{1,2}) \* \* \*$/;
const WEEKLY = /^(\d{1,2}) (\d{1,2}) \* \* ([0-7])$/;

export function parseCron(expr: string, kind: "daily" | "weekly"): CronTime {
  const match = (kind === "daily" ? DAILY : WEEKLY).exec(expr.trim());
  if (!match) throw new ConfigError(`${kind} cron is invalid`);
  const minute = Number(match[1]);
  const hour = Number(match[2]);
  if (minute > 59 || hour > 23) throw new ConfigError(`${kind} cron is invalid`);
  if (kind === "daily") return { minute, hour };
  const weekday = Number(match[3]) === 7 ? 0 : Number(match[3]);
  return { minute, hour, weekday };
}

export function scheduleFromEnv(env: NodeJS.ProcessEnv): { daily: CronTime; weekly: CronTime } {
  return {
    daily: parseCron(dailyCron(env), "daily"),
    weekly: parseCron(weeklyCron(env), "weekly"),
  };
}

export function nextOccurrence(now: Date, spec: CronTime): Date {
  const candidate = new Date(now.getTime());
  candidate.setSeconds(0, 0);
  candidate.setHours(spec.hour, spec.minute, 0, 0);
  if (spec.weekday === undefined) {
    if (candidate.getTime() <= now.getTime()) candidate.setDate(candidate.getDate() + 1);
    return candidate;
  }
  const delta = (spec.weekday - candidate.getDay() + 7) % 7;
  candidate.setDate(candidate.getDate() + delta);
  if (candidate.getTime() <= now.getTime()) candidate.setDate(candidate.getDate() + 7);
  return candidate;
}

export function findingsStatePath(csvPath: string): string {
  return `${csvPath}.findings`;
}

export async function readFindingsState(file: string): Promise<string | null> {
  try {
    const text = await readFile(file, "utf8");
    return text.endsWith("\n") ? text.slice(0, -1) : text;
  } catch (err) {
    if (isNotFound(err)) return null;
    throw err;
  }
}

export async function writeFindingsState(file: string, value: string): Promise<void> {
  await writeFile(file, value === "" ? "" : `${value}\n`, "utf8");
}

export async function loadFindings(file: string, vault: VaultList): Promise<Finding[]> {
  const [critical, logins] = await Promise.all([listImportant(file), vault.listItems()]);
  return criticalFindings(critical, logins);
}

export async function runDaily(deps: {
  findings: () => Promise<Finding[]>;
  readState: () => Promise<string | null>;
  writeState: (value: string) => Promise<void>;
  reply: (text: string) => Promise<string>;
  send: (text: string) => Promise<void>;
}): Promise<"sent" | "silent"> {
  const current = findingFingerprint(await deps.findings());
  const previous = await deps.readState();
  if (previous === current) return "silent";
  if (previous === null && current === "") {
    await deps.writeState(current);
    return "silent";
  }
  const text = await deps.reply(DAILY_PROMPT);
  await deps.send(text);
  await deps.writeState(current);
  return "sent";
}

export async function runWeekly(deps: {
  reply: (text: string) => Promise<string>;
  send: (text: string) => Promise<void>;
}): Promise<void> {
  const text = await deps.reply("/report");
  await deps.send(text);
}

export function watchVault(options: {
  bot: { api: { sendMessage: (chatId: number, text: string) => Promise<unknown> } };
  chatId: number;
  daily: CronTime;
  weekly: CronTime;
  findings: () => Promise<Finding[]>;
  stateFile: string;
  reply: (text: string) => Promise<string>;
  now?: () => Date;
  setTimer?: (fn: () => void, ms: number) => Timer;
}): { stop: () => void } {
  const send = (text: string) => options.bot.api.sendMessage(options.chatId, text).then(() => undefined);
  return startScheduler({
    now: options.now,
    setTimer: options.setTimer,
    daily: options.daily,
    weekly: options.weekly,
    runDaily: async () => {
      await runDaily({
        findings: options.findings,
        readState: () => readFindingsState(options.stateFile),
        writeState: (value) => writeFindingsState(options.stateFile, value),
        reply: options.reply,
        send,
      });
    },
    runWeekly: async () => {
      await runWeekly({ reply: options.reply, send });
    },
  });
}

export function startScheduler(options: {
  now?: () => Date;
  setTimer?: (fn: () => void, ms: number) => Timer;
  daily: CronTime;
  weekly: CronTime;
  runDaily: () => Promise<void>;
  runWeekly: () => Promise<void>;
  onError?: (err: unknown) => void;
}): { stop: () => void } {
  const now = options.now ?? (() => new Date());
  const setTimer = options.setTimer ?? defaultTimer;
  const onError = options.onError ?? logSchedulerError;
  let stopped = false;
  let timer: Timer | undefined;

  const arm = () => {
    if (stopped) return;
    const current = now();
    const dailyAt = nextOccurrence(current, options.daily);
    const weeklyAt = nextOccurrence(current, options.weekly);
    const nextAt = dailyAt.getTime() <= weeklyAt.getTime() ? dailyAt : weeklyAt;
    const runs: Array<() => Promise<void>> = [];
    if (dailyAt.getTime() === nextAt.getTime()) runs.push(options.runDaily);
    if (weeklyAt.getTime() === nextAt.getTime()) runs.push(options.runWeekly);
    const delay = Math.max(0, nextAt.getTime() - current.getTime());
    timer = setTimer(() => {
      if (stopped) return;
      void runAll(runs).catch(onError).finally(() => {
        if (!stopped) arm();
      });
    }, delay);
  };

  arm();
  return {
    stop: () => {
      stopped = true;
      timer?.cancel();
    },
  };
}

async function runAll(runs: Array<() => Promise<void>>): Promise<void> {
  for (const run of runs) await run();
}

function defaultTimer(fn: () => void, ms: number): Timer {
  const timer = setTimeout(fn, ms);
  return { cancel: () => clearTimeout(timer) };
}

function logSchedulerError(err: unknown): void {
  const name = err instanceof Error ? err.name : "Error";
  console.error(`scheduler: ${name}`);
}

function isNotFound(err: unknown): boolean {
  return typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT";
}
