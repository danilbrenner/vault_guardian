// Agent process entrypoint.
// Reads the process environment, then long-polls Telegram for one allowed chat.
// Each allowed message goes to reply(). Weekly sends /report through that same function.
// Daily and weekly checks run in this process.

import path from "node:path";
import { pathToFileURL } from "node:url";

import type { Bot } from "grammy";

import { reply as replyTo, type ChatMessage, type ReplyGenerate, type ReplyModel } from "./agent/reply.ts";
import { createQueue } from "./conversation/queue.ts";
import { chainsDbPath, openConversation, type ConversationStore } from "./conversation/store.ts";
import { conversationHooks, recordReport } from "./conversation/turn.ts";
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
  let chains: ConversationStore | undefined;
  try {
    chains = openConversation(chainsDbPath(file));
    const enqueue = createQueue();
    const tools = {
      ...await vault.tools(),
      ...importantTools(file, vault),
    };
    const reply = (text: string, prior?: ChatMessage[]) => replyTo(text, {
      vault,
      apiKey,
      model,
      tools,
      prior,
      generate: deps.generate,
      languageModel: deps.languageModel,
    });
    const bot = createBot(token, {
      allowedChatId: chatId,
      reply,
      enqueue,
      conversation: conversationHooks(chains),
    });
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
      enqueue,
      rememberSent: (messageId, text) => {
        if (!chains) return;
        recordReport(chains, messageId, text);
      },
    }));
    stopSchedule = scheduled(bot).stop;
    await start(bot, deps.shutdownSignal);
  } finally {
    stopSchedule();
    chains?.close();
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
