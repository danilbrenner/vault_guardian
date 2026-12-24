// In-process cron. Scheduled reports force a vault sync, then share report memory with /report.

import cron, { type ScheduledTask } from "node-cron";

import { ConfigError, dailyCron, weeklyCron } from "../env.ts";
import type { Queue } from "../conversation/queue.ts";
import type { MessageAnswer } from "../agent/messages.ts";
import { sendFormatted, type FormattedApi } from "../telegram/telegram.ts";

export const DAILY_PROMPT =
  "Daily check. Review the current vulnerabilities in important items and write the report.";

export type CronScheduler = (
  expression: string,
  run: () => Promise<void>,
) => Pick<ScheduledTask, "stop">;

export function scheduleFromEnv(env: NodeJS.ProcessEnv): { daily: string; weekly: string } {
  const daily = dailyCron(env);
  const weekly = weeklyCron(env);
  if (!cron.validate(daily)) throw new ConfigError("daily cron is invalid");
  if (!cron.validate(weekly)) throw new ConfigError("weekly cron is invalid");
  return { daily, weekly };
}

export function watchVault(options: {
  bot: { api: FormattedApi };
  chatId: number;
  daily: string;
  weekly: string;
  sync: () => Promise<unknown>;
  answer: (text: string) => Promise<Pick<MessageAnswer, "text" | "accepted">>;
  schedule?: CronScheduler;
  queue?: Queue;
  rememberSent?: (messageId: number, text: string) => void;
}): { stop: () => Promise<void> } {
  const gate = <T>(run: () => Promise<T>): Promise<T> =>
    options.queue ? options.queue.enqueue(run) : run();
  const runReport = (prompt: string) => gate(async () => {
    // A warm MCP cache does not refresh on read. Scheduled checks must sync first.
    await options.sync();
    const answer = await options.answer(prompt);
    const sentId = await sendFormatted(options.bot.api, options.chatId, answer.text);
    try {
      answer.accepted();
    } finally {
      if (options.rememberSent) {
        if (sentId === undefined) throw new Error("telegram send did not return a message id");
        options.rememberSent(sentId, answer.text);
      }
    }
  });
  return startScheduler({
    schedule: options.schedule,
    daily: options.daily,
    weekly: options.weekly,
    runDaily: () => runReport(DAILY_PROMPT),
    runWeekly: () => runReport("/report"),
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
