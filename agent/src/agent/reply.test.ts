import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { trace } from "@opentelemetry/api";
import { NodeSDK } from "@opentelemetry/sdk-node";
import { InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import type { LanguageModel, ToolSet } from "ai";
import { registerTelemetry } from "ai";
import type { BotFullInfo, Update } from "grammy/types";

import type { DropLog } from "../telegram/allowlist.ts";
import { createBot } from "../telegram/telegram.ts";
import {
  createPromptClient,
  type PromptLoader,
} from "../prompts/prompt.ts";
import { reportTools } from "../prompts/report-tool.ts";
import { completeReply, reply as replyTo, type ReplyRequest } from "./reply.ts";
import { createAgentOpenTelemetry } from "../telemetry.ts";

const SYSTEM_PROMPT_FALLBACK = readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "prompts", "system-prompt.md"),
  "utf8",
).trim();
const REPORT_PROMPT_NAME = "vault-guardian-report";

const botInfo: BotFullInfo = {
  id: 1,
  is_bot: true,
  first_name: "Vault Guardian",
  username: "vault_guardian_bot",
  can_join_groups: false,
  can_read_all_group_messages: false,
  supports_guest_queries: false,
  supports_inline_queries: false,
  needs_inline_query_location: false,
  can_connect_to_business: false,
  has_main_web_app: false,
  has_topics_enabled: false,
  allows_users_to_create_topics: false,
  has_topic_sidebar: false,
  can_manage_bots: false,
  supports_join_request_queries: false,
};

test("an allowed message is one completed generation and the reply is sent to that chat", async () => {
  const requests: ReplyRequest[] = [];
  const models: Array<{ apiKey: string; model: string }> = [];
  const reply = (text: string) => completeReply(text, {
    apiKey: "sk-test",
    model: "gpt-test",
    languageModel: (apiKey, model) => {
      models.push({ apiKey, model });
      return { provider: "openai", modelId: model } as LanguageModel;
    },
    generate: async (input) => {
      requests.push(input);
      return { text: "  GitHub is weak.  " };
    },
  });

  const { calls } = await deliver(textUpdate("what should I change?", 42), 42, reply);

  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0]?.messages, [
    { role: "user", content: "what should I change?" },
  ]);
  assert.equal(requests[0]?.instructions, SYSTEM_PROMPT_FALLBACK);
  assert.deepEqual(requests[0]?.telemetry, {
    recordInputs: true,
    recordOutputs: true,
  });
  assert.deepEqual(models, [{ apiKey: "sk-test", model: "gpt-test" }]);
  assert.equal(JSON.stringify(requests).includes("sk-test"), false);
  assert.deepEqual(calls, answered(42, "GitHub is weak."));
});

test("a dropped chat does not generate a reply", async () => {
  let generated = 0;
  const reply = async () => {
    generated += 1;
    return "should-not-send";
  };
  const { calls } = await deliver(textUpdate("secret-text", 99), 42, reply, () => {});
  assert.equal(generated, 0);
  assert.deepEqual(calls, []);
});

test("vault tools are passed into the completed generation", async () => {
  const tools = {
    list_items: { description: "List cached vault items" },
    force_sync: { description: "Refresh the vault cache" },
  } as unknown as ToolSet;
  const requests: ReplyRequest[] = [];
  const text = await completeReply("/sync", {
    apiKey: "sk-test",
    model: "gpt-test",
    tools,
    languageModel: () => ({}) as LanguageModel,
    generate: async (input) => {
      requests.push(input);
      return { text: "synced" };
    },
  });
  assert.equal(text, "synced");
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0]?.messages, [
    { role: "user", content: "/sync" },
  ]);
  assert.equal(requests[0]?.tools, tools);
  assert.ok(requests[0]?.stopWhen);
});

