import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { tool, type LanguageModel } from "ai";
import { z } from "zod";

import { main } from "../app.ts";
import { openConversation } from "../conversation/store.ts";
import { agentDbPath, openDatabase } from "../storage/db.ts";
import { openReportMemory } from "./memory.ts";

function update(id: number, text: string) {
  return {
    update_id: id,
    message: {
      message_id: id,
      date: 1,
      chat: { id: 42, type: "private" as const, first_name: "Test" },
      from: { id: 42, is_bot: false, first_name: "Test" },
      text,
    },
  };
}

test("exact /report injects memory, uses model-selected MCP tools, and replaces state only after a valid send", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "vault-guardian-report-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = agentDbPath(dir);
  const db = openDatabase(file);
  const oldMemory = { vulnerabilities: ["old", "removed"] };
  try {
    openReportMemory(db, 42).replace(oldMemory);
    const conversation = openConversation(db, 42);
    conversation.begin({ messageId: 10, text: "/report", receivedAt: "2026-12-24T08:00:00Z", replyTo: null });
    conversation.stage(10, "obsolete report draft");
  } finally {
    db.close();
  }

  let toolCalls = 0;
  let sendFails = true;
  let output: unknown;
  const sent: string[] = [];
  const vulnerabilityTool = tool({
    inputSchema: z.strictObject({}),
    execute: async () => {
      toolCalls++;
      return { items: [{ id: "new" }] };
    },
  });
  const toolOptions = { toolCallId: "report-test", messages: [], context: {} };
  await main(dir, {
    TELEGRAM_BOT_TOKEN: "123:abc",
    ALLOWED_CHAT_ID: "42",
    OPENAI_API_KEY: "sk-test",
    OPENAI_MODEL: "gpt-test",
    MCP_BASE_URL: "http://mcp:8080",
  }, {
    connect: async () => ({
      tools: async () => ({ list_important_vulnerabilities: vulnerabilityTool }),
      async sync() { throw new Error("report must not prefetch"); },
      async status() { throw new Error("report must not prefetch"); },
      async close() {},
    }),
    languageModel: () => ({}) as LanguageModel,
    generate: async (request) => {
      const message = request.messages.at(-1)?.content;
      if (message === "/report") {
        assert.ok(request.output);
        assert.match(request.instructions, /Current report memory \(JSON\):\n\{"vulnerabilities":\["old","removed"\]\}/);
        assert.deepEqual(Object.keys(request.tools ?? {}), ["list_important_vulnerabilities"]);
        assert.equal(request.tools?.list_important_vulnerabilities, vulnerabilityTool);
        assert.deepEqual(await vulnerabilityTool.execute({}, toolOptions), { items: [{ id: "new" }] });
        return { text: "", output };
      }

      assert.equal(message, "make a report");
      assert.equal(request.output, undefined);
      assert.doesNotMatch(request.instructions, /"old","removed"/);
      const reportPrompt = await request.tools?.get_report_prompt?.execute?.({}, toolOptions);
      assert.equal(typeof reportPrompt, "string");
      assert.doesNotMatch(String(reportPrompt), /"old","removed"|"new"/);
      return { text: "free-form reply" };
    },
    schedule: () => ({ stop: () => {} }),
    start: async (bot) => {
      const reader = new DatabaseSync(file, { readOnly: true });
      try {
        const memory = openReportMemory(reader, 42);
        const user = { id: 1, is_bot: true, first_name: "Vault Guardian", username: "vault_guardian_bot" };
        bot.api.config.use(async (_prev, method, payload) => {
          if (method === "getMe") return { ok: true, result: user } as Awaited<ReturnType<typeof _prev>>;
          if (method !== "sendRichMessage") return { ok: true, result: true };
          const text = (payload as { rich_message: { markdown: string } }).rich_message.markdown;
          if (text === "valid report") {
            assert.deepEqual(memory.read(), oldMemory);
            if (sendFails) throw new Error("Telegram send failed");
          }
          sent.push(text);
          return { ok: true, result: { message_id: 100 + sent.length } } as Awaited<ReturnType<typeof _prev>>;
        });
        await bot.init();
        output = { report: "invalid report", memory: { vulnerabilities: ["new"], extra: "invalid" } };
        await bot.handleUpdate(update(10, "/report"));
        assert.deepEqual(memory.read(), oldMemory);

        output = { report: "valid report", memory: { vulnerabilities: ["new"] } };
        await bot.handleUpdate(update(11, "/report"));
        assert.deepEqual(memory.read(), oldMemory);
        sendFails = false;
        await bot.handleUpdate(update(11, "/report"));
        assert.deepEqual(memory.read(), { vulnerabilities: ["new"] });

        await bot.handleUpdate(update(12, "make a report"));
        assert.deepEqual(memory.read(), { vulnerabilities: ["new"] });
      } finally {
        reader.close();
      }
    },
  });
  assert.equal(toolCalls, 3);
  const failure = "I couldn't complete that request. Please try again.";
  assert.deepEqual(sent, [failure, failure, "valid report", "free-form reply"]);
});
