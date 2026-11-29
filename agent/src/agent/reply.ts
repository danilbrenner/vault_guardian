// One completed text generation per allowed message.
// The Vercel AI SDK and the OpenAI provider are the only model client.
// Do not call the OpenAI HTTP API, do not stream, and do not add another provider.

import { generateText, stepCountIs, type LanguageModel, type StopCondition, type ToolSet } from "ai";
import { createOpenAI } from "@ai-sdk/openai";

import { systemPrompt } from "./prompt.ts";
import { withAgentSpan } from "../telemetry.ts";

const INSTRUCTIONS = systemPrompt();

export type ReplyModel = (apiKey: string, modelId: string) => LanguageModel;

export const MAX_TOOL_STEPS = 8;

export type ReplyRequest = {
  model: LanguageModel;
  prompt: string;
  instructions: string;
  tools?: ToolSet;
  stopWhen?: StopCondition<ToolSet> | Array<StopCondition<ToolSet>>;
  telemetry: {
    recordInputs: false;
    recordOutputs: false;
  };
};

export type ReplyGenerate = (input: ReplyRequest) => Promise<{ text: string }>;

export function openAILanguageModel(apiKey: string, modelId: string): LanguageModel {
  return createOpenAI({ apiKey })(modelId);
}

export async function completeReply(
  message: string,
  options: {
    apiKey: string;
    model: string;
    generate?: ReplyGenerate;
    languageModel?: ReplyModel;
    tools?: ToolSet;
  },
): Promise<string> {
  return withAgentSpan("agent.reply", async () => {
    const languageModel = options.languageModel ?? openAILanguageModel;
    const request: ReplyRequest = {
      model: languageModel(options.apiKey, options.model),
      prompt: message,
      instructions: INSTRUCTIONS,
      telemetry: {
        recordInputs: false,
        recordOutputs: false,
      },
    };
    if (options.tools) {
      request.tools = options.tools;
      request.stopWhen = stepCountIs(MAX_TOOL_STEPS);
    }
    const result = options.generate
      ? await options.generate(request)
      : await generateText(request);
    const text = result.text.trim();
    if (text === "") {
      throw new Error("model returned an empty reply");
    }
    return text;
  });
}