test("prior turns are messages and the latest user message is the only request", async () => {
  const requests: ReplyRequest[] = [];
  await completeReply("make second one important", {
    apiKey: "sk-test",
    model: "gpt-test",
    prior: [
      { role: "user", content: "List gmail logins" },
      { role: "assistant", content: "Gmail (a***@gmail.com), Work (b***@gmail.com)" },
    ],
    languageModel: () => ({}) as LanguageModel,
    generate: async (input) => {
      requests.push(input);
      return { text: "added" };
    },
  });
  assert.deepEqual(requests[0]?.messages, [
    { role: "user", content: "List gmail logins" },
    { role: "assistant", content: "Gmail (a***@gmail.com), Work (b***@gmail.com)" },
    { role: "user", content: "make second one important" },
  ]);
  assert.equal(requests[0]?.instructions, SYSTEM_PROMPT_FALLBACK);
  assert.equal("prompt" in (requests[0] ?? {}), false);
});

test("direct commands do not load either Langfuse prompt", async () => {
  let promptLoads = 0;
  const vault = {
    sync: async () => ({ synced_at: "now", items_count: 0 }),
    status: async () => ({
      last_sync: null,
      cache_age_minutes: 0,
      items_in_cache: 0,
      bw_status: "locked" as const,
    }),
  };
  const prompts: PromptLoader = {
    loadSystemPrompt: async () => {
      promptLoads += 1;
      return { text: SYSTEM_PROMPT_FALLBACK, version: null };
    },
    loadReportPrompt: async () => {
      promptLoads += 1;
      return { text: "fallback report prompt", version: null };
    },
  };
  const help = await replyTo("/help", {
    vault,
    apiKey: "sk-test",
    model: "gpt-test",
    prompts,
  });
  await replyTo("/start", { vault, apiKey: "sk-test", model: "gpt-test", prompts });
  await replyTo("/sync", { vault, apiKey: "sk-test", model: "gpt-test", prompts });
  await replyTo("/status", { vault, apiKey: "sk-test", model: "gpt-test", prompts });
  assert.match(help, /\/report/);
  assert.equal(promptLoads, 0);
});

