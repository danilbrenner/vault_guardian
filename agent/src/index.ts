// Agent process entrypoint.
// Reads the process environment, then long-polls Telegram for one allowed chat.
// Every allowed message is one completed text generation.

import path from "node:path";
import { pathToFileURL } from "node:url";

import type { Bot } from "grammy";

import { completeReply, type ReplyGenerate, type ReplyModel } from "./agent/reply.ts";
import { allowedChatId, importantPath, mcpEndpoint, openaiApiKey, openaiModel, telegramToken } from "./env.ts";
import { importantTools } from "./important/tools.ts";
import { createBot, startPolling } from "./telegram/telegram.ts";
import { connectVault, type VaultSession } from "./vault/client.ts";

export type MainDeps = {
  start?: (bot: Bot) => Promise<void>;
  connect?: (endpoint: string) => Promise<VaultSession>;
  generate?: ReplyGenerate;
  languageModel?: ReplyModel;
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
  const start = deps.start ?? startPolling;
  const connect = deps.connect ?? connectVault;
  const vault = await connect(endpoint);
  try {
    const tools = {
      ...await vault.tools(),
      ...importantTools(file, vault),
    };
    const reply = (text: string) => completeReply(text, {
      apiKey,
      model,
      tools,
      generate: deps.generate,
      languageModel: deps.languageModel,
    });
    await start(createBot(token, { allowedChatId: chatId, reply }));
  } finally {
    await vault.close();
  }
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(path.resolve(entry)).href;
}

if (isDirectRun()) {
  main().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`agent: ${message}`);
    process.exitCode = 1;
  });
}
