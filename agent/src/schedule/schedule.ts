// In-process cron. Daily sends only when the critical finding set changes.
// Weekly always sends /report through the agent. No second dispatcher.

import { readFile, writeFile } from "node:fs/promises";

import cron, { type ScheduledTask } from "node-cron";

import { ConfigError, dailyCron, weeklyCron } from "../env.ts";
import { criticalFindings, findingFingerprint, type Finding } from "../important/findings.ts";
import { listImportant } from "../important/store.ts";
import type { Queue } from "../conversation/queue.ts";
import { sendFormatted, type FormattedApi } from "../telegram/telegram.ts";
import type { Login } from "../vault/items.ts";

export const DAILY_PROMPT =
  "Daily check. The critical finding set changed. Write the report for the current critical problems. Do not request a password.";

export type CronScheduler = (
  expression: string,
  run: () => Promise<void>,
) => Pick<ScheduledTask, "stop">;

export type VaultList = {
  listItems: () => Promise<Login[]>;
};

export function scheduleFromEnv(env: NodeJS.ProcessEnv): { daily: string; weekly: string } {
  const daily = dailyCron(env);
  const weekly = weeklyCron(env);
  if (!cron.validate(daily)) throw new ConfigError("daily cron is invalid");
  if (!cron.validate(weekly)) throw new ConfigError("weekly cron is invalid");
  return { daily, weekly };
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
  bot: { api: FormattedApi };
  chatId: number;
  daily: string;
  weekly: string;
  refresh: () => Promise<void>;
  findings: () => Promise<Finding[]>;
  stateFile: string;
  reply: (text: string) => Promise<string>;
  schedule?: CronScheduler;
  queue?: Queue;
  rememberSent?: (messageId: number, text: string) => void;
}): { stop: () => Promise<void> } {
  const gate = <T>(run: () => Promise<T>): Promise<T> =>
    options.queue ? options.queue.enqueue(run) : run();
  const send = async (text: string): Promise<void> => {
    const sentId = await sendFormatted(options.bot.api, options.chatId, text);
    if (!options.rememberSent) return;
    if (sentId === undefined) throw new Error("telegram send did not return a message id");
    options.rememberSent(sentId, text);
  };
  return startScheduler({
    schedule: options.schedule,
    daily: options.daily,
    weekly: options.weekly,
    runDaily: () => gate(async () => {
      await options.refresh();
      await runDaily({
        findings: options.findings,
        readState: () => readFindingsState(options.stateFile),
        writeState: (value) => writeFindingsState(options.stateFile, value),
        reply: options.reply,
        send,
      });
    }),
    runWeekly: () => gate(async () => {
      await options.refresh();
      await runWeekly({ reply: options.reply, send });
    }),
  });
}

export function startScheduler(options: {
  schedule?: CronScheduler;
  daily: string;
  weekly: string;
  runDaily: () => Promise<void>;
  runWeekly: () => Promise<void>;
  onError?: (err: unknown) => void;
}): { stop: () => Promise<void> } {
  const schedule = options.schedule ?? scheduleCron;
  const onError = options.onError ?? logSchedulerError;
  let pending = Promise.resolve();
  const enqueue = (run: () => Promise<void>): Promise<void> => {
    pending = pending.then(run).catch(onError);
    return pending;
  };
  const tasks = [
    schedule(options.daily, () => enqueue(options.runDaily)),
    schedule(options.weekly, () => enqueue(options.runWeekly)),
  ];
  return {
    stop: async () => {
      await Promise.all(tasks.map((task) => Promise.resolve(task.stop()).then(() => undefined, () => undefined)));
      await pending;
    },
  };
}

function scheduleCron(expression: string, run: () => Promise<void>): ScheduledTask {
  return cron.schedule(expression, run, { noOverlap: true });
}

function logSchedulerError(err: unknown): void {
  const name = err instanceof Error ? err.name : "Error";
  console.error(`scheduler: ${name}`);
}

function isNotFound(err: unknown): boolean {
  return typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT";
}