test("only remote general prompt metadata links to agent.generate; report tool output flows to next chat", async () => {
  const previousIntegrations = globalThis.AI_SDK_TELEMETRY_INTEGRATIONS?.slice();
  const exporter = new InMemorySpanExporter();
  const sdk = new NodeSDK({
    autoDetectResources: false,
    resourceDetectors: [],
    metricReaders: [],
    serviceName: "vault-guardian-agent-test",
    spanProcessors: [new SimpleSpanProcessor({ exporter })],
  });
  sdk.start();
  registerTelemetry(createAgentOpenTelemetry());

  const systemText = "remote system instructions v4";
  const reportText = "remote report format v9";
  let remoteFetches = 0;
  const prompts = createPromptClient(
    {
      baseUrl: "https://langfuse.example",
      publicKey: "public-test",
      secretKey: "secret-test",
    },
    {
      fetch: async (input) => {
        remoteFetches += 1;
        const url = new URL(String(input));
        if (url.pathname.endsWith(`/${REPORT_PROMPT_NAME}`)) {
          return new Response(JSON.stringify({
            name: REPORT_PROMPT_NAME,
            type: "text",
            prompt: reportText,
            version: 9,
          }), { status: 200 });
        }
        return new Response(JSON.stringify({
          name: "vault-guardian-system",
          type: "text",
          prompt: systemText,
          version: 4,
        }), { status: 200 });
      },
    },
  );

  const modelPrompts: unknown[] = [];
  let modelCalls = 0;
  const model = {
    specificationVersion: "v4",
    provider: "test",
    modelId: "gpt-test",
    supportedUrls: {},
    doGenerate: async (options: { prompt: unknown }) => {
      modelCalls += 1;
      modelPrompts.push(options.prompt);
      if (modelCalls === 1) {
        return {
          content: [{
            type: "tool-call",
            toolCallId: "report-call",
            toolName: "get_report_prompt",
            input: "{}",
          }],
          finishReason: { unified: "tool-calls", raw: "tool_calls" },
          usage: {
            inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 2, text: 2, reasoning: 0 },
          },
          warnings: [],
        };
      }
      return {
        content: [{ type: "text", text: "report completed" }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 3, text: 3, reasoning: 0 },
        },
        warnings: [],
      };
    },
    doStream: async () => {
      throw new Error("streaming is not used");
    },
  } as unknown as LanguageModel;

  let spans: ReturnType<typeof exporter.getFinishedSpans> = [];
  let fallbackFetches = 0;
  const fallbackPrompts = createPromptClient({}, {
    fetch: async () => {
      fallbackFetches += 1;
      throw new Error("fallback prompt client must not fetch");
    },
  });
  try {
    const text = await completeReply("/report", {
      apiKey: "sk-test",
      model: "gpt-test",
      languageModel: () => model,
      tools: reportTools(prompts),
      prompts,
    });
    assert.equal(text, "report completed");
    assert.equal(modelCalls, 2);
    assert.equal(JSON.stringify(modelPrompts[0]).includes(systemText), true);
    assert.equal(JSON.stringify(modelPrompts[1]).includes(reportText), true);

    const fallbackText = await completeReply("fallback request", {
      apiKey: "sk-test",
      model: "gpt-test",
      languageModel: () => model,
      tools: reportTools(fallbackPrompts),
      prompts: fallbackPrompts,
    });
    assert.equal(fallbackText, "report completed");
    assert.equal(modelCalls, 3);
    const fallbackMessages = modelPrompts[2] as Array<{ role: string; content: string }>;
    assert.equal(fallbackMessages[0]?.role, "system");
    assert.equal(fallbackMessages[0]?.content, SYSTEM_PROMPT_FALLBACK);
    assert.equal(remoteFetches, 2);
    assert.equal(fallbackFetches, 0);
    spans = exporter.getFinishedSpans();
  } finally {
    await sdk.shutdown();
    trace.disable();
    globalThis.AI_SDK_TELEMETRY_INTEGRATIONS = previousIntegrations;
  }

  const generatedSpans = spans.filter((span) => span.name === "agent.generate");
  assert.equal(generatedSpans.length, 2);
  const linkedSpan = generatedSpans[0];
  assert.ok(linkedSpan);
  assert.equal(linkedSpan.attributes["langfuse.observation.type"], "generation");
  assert.equal(linkedSpan.attributes["langfuse.observation.prompt.name"], "vault-guardian-system");
  assert.equal(linkedSpan.attributes["langfuse.observation.prompt.version"], 4);
  assert.equal("langfuse.observation.prompt.name" in (generatedSpans[1]?.attributes ?? {}), false);
  assert.equal("langfuse.observation.prompt.version" in (generatedSpans[1]?.attributes ?? {}), false);
  assert.equal("langfuse.observation.type" in (generatedSpans[1]?.attributes ?? {}), false);

  const replySpan = spans.find((span) => span.name === "agent.reply");
  assert.ok(replySpan);
  assert.equal("langfuse.observation.prompt.name" in replySpan.attributes, false);
  const toolSpan = spans.find((span) => span.name === "execute_tool get_report_prompt");
  assert.ok(toolSpan);
  assert.equal(JSON.stringify(toolSpan.attributes["gen_ai.tool.call.result"]).includes(reportText), true);
  const chatSpans = spans.filter((span) => span.name.startsWith("chat "));
  assert.equal(chatSpans.length, 3);
  assert.equal(
    String(chatSpans[1]?.attributes["gen_ai.input.messages"]).includes(reportText),
    true,
    "the second chat span records the report text in its input messages",
  );
  for (const span of spans.filter((span) => span !== linkedSpan)) {
    assert.equal("langfuse.observation.prompt.name" in span.attributes, false, span.name);
  }
});

