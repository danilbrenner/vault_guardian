// Composition root. One agent: vault, conversation, reply, bot, schedule.
// Collaborators are plain functions. Process signals and telemetry stay in index.ts.

import type { ToolSet } from "ai";
import type { Bot } from "grammy";

import { reply as replyTo, type ReplyGenerate, type ReplyModel } from "./agent/reply.ts";
import { createQueue, type Enqueue } from "./conversation/queue.ts";
import { chainsDbPath, openConversation, type ConversationStore } from "./conversation/store.ts";
import { conversationHooks, recordReport } from "./conversation/turn.ts";
import { allowedChatId, importantPath, mcpEndpoint, openaiApiKey, openaiModel, telegramToken } from "./env.ts";
import { importantTools } from "./important/tools.ts";
import { findingsStatePath, loadFindings, scheduleFromEnv, watchVault } from "./schedule/schedule.ts";
import { createBot, startPolling, type Reply } from "./telegram/telegram.ts";
import { connectVault, type VaultSession } from "./vault/client.ts";

export type AppDeps = {
  start?: (bot: Bot, shutdownSignal?: AbortSignal) => Promise<void>;
  shutdownSignal?: AbortSignal;
  connect?: (endpoint: string) => Promise<VaultSession>;
  generate?: ReplyGenerate;
  languageModel?: ReplyModel;
  schedule?: (bot: Bot) => { stop: () => void | Promise<void> };
};

type AgentConfig = {
  token: string;
  chatId: number;
  apiKey: string;
  model: string;
  endpoint: string;
  file: string;
  daily: string;
  weekly: string;
};

type Agent = {
  start: (shutdownSignal?: AbortSignal) => Promise<void>;
  stop: () => Promise<void>;
};

export async function main(
  env: NodeJS.ProcessEnv = process.env,
  deps: AppDeps = {},
): Promise<void> {
  const agent = await createAgent(readConfig(env), deps);
  try {
    await agent.start(deps.shutdownSignal);
  } finally {
    await agent.stop();
  }
}

function readConfig(env: NodeJS.ProcessEnv): AgentConfig {
  const token = telegramToken(env);
  const chatId = allowedChatId(env);
  const apiKey = openaiApiKey(env);
  const model = openaiModel(env);
  const endpoint = mcpEndpoint(env);
  const file = importantPath(env);
  const schedule = scheduleFromEnv(env);
  return {
    token,
    chatId,
    apiKey,
    model,
    endpoint,
    file,
    daily: schedule.daily,
    weekly: schedule.weekly,
  };
}

async function createAgent(config: AgentConfig, deps: AppDeps): Promise<Agent> {
  const connect = deps.connect ?? connectVault;
  
  const vault = await connect(config.endpoint);
  let chains: ConversationStore | undefined;
  let stopSchedule: () => void | Promise<void> = () => {};
  
  const stop = async () => {
    try {
      await stopSchedule();
    } finally {
      chains?.close();
      await vault.close();
    }
  };

  try {
    chains = openConversation(chainsDbPath(config.file), config.chatId);
    const enqueue = createQueue();
    
    const tools = {
      ...await vault.tools(),
      ...importantTools(config.file, vault),
    };
    
    const reply = bindReply(config, vault, deps, tools);
    const bot = createBot(config.token, {
      allowedChatId: config.chatId,
      reply,
      enqueue,
      conversation: conversationHooks(chains),
    });
    const schedule = deps.schedule ?? productionSchedule(config, vault, chains, reply, enqueue);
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

function bindReply(config: AgentConfig, vault: VaultSession, deps: AppDeps, tools: ToolSet): Reply {
  return (text, prior) => replyTo(text, {
    vault,
    apiKey: config.apiKey,
    model: config.model,
    tools,
    prior,
    generate: deps.generate,
    languageModel: deps.languageModel,
  });
}

function productionSchedule(
  config: AgentConfig,
  vault: VaultSession,
  chains: ConversationStore,
  reply: Reply,
  enqueue: Enqueue,
): (bot: Bot) => { stop: () => Promise<void> } {
  return (bot) => watchVault({
    bot,
    chatId: config.chatId,
    daily: config.daily,
    weekly: config.weekly,
    refresh: async () => {
      await vault.sync();
    },
    findings: () => loadFindings(config.file, vault),
    stateFile: findingsStatePath(config.file),
    reply,
    enqueue,
    rememberSent: (messageId, text) => {
      recordReport(chains, messageId, text);
    },
  });
}
