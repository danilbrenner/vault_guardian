import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { COMMANDS } from "../telegram/commands.ts";
import { DAILY_PROMPT } from "../schedule/schedule.ts";
import { createPromptClient } from "./prompt.ts";

const TOOLS = [
  "list_items",
  "get_item",
  "get_duplicates",
  "force_sync",
  "cache_status",
  "save_important",
  "list_important",
  "critical_findings",
];

const promptDirectory = path.dirname(fileURLToPath(import.meta.url));
const SYSTEM_PROMPT_NAME = "vault-guardian-system";
const REPORT_PROMPT_NAME = "vault-guardian-report";
const SYSTEM_PROMPT_FALLBACK = readFileSync(path.join(promptDirectory, "system-prompt.md"), "utf8").trim();
const REPORT_PROMPT_FALLBACK = readFileSync(path.join(promptDirectory, "report-prompt.md"), "utf8").trim();

test("the general system prompt describes the tools and never requests a password", () => {
  const prompt = SYSTEM_PROMPT_FALLBACK;
  const file = readFileSync(
    path.join(promptDirectory, "system-prompt.md"),
    "utf8",
  ).trim();
  assert.equal(prompt, file);
  assert.match(prompt, /Never ask for, accept, or repeat a password/);
  assert.match(prompt, /If the needed context is not in the chain, say you do not know what the user refers to and do not guess/);
  assert.match(prompt, /include the vault name and masked username, not the id/);
  assert.match(prompt, /Follow the latest user message/);
  assert.match(prompt, /no password field to request/);
  for (const name of TOOLS) assert.match(prompt, new RegExp(`\\b${name}\\b`));
  assert.match(prompt, /\/report, asks for a report, or sends the daily check sentence/);
  assert.match(prompt, /call get_report_prompt and follow its text/);
  assert.ok(prompt.includes(DAILY_PROMPT));
  assert.equal(prompt.includes("🔐 Vault Guardian — Report"), false);
  assert.equal(prompt.includes("Important: 8"), false);
  assert.match(prompt, /save_important with the complete updated list/);
  for (const obsolete of ["upsert_important", "delete_important", "allow_weak"]) {
    assert.equal(prompt.includes(obsolete), false, `prompt mentions obsolete ${obsolete}`);
  }
  assert.equal(prompt.includes("pwned_count"), false);
});

test("the local report prompt keeps the report format separate", async () => {
  const fallback = readFileSync(path.join(promptDirectory, "report-prompt.md"), "utf8").trim();
  const prompt = await createPromptClient({}).loadReportPrompt();
  assert.deepEqual(prompt, { text: fallback, version: null });
  assert.match(prompt.text, /🔐 Vault Guardian — Report/);
  assert.match(prompt.text, /Important: 8/);
  assert.match(prompt.text, /✅ Important — all good/);
  assert.match(prompt.text, /⚠️ Critical issues in important items \(1\):/);
  assert.match(prompt.text, /• Strength: Weak/);
  assert.match(prompt.text, /• Age: 640 days/);
  assert.match(prompt.text, /• Recommendation: change/);
  assert.match(prompt.text, /Age is context, not a finding by itself/);
  assert.match(prompt.text, /Moderate, Weak, and VeryWeak strengths are findings/);
  assert.match(prompt.text, /Ignore other items/);
  assert.match(prompt.text, /Do not report a pwned count/);
});

