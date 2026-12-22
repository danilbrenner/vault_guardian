// One reply per allowed message.
// /help, /start, /sync, and /status are answered here. Anything else is one completed generation.
// The Vercel AI SDK and the OpenAI provider are the only model client.
// Do not call the OpenAI HTTP API, do not stream, and do not add another provider.

import { generateText, Output, stepCountIs, type LanguageModel, type StopCondition, type ToolSet } from "ai";
import { createOpenAI } from "@ai-sdk/openai";

import {
  defaultPromptLoader,
  type PromptLoader,
} from "../prompts/prompt.ts";
import { reportResponseSchema, type ReportState } from "../report/schema.ts";
import { withAgentSpan, withPromptObservation } from "../telemetry.ts";
import type { CacheStatus, SyncResult } from "../vault/cache.ts";

export type ReplyModel = (apiKey: string, modelId: string) => LanguageModel;

export const MAX_TOOL_STEPS = 8;
const reportOutput = Output.object({ schema: reportResponseSchema, name: "vault_report" });

export type ChatMessage = {
  role: "user" | "assistant";
  content: string;
};

export type ReplyRequest = {
  model: LanguageModel;
  messages: ChatMessage[];
  instructions: string;
  tools?: ToolSet;
  stopWhen?: StopCondition<ToolSet> | Array<StopCondition<ToolSet>>;
  output?: typeof reportOutput;
  telemetry: {
    recordInputs: true;
    recordOutputs: true;
  };
};

export type ReplyGenerate = (input: ReplyRequest) => Promise<{ text: string; output?: unknown }>;

export const HELP_TEXT = [
  "Vault Guardian watches the accounts you marked as important and tells you which passwords need attention. It never sees or asks for a password.",
  "",
  "/report — report on important items",
  "/sync — refresh the vault cache",
  "/status — show cache status",
  "/important — mark items as important",
  "/forget — remove items from important",
  "/start — show this message",
  "/help — show this message",
  "",
  "You can also ask in plain text.",
].join("\n");

type ReplyVault = {
  sync: () => Promise<SyncResult>;
  status: () => Promise<CacheStatus>;
};

export function isDirectCommand(text: string): boolean {
  return text === "/help" || text === "/start" || text === "/sync" || text === "/status";
}

export async function reply(
  text: string,
  options: {
    vault: ReplyVault;
    apiKey: string;
    model: string;
    generate?: ReplyGenerate;
    languageModel?: ReplyModel;
    tools?: ToolSet;
    prompts?: PromptLoader;
    prior?: ChatMessage[];
  },
): Promise<string> {
  switch (text) {
    case "/help":
    case "/start":
      return HELP_TEXT;
    case "/sync": {
      const synced = await options.vault.sync();
      return [
        "Cache refreshed.",
        `Items: ${synced.items_count}`,
        `Synced at: ${synced.synced_at}`,
      ].join("\n");
    }
    case "/status": {
      const status = await options.vault.status();
      return [
        "Cache status",
        `Last sync: ${status.last_sync ?? "never"}`,
        `Age: ${status.cache_age_minutes} minutes`,
        `Items: ${status.items_in_cache}`,
        `Bitwarden: ${status.bw_status}`,
      ].join("\n");
    }
    default:
      return completeReply(text, options);
  }
}

export function openAILanguageModel(apiKey: string, modelId: string): LanguageModel {
  return createOpenAI({ apiKey })(modelId);
}

type CompletionOptions = {
  apiKey: string;
  model: string;
  generate?: ReplyGenerate;
  languageModel?: ReplyModel;
  tools?: ToolSet;
  prompts?: PromptLoader;
  prior?: ChatMessage[];
};

export async function completeReply(message: string, options: CompletionOptions): Promise<string> {
  return (await complete(message, options)).text.trim();
}

export async function completeReport(
  message: string,
  options: CompletionOptions,
  memory: ReportState,
): Promise<unknown> {
  try {
    return (await complete(message, options, memory)).output;
  } catch {
    // Provider errors may contain the rejected output, including vault fields.
    throw new Error("report generation failed");
  }
}

function complete(message: string, options: CompletionOptions, memory?: ReportState) {
  return withAgentSpan("agent.reply", async () => {
    const prompts = options.prompts ?? defaultPromptLoader;
    const prompt = await prompts.loadSystemPrompt();
    const reportPrompt = memory ? await prompts.loadReportPrompt() : undefined;
    const languageModel = options.languageModel ?? openAILanguageModel;
    const request: ReplyRequest = {
      model: languageModel(options.apiKey, options.model),
      messages: [...(options.prior ?? []), { role: "user", content: message }],
      instructions: prompt.text,
      telemetry: {
        recordInputs: true,
        recordOutputs: true,
      },
    };
    if (reportPrompt && memory) {
      request.instructions += `\n\n${reportPrompt.text}\n\nCurrent report memory (JSON):\n${JSON.stringify(memory)}`;
      request.output = reportOutput;
    }
    if (options.tools) {
      request.tools = options.tools;
      request.stopWhen = stepCountIs(MAX_TOOL_STEPS);
    }
    const generate = () => options.generate
      ? options.generate(request)
      : generateText(request);
    const result = await withPromptObservation(
      prompt.version === null ? undefined : { name: prompt.promptName, version: prompt.version },
      generate,
    );
    if (!request.output && result.text.trim() === "") throw new Error("model returned an empty reply");
    return { text: result.text, output: request.output ? result.output : undefined };
  });
}
