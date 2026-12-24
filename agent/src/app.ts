// Composition root. One agent: vault, conversation, messages, bot, schedule.
// Collaborators are plain functions. Process signals and telemetry stay in index.ts.

import type { DatabaseSync } from "node:sqlite";
import type { Bot } from "grammy";

import { createMessageProcessor } from "./agent/messages.ts";
import { generateReply, type ReplyGenerate, type ReplyModel } from "./agent/reply.ts";
import { createPromptClient, type PromptLoader } from "./prompts/prompt.ts";
import { reportTools } from "./prompts/report-tool.ts";
import { SerialQueue, type Queue } from "./conversation/queue.ts";
import { openConversation, type ConversationStore } from "./conversation/store.ts";
import { allowedChatId, mcpEndpoint, openaiApiKey, openaiModel, telegramToken } from "./env.ts";
import { openReportMemory } from "./report/memory.ts";
import { scheduleFromEnv, watchVault, type CronScheduler } from "./schedule/schedule.ts";
import { agentDbPath, openDatabase } from "./storage/db.ts";
import { createBot, startPolling } from "./telegram/telegram.ts";
import { connectVault, type VaultSession } from "./vault/client.ts";

export type AppDeps = {
  start?: (bot: Bot, shutdownSignal?: AbortSignal) => Promise<void>;
  shutdownSignal?: AbortSignal;
  connect?: (endpoint: string) => Promise<VaultSession>;
  generate?: ReplyGenerate;
  languageModel?: ReplyModel;
  schedule?: (bot: Bot) => { stop: () => void | Promise<void> };
  cron?: CronScheduler;
};

type AgentConfig = {
  token: string;
  chatId: number;
  apiKey: string;
  model: string;
  endpoint: string;
  dataDir: string;
  daily: string;
  weekly: string;
};

type Agent = {
  start: (shutdownSignal?: AbortSignal) => Promise<void>;
  stop: () => Promise<void>;
};

export async function main(
  dataDir: string,
  env: NodeJS.ProcessEnv = process.env,
  deps: AppDeps = {},
): Promise<void> {
  const config = readConfig(env, dataDir);
  const prompts = createPromptClient({
    baseUrl: env.LANGFUSE_BASE_URL,
    publicKey: env.LANGFUSE_PUBLIC_KEY,
    secretKey: env.LANGFUSE_SECRET_KEY,
  });
  const agent = await createAgent(config, deps, prompts);
  try {
    await agent.start(deps.shutdownSignal);
  } finally {
    await agent.stop();
  }
}

function readConfig(env: NodeJS.ProcessEnv, dataDir: string): AgentConfig {
  const token = telegramToken(env);
  const chatId = allowedChatId(env);
  const apiKey = openaiApiKey(env);
  const model = openaiModel(env);
  const endpoint = mcpEndpoint(env);
  const schedule = scheduleFromEnv(env);
  return {
    token,
    chatId,
    apiKey,
    model,
    endpoint,
    dataDir,
    daily: schedule.daily,
    weekly: schedule.weekly,
  };
}

async function createAgent(
  config: AgentConfig,
  deps: AppDeps,
  prompts: PromptLoader,
): Promise<Agent> {
  const connect = deps.connect ?? connectVault;
  
  const vault = await connect(config.endpoint);
  let db: DatabaseSync | undefined;
  let stopSchedule: () => void | Promise<void> = () => {};
  
  const stop = async () => {
    try {
      await stopSchedule();
    } finally {
      try {
        db?.close();
      } finally {
        await vault.close();
      }
    }
  };

  try {
    db = openDatabase(agentDbPath(config.dataDir));
    const conversation = openConversation(db, config.chatId);
    const reportMemory = openReportMemory(db, config.chatId);
    const queue = new SerialQueue();
    
    const vaultTools = await vault.tools();
    const tools = { ...vaultTools, ...reportTools(prompts) };
    const completion = {
      apiKey: config.apiKey,
      model: config.model,
      prompts,
      generate: deps.generate,
      languageModel: deps.languageModel,
    };
    const messages = createMessageProcessor({
      vault,
      memory: reportMemory,
      tools,
      vaultTools,
      generate: (text, options) => generateReply(text, { ...completion, ...options }),
    });
    const bot = createBot(config.token, {
      allowedChatId: config.chatId,
      reply: (text, prior, draft) => messages.answer(text, { prior, draft }),
      queue,
      conversation,
    });
    const schedule = deps.schedule ?? productionSchedule(
      config,
      messages,
      conversation,
      queue,
      () => vault.sync(),
      deps.cron,
    );
    stopSchedule = schedule(bot).stop;
    const start = deps.start ?? startPolling;
    return {
      start: (shutdownSignal) => start(bot, shutdownSignal),
      stop,
    };
  } catch (err) {
    await stop();
    throw err;
  }
}

function productionSchedule(
  config: AgentConfig,
  messages: { answer: (text: string, context: { structured: true }) => Promise<{ text: string; accepted(): void }> },
  chains: ConversationStore,
  queue: Queue,
  sync: () => Promise<unknown>,
  cron?: CronScheduler,
): (bot: Bot) => { stop: () => Promise<void> } {
  return (bot) => watchVault({
    bot,
    chatId: config.chatId,
    daily: config.daily,
    weekly: config.weekly,
    sync,
    answer: (text) => messages.answer(text, { structured: true }),
    queue,
    schedule: cron,
    rememberSent: (messageId, text) => {
      chains.recordReport(messageId, text);
    },
  });
}