test("the system prompt adds no tools and no commands", () => {
  assert.deepEqual(COMMANDS.map((command) => command.command), [
    "report",
    "sync",
    "status",
    "important",
    "forget",
    "start",
    "help",
  ]);
  const prompt = SYSTEM_PROMPT_FALLBACK;
  const mentioned = prompt.match(/\/[a-z]+/g) ?? [];
  assert.deepEqual([...new Set(mentioned)].sort(), [
    "/forget",
    "/important",
    "/report",
  ]);
  const src = readFileSync(path.join(promptDirectory, "..", "important", "tools.ts"), "utf8");
  for (const name of ["save_important", "list_important", "critical_findings"]) {
    assert.match(src, new RegExp(`${name}: tool\\(`));
  }
  assert.equal((src.match(/: tool\(/g) ?? []).length, 3);
});

test("Langfuse prompt loads use the production text prompt and cache it", async () => {
  let requests = 0;
  let currentTime = 0;
  const client = createPromptClient(
    {
      baseUrl: " https://langfuse.example/prompt-service/ ",
      publicKey: " public-test ",
      secretKey: " secret-test ",
    },
    {
      now: () => currentTime,
      fetch: async (input, init) => {
        requests += 1;
        const url = new URL(String(input));
        assert.equal(url.pathname, `/prompt-service/api/public/v2/prompts/${SYSTEM_PROMPT_NAME}`);
        assert.equal(url.searchParams.get("label"), "production");
        assert.equal(
          new Headers(init?.headers).get("authorization"),
          `Basic ${Buffer.from("public-test:secret-test").toString("base64")}`,
        );
        assert.equal(init?.redirect, "error");
        assert.ok(init?.signal instanceof AbortSignal);
        return new Response(JSON.stringify({
          name: SYSTEM_PROMPT_NAME,
          type: "text",
          prompt: `remote system prompt v${requests}`,
          version: requests + 11,
        }), { status: 200 });
      },
    },
  );

  const load = () => client.loadSystemPrompt();
  const concurrent = await Promise.all([load(), load()]);
  assert.deepEqual(concurrent[0], {
    text: "remote system prompt v1",
    version: 12,
    promptName: SYSTEM_PROMPT_NAME,
  });
  assert.deepEqual(concurrent[1], concurrent[0]);
  assert.equal(requests, 1);

  currentTime += 59_999;
  assert.deepEqual(await load(), concurrent[0]);
  assert.equal(requests, 1);

  currentTime += 1;
  assert.deepEqual(await load(), {
    text: "remote system prompt v2",
    version: 13,
    promptName: SYSTEM_PROMPT_NAME,
  });
  assert.equal(requests, 2);
});

test("missing Langfuse credentials return the local fallback without fetching", async () => {
  let requests = 0;
  const client = createPromptClient({}, {
    fetch: async () => {
      requests += 1;
      throw new Error("fetch must not run without credentials");
    },
  });

  const fallback = await client.loadSystemPrompt();
  assert.equal(fallback.text, SYSTEM_PROMPT_FALLBACK);
  assert.equal(fallback.version, null);
  assert.equal(requests, 0);
});

test("invalid Langfuse base URLs fall back without sending credentials", async (t) => {
  const invalidBaseUrls = [
    "ftp://langfuse.example",
    "https://user:password@langfuse.example",
    "https://langfuse.example?tenant=one",
    "https://langfuse.example#section",
  ];
  for (const [index, baseUrl] of invalidBaseUrls.entries()) {
    await t.test(`base URL ${index + 1}`, async () => {
      let requests = 0;
      const client = createPromptClient(
        { baseUrl, publicKey: "public-test", secretKey: "secret-test" },
        {
          fetch: async () => {
            requests += 1;
            throw new Error("invalid base URL must not be requested");
          },
        },
      );
      const result = await client.loadSystemPrompt();
      assert.equal(result.text, SYSTEM_PROMPT_FALLBACK);
      assert.equal(result.version, null);
      assert.equal(requests, 0);
    });
  }
});

test("Langfuse errors and invalid prompt types or versions fall back locally", async (t) => {
  const fallback = SYSTEM_PROMPT_FALLBACK;
  const config = {
    baseUrl: "https://langfuse.example",
    publicKey: "public-test",
    secretKey: "secret-test",
  };
  const invalidResponses: unknown[] = [
    { name: SYSTEM_PROMPT_NAME, type: "chat", prompt: "not text", version: 1 },
    { name: SYSTEM_PROMPT_NAME, type: "text", prompt: "missing version", version: "2" },
    { name: SYSTEM_PROMPT_NAME, type: "text", prompt: "invalid version", version: 0 },
    { name: SYSTEM_PROMPT_NAME, type: "text", prompt: "unsafe version", version: Number.MAX_SAFE_INTEGER + 1 },
    { name: SYSTEM_PROMPT_NAME, type: "text", prompt: "", version: 2 },
    { name: "some-other-prompt", type: "text", prompt: "wrong name", version: 2 },
  ];

  for (const [index, body] of invalidResponses.entries()) {
    await t.test(`invalid response ${index + 1}`, async () => {
      const client = createPromptClient(config, {
        fetch: async () => new Response(JSON.stringify(body), { status: 200 }),
      });
      const result = await client.loadSystemPrompt();
      assert.equal(result.text, fallback);
      assert.equal(result.version, null);
    });
  }

  let failedBodyCanceled = false;
  const failed = createPromptClient(config, {
    fetch: async () => new Response(new ReadableStream({
      cancel() {
        failedBodyCanceled = true;
      },
    }), { status: 503 }),
  });
  const result = await failed.loadReportPrompt();
  assert.equal(result.text, REPORT_PROMPT_FALLBACK);
  assert.equal(result.version, null);
  assert.equal(failedBodyCanceled, true);
});

test("a cached outage fallback retries and recovers after its short TTL", async () => {
  const config = {
    baseUrl: "https://langfuse.example",
    publicKey: "public-test",
    secretKey: "secret-test",
  };
  let currentTime = 100;
  let requests = 0;
  const client = createPromptClient(config, {
    now: () => currentTime,
    fetch: async () => {
      requests += 1;
      if (requests === 1) return new Response("unavailable", { status: 503 });
      return new Response(JSON.stringify({
        name: REPORT_PROMPT_NAME,
        type: "text",
        prompt: "recovered report prompt",
        version: 3,
      }), { status: 200 });
    },
  });

  const load = () => client.loadReportPrompt();
  const fallback = await load();
  assert.equal(fallback.version, null);
  assert.equal(requests, 1);

  currentTime += 4_999;
  assert.deepEqual(await load(), fallback);
  assert.equal(requests, 1);

  currentTime += 1;
  assert.deepEqual(await load(), {
    text: "recovered report prompt",
    version: 3,
    promptName: REPORT_PROMPT_NAME,
  });
  assert.equal(requests, 2);
});

test("report prompt loading uses its stable Langfuse prompt name", async () => {
  let requestedPath = "";
  const client = createPromptClient(
    {
      baseUrl: "https://langfuse.example",
      publicKey: "public-test",
      secretKey: "secret-test",
    },
    {
      fetch: async (input) => {
        requestedPath = new URL(String(input)).pathname;
        return new Response(JSON.stringify({
          name: REPORT_PROMPT_NAME,
          type: "text",
          prompt: "remote report prompt",
          version: 4,
        }), { status: 200 });
      },
    },
  );

  const result = await client.loadReportPrompt();
  assert.equal(requestedPath, `/api/public/v2/prompts/${REPORT_PROMPT_NAME}`);
  assert.deepEqual(result, {
    text: "remote report prompt",
    version: 4,
    promptName: REPORT_PROMPT_NAME,
  });
});
