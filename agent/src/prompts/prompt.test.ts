import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { COMMANDS } from "../telegram/commands.ts";
import { createPromptClient } from "./prompt.ts";

const TOOLS = [
  "list_items",
  "get_item",
  "get_duplicates",
  "force_sync",
  "cache_status",
  "list_important",
  "list_important_vulnerabilities",
  "add_important",
  "forget_important",
];

const promptDirectory = path.dirname(fileURLToPath(import.meta.url));
const SYSTEM_PROMPT_NAME = "vault-guardian-system";
const REPORT_PROMPT_NAME = "vault-guardian-report";
const MASTER_PASSWORD_INSTRUCTIONS = readFileSync(
  path.join(promptDirectory, "master-password-instructions.md"),
  "utf8",
).trim();
const SYSTEM_PROMPT_FALLBACK = `${readFileSync(path.join(promptDirectory, "system-prompt.md"), "utf8").trim()}\n\n${MASTER_PASSWORD_INSTRUCTIONS}`;
const REPORT_PROMPT_FALLBACK = readFileSync(path.join(promptDirectory, "report-prompt.md"), "utf8").trim();

test("the general system prompt describes the tools and never requests a password", () => {
  const prompt = SYSTEM_PROMPT_FALLBACK;
  const file = readFileSync(
    path.join(promptDirectory, "system-prompt.md"),
    "utf8",
  ).trim();
  assert.equal(prompt, `${file}\n\n${MASTER_PASSWORD_INSTRUCTIONS}`);
  assert.match(prompt, /Never ask for, accept, or repeat a password/);
  assert.match(prompt, /If the needed context is not in the chain, say you do not know what the user refers to and do not guess/);
  assert.match(prompt, /include the vault name and real Bitwarden username, not the id/);
  assert.match(prompt, /Use the username exactly as returned, including an empty username/);
  assert.match(prompt, /Follow the latest user message/);
  assert.match(prompt, /no password field to request/);
  for (const name of TOOLS) assert.match(prompt, new RegExp(`\\b${name}\\b`));
  assert.match(prompt, /Daily check\. Review the current vulnerabilities in important items and write the report\./);
  assert.match(prompt, /explicitly call list_important_vulnerabilities for current data/);
  assert.match(prompt, /Only if report instructions were not already supplied, call get_report_prompt/);
  assert.match(prompt, /structured report requests preload those instructions and do not provide that prompt tool/);
  assert.match(prompt, /always produce and send a report/);
  assert.match(prompt, /never suppress a report because the sets match/);
  assert.match(prompt, /Do not call tools to read or write report memory/);
  assert.equal(prompt.includes("🔐 Vault Guardian — Report"), false);
  assert.equal(prompt.includes("Important: 8"), false);
  assert.match(prompt, /call add_important or forget_important for each id/);
  assert.match(prompt, /These tools each take one id/);
  assert.match(prompt, /Supplying a note replaces the saved note; omitting it clears the note/);
  assert.match(prompt, /list_important_vulnerabilities: list current vulnerable important items/);
  assert.match(prompt, /When the user asks to mark an item as important or remove it from important/);
  assert.equal(prompt.includes("/important"), false);
  assert.equal(prompt.includes("/forget"), false);
  for (const obsolete of ["save_important", "upsert_important", "delete_important", "allow_weak", "masked username"]) {
    assert.equal(prompt.includes(obsolete), false, `prompt mentions obsolete ${obsolete}`);
  }
  assert.equal(prompt.includes("pwned_count"), false);
  assert.match(prompt, /Use `get_master_password_metrics` only when the user explicitly asks/);
  assert.match(prompt, /Never call it for routine replies or reports, including daily checks/);
  assert.match(prompt, /If `check_status` is `error`.*may be stale/s);
  assert.match(prompt, /`age_days` is time since this snapshot was observed, not the password's actual age/);
  assert.match(prompt, /Strength is a heuristic and entropy is character-frequency based/);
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
  assert.match(prompt.text, /real Bitwarden username exactly as returned/);
  assert.match(prompt.text, /An empty username stays empty/);
  assert.match(prompt.text, /do not mask or trim the username/);
  assert.match(prompt.text, /Age is context, not a vulnerability by itself/);
  assert.match(prompt.text, /The MCP decides what qualifies as a vulnerability/);
  assert.match(prompt.text, /Ignore other items/);
  assert.match(prompt.text, /Do not report a pwned count/);
  assert.match(prompt.text, /Explicitly call `list_important_vulnerabilities`/);
  assert.match(prompt.text, /Apply any requested display filters to the results/);
  assert.match(prompt.text, /The `vulnerabilities` array is the unique IDs of the current vulnerability set/);
  assert.match(prompt.text, /opaque MCP item IDs only/);
  assert.match(prompt.text, /never include notes, usernames, names, strengths, recommendations, age values, or other details/);
  assert.match(prompt.text, /there are no tools to read or write it/);
  assert.match(prompt.text, /Always produce the report; an unchanged set is not a reason to stay silent/);
  assert.match(prompt.text, /When the agent supplies a `Current report memory \(JSON\)` context/);
  assert.match(prompt.text, /exactly one JSON object with this shape/);
  assert.match(prompt.text, /"report":"<the complete Markdown report as a JSON string>","memory":\{"vulnerabilities":\["opaque MCP item id"\]\}/);
  assert.match(prompt.text, /use an empty array when there are no current vulnerabilities/);
  assert.match(prompt.text, /When no `Current report memory \(JSON\)` context is supplied, return only the normal Markdown report/);
});

test("the command menu and system prompt omit important-item slash commands", () => {
  assert.deepEqual(COMMANDS.map((command) => command.command), [
    "report",
    "sync",
    "status",
    "start",
    "help",
  ]);
  const prompt = SYSTEM_PROMPT_FALLBACK;
  const mentioned = prompt.match(/\/[a-z]+/g) ?? [];
  assert.deepEqual([...new Set(mentioned)].sort(), [
    "/report",
  ]);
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
    text: `remote system prompt v1\n\n${MASTER_PASSWORD_INSTRUCTIONS}`,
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
    text: `remote system prompt v2\n\n${MASTER_PASSWORD_INSTRUCTIONS}`,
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

test("older Langfuse system prompts receive the current master-password guidance", async () => {
  const client = createPromptClient(
    {
      baseUrl: "https://langfuse.example",
      publicKey: "public-test",
      secretKey: "secret-test",
    },
    {
      fetch: async () => new Response(JSON.stringify({
        name: SYSTEM_PROMPT_NAME,
        type: "text",
        prompt: "older production instructions without master-password guidance",
        version: 1,
      }), { status: 200 }),
    },
  );

  const loaded = await client.loadSystemPrompt();
  assert.match(loaded.text, /^older production instructions without master-password guidance\n\n/);
  assert.match(loaded.text, /Use `get_master_password_metrics` only when the user explicitly asks/);
  assert.match(loaded.text, /Never call it for routine replies or reports, including daily checks/);
  assert.match(loaded.text, /If `check_status` is `error`.*may be stale/s);
  assert.equal(loaded.version, 1);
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
