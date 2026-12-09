// Agent process entrypoint.
// Reads the process environment, then long-polls Telegram for one allowed chat.
// /help, /start, /sync, and /status are answered without a model call.
// Other allowed messages are one completed text generation.
// Daily and weekly checks run in this process. Weekly sends /report through the agent.

import path from "node:path";
import { pathToFileURL } from "node:url";

import type { Bot } from "grammy";

import { answerDirect } from "./agent/direct.ts";
import { completeReply, type ReplyGenerate, type ReplyModel } from "./agent/reply.ts";
import { allowedChatId, importantPath, mcpEndpoint, openaiApiKey, openaiModel, telegramToken } from "./env.ts";
import { importantTools } from "./important/tools.ts";
import { findingsStatePath, loadFindings, scheduleFromEnv, watchVault } from "./schedule/schedule.ts";
import { registerShutdownSignals } from "./signals.ts";
import { createBot, startPolling } from "./telegram/telegram.ts";
import { shutdownAgentTelemetry, startAgentTelemetry } from "./telemetry.ts";
import { connectVault, type VaultSession } from "./vault/client.ts";

export type MainDeps = {
  start?: (bot: Bot, shutdownSignal?: AbortSignal) => Promise<void>;
  shutdownSignal?: AbortSignal;
  connect?: (endpoint: string) => Promise<VaultSession>;
  generate?: ReplyGenerate;
  languageModel?: ReplyModel;
  schedule?: (bot: Bot) => { stop: () => void };
};

export async function main(
  env: NodeJS.ProcessEnv = process.env,
  deps: MainDeps = {},
): Promise<void> {
  const token = telegramToken(env);
  const chatId = allowedChatId(env);
  const apiKey = openaiApiKey(env);
  const model = openaiModel(env);
  const endpoint = mcpEndpoint(env);
  const file = importantPath(env);
  const schedule = scheduleFromEnv(env);
  const start = deps.start ?? startPolling;
  const connect = deps.connect ?? connectVault;
  const vault = await connect(endpoint);
  let stopSchedule = () => {};
  try {
    const tools = {
      ...await vault.tools(),
      ...importantTools(file, vault),
    };
    const reply = async (text: string) => {
      const direct = await answerDirect(text, {
        sync: () => vault.sync(),
        status: () => vault.status(),
      });
      if (direct !== undefined) return direct;
      return completeReply(text, {
        apiKey,
        model,
        tools,
        generate: deps.generate,
        languageModel: deps.languageModel,
      });
    };
    const bot = createBot(token, { allowedChatId: chatId, reply });
    const scheduled = deps.schedule ?? ((started: Bot) => watchVault({
      bot: started,
      chatId,
      daily: schedule.daily,
      weekly: schedule.weekly,
      refresh: async () => {
        await vault.sync();
      },
      findings: () => loadFindings(file, vault),
      stateFile: findingsStatePath(file),
      reply,
    }));
    stopSchedule = scheduled(bot).stop;
    await start(bot, deps.shutdownSignal);
  } finally {
    stopSchedule();
    await vault.close();
  }
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(path.resolve(entry)).href;
}

if (isDirectRun()) {
  const shutdown = registerShutdownSignals();
  try {
    const telemetry = startAgentTelemetry();
    main(process.env, { shutdownSignal: shutdown.signal })
      .catch((err: unknown) => {
        const kind = err instanceof Error ? "Error" : "UnknownError";
        console.error(`agent: startup failed (${kind})`);
        process.exitCode = 1;
      })
      .finally(async () => {
        await shutdownAgentTelemetry(telemetry);
        shutdown.remove();
      });
  } catch {
    console.error("agent: telemetry setup failed");
    shutdown.remove();
    process.exitCode = 1;
  }
}