test("an empty completion is not sent", async () => {
  await assert.rejects(
    () => completeReply("hello", {
      apiKey: "sk-test",
      model: "gpt-test",
      languageModel: () => ({}) as LanguageModel,
      generate: async () => ({ text: "   " }),
    }),
    /empty reply/,
  );
});

test("the prompt does not request a password and there is no password field", () => {
  const prompt = SYSTEM_PROMPT_FALLBACK;
  assert.match(prompt, /Never ask for, accept, or repeat a password/);
  assert.equal(/\bpassword\s*:/.test(prompt), false);
  const src = source("reply.ts");
  assert.equal(src.includes("HARDCODED_PROMPT"), false);
  assert.equal(/\bpassword\s*:/.test(src), false);
  assert.equal(src.includes("streamText"), false);
  assert.equal(src.includes("api.openai.com"), false);
  assert.equal(/\bfetch\s*\(/.test(src), false);
});

test("model calls go through the AI SDK and the OpenAI provider", () => {
  const src = source("reply.ts");
  assert.match(src, /from "ai"/);
  assert.match(src, /generateText/);
  assert.match(src, /@ai-sdk\/openai/);
  assert.match(src, /createOpenAI/);
  assert.equal(src.includes("@ai-sdk/anthropic"), false);
  assert.equal(src.includes("streamText"), false);

  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
  for (const file of walk(root)) {
    if (file.endsWith(".test.ts")) continue;
    const text = readFileSync(file, "utf8");
    assert.equal(text.includes("api.openai.com"), false, file);
    assert.equal(text.includes("streamText"), false, file);
  }
});

type Call = { method: string; chatId?: number; text?: string };

function recordedText(payload: object): string | undefined {
  if (
    "rich_message" in payload
    && payload.rich_message !== null
    && typeof payload.rich_message === "object"
    && "markdown" in payload.rich_message
    && payload.rich_message.markdown != null
  ) {
    return String(payload.rich_message.markdown);
  }
  if ("text" in payload && payload.text != null) return String(payload.text);
  if (!("reaction" in payload) || !Array.isArray(payload.reaction)) return undefined;
  const first: unknown = payload.reaction[0];
  if (first !== null && typeof first === "object" && "emoji" in first && typeof first.emoji === "string") {
    return first.emoji;
  }
  return undefined;
}

function answered(chatId: number, text: string): Call[] {
  return [
    { method: "setMessageReaction", chatId, text: "👀" },
    { method: "sendRichMessage", chatId, text },
    { method: "setMessageReaction", chatId, text: "👍" },
  ];
}

async function deliver(
  update: Update,
  allowed: number,
  reply: (text: string) => Promise<string>,
  log?: DropLog,
): Promise<{ calls: Call[] }> {
  const bot = createBot("123:test", { allowedChatId: allowed, reply, log });
  bot.botInfo = botInfo;
  const calls: Call[] = [];
  bot.api.config.use(async (_prev, method, payload) => {
    const chatId = "chat_id" in payload ? Number(payload.chat_id) : undefined;
    const text = recordedText(payload);
    calls.push({ method, chatId, text });
    return {
      ok: true,
      result: {
        message_id: 2,
        date: 1,
        chat: { id: chatId ?? 0, type: "private" as const, first_name: "Danil" },
        text: text ?? "",
      },
    } as Awaited<ReturnType<typeof _prev>>;
  });
  await bot.handleUpdate(update);
  return { calls };
}

function textUpdate(text: string, chatId: number): Update {
  return {
    update_id: 1,
    message: {
      message_id: 10,
      date: 1_700_000_000,
      chat: { id: chatId, type: "private", first_name: "Danil" },
      from: { id: chatId, is_bot: false, first_name: "Danil" },
      text,
    },
  };
}

function source(name: string): string {
  return readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), name), "utf8");
}

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.name.endsWith(".ts")) out.push(full);
  }
  return out;
}
