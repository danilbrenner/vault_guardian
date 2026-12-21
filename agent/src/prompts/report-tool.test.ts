import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { createPromptClient } from "./prompt.ts";
import { reportTools } from "./report-tool.ts";

const REPORT_PROMPT_NAME = "vault-guardian-report";
const toolOptions = { toolCallId: "call-1", messages: [], context: {} };

test("get_report_prompt fetches only when executed and returns the prompt text", async () => {
  let requests = 0;
  const prompts = createPromptClient(
    {
      baseUrl: "https://langfuse.example",
      publicKey: "public-test",
      secretKey: "secret-test",
    },
    {
      fetch: async (input, init) => {
        requests += 1;
        const url = new URL(String(input));
        assert.equal(url.pathname, `/api/public/v2/prompts/${REPORT_PROMPT_NAME}`);
        assert.equal(url.searchParams.get("label"), "production");
        assert.equal(init?.redirect, "error");
        return new Response(JSON.stringify({
          name: REPORT_PROMPT_NAME,
          type: "text",
          prompt: "remote report instructions",
          version: 7,
        }), { status: 200 });
      },
    },
  );
  const tool = reportTools(prompts).get_report_prompt;

  assert.equal(requests, 0);
  const result = await tool.execute?.({}, toolOptions);
  assert.equal(result, "remote report instructions");
  assert.equal(requests, 1);
});

test("get_report_prompt returns the local report prompt when credentials are missing", async () => {
  let requests = 0;
  const prompts = createPromptClient({}, {
    fetch: async () => {
      requests += 1;
      throw new Error("missing credentials must not fetch");
    },
  });
  const result = await reportTools(prompts).get_report_prompt.execute?.({}, toolOptions);
  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), "report-prompt.md");

  assert.equal(result, readFileSync(file, "utf8").trim());
  assert.equal(requests, 0);
});
