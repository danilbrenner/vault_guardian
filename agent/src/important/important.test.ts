import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import type { LanguageModel, ToolSet } from "ai";

import { ConfigError, importantPath } from "../env.ts";
import { main } from "../index.ts";
import { sessionFromCaller } from "../vault/client.ts";
import type { Login } from "../vault/items.ts";
import { loginsFromList } from "../vault/items.ts";
import { criticalFindings } from "./findings.ts";
import { listImportant, saveImportant } from "./store.ts";
import { importantTools } from "./tools.ts";

test("IMPORTANT_PATH is required", () => {
  assert.throws(() => importantPath({}), ConfigError);
  assert.throws(() => importantPath({ IMPORTANT_PATH: "  " }), ConfigError);
  assert.equal(importantPath({ IMPORTANT_PATH: " data/important.csv " }), "data/important.csv");
});

test("csv read and full-list save round-trip without sqlite", async () => {
  const file = await tempFile();
  assert.deepEqual(await listImportant(file), []);

  const first = await saveImportant(file, [
    { id: "gh", note: "work, \"main\"" },
    { id: "mail" },
  ]);
  assert.deepEqual(first, [
    { id: "gh", note: "work, \"main\"" },
    { id: "mail", note: "" },
  ]);
  const listed = await listImportant(file);
  assert.deepEqual(listed, [
    { id: "gh", note: "work, \"main\"" },
    { id: "mail", note: "" },
  ]);

  assert.deepEqual(await saveImportant(file, [{ id: "gh", note: "personal" }]), [
    { id: "gh", note: "personal" },
  ]);
  assert.deepEqual(await listImportant(file), [
    { id: "gh", note: "personal" },
  ]);

  const text = await readFile(file, "utf8");
  assert.match(text, /^id,note\n/);
  assert.match(text, /gh,personal/);
  assert.equal(text.includes("pwned_count"), false);
  assert.equal(text.includes("SQLite"), false);
  assert.deepEqual(await saveImportant(file, []), []);
  assert.deepEqual(await listImportant(file), []);
  await rm(file, { force: true });
});

test("full-list save rejects duplicate ids without changing the store", async () => {
  const file = await tempFile();
  await saveImportant(file, [{ id: "gh" }]);
  await assert.rejects(
    () => saveImportant(file, [{ id: "mail" }, { id: "mail" }]),
    /ids must be unique/,
  );
  assert.deepEqual(await listImportant(file), [{ id: "gh", note: "" }]);
  await rm(file, { force: true });
});

test("unsupported CSV headers are rejected", async () => {
  const file = await tempFile();
  await writeFile(file, "id,extra\ngh,unexpected\n", "utf8");

  await assert.rejects(() => listImportant(file), /important CSV header is invalid/);
  await rm(file, { force: true });
});

test("concurrent full saves leave one intact snapshot", async () => {
  const file = await tempFile();
  await saveImportant(file, [{ id: "initial" }]);
  await Promise.all([
    saveImportant(file, [{ id: "a" }]),
    saveImportant(file, [{ id: "b" }]),
  ]);
  const result = await listImportant(file);
  assert.ok(
    JSON.stringify(result) === JSON.stringify([{ id: "a", note: "" }])
      || JSON.stringify(result) === JSON.stringify([{ id: "b", note: "" }]),
  );
  await rm(file, { force: true });
});

test("strength below Strong is a finding and age is not a finding", () => {
  const important = [
    { id: "weak", note: "personal email" },
    { id: "moderate", note: "" },
    { id: "old", note: "" },
    { id: "gone", note: "" },
  ];
  const logins = [
    login({ id: "weak", name: "GitHub", strength: "Weak", age_days: 640 }),
    login({ id: "moderate", name: "Mail", strength: "Moderate", age_days: 900 }),
    login({ id: "old", name: "Bank", strength: "Strong", age_days: 2000 }),
    login({ id: "other", name: "News", strength: "VeryWeak", age_days: 10 }),
  ];
  const findings = criticalFindings(important, logins);
  assert.deepEqual(findings.map((finding) => finding.id), ["weak", "moderate"]);
  assert.equal(findings[0]?.note, "personal email");
  assert.equal(findings[0]?.strength, "Weak");
  assert.equal(findings[0]?.age_days, 640);
  assert.equal(JSON.stringify(findings).includes("pwned_count"), false);
  assert.equal(findings.some((finding) => finding.id === "other"), false);
  assert.equal(findings.some((finding) => finding.id === "old"), false);
});

test("list_items payload drops password fields", () => {
  const [item] = loginsFromList({
    structuredContent: {
      items: [{
        id: "gh",
        name: "GitHub",
        masked_username: "d***l@gmail.com",
        folder: null,
        age_days: 3,
        length: 8,
        entropy: 10,
        strength: "Weak",
        hash: "abc",
        password: "secret",
        username: "danil",
        pwned_count: 4,
      }],
    },
  });
  assert.equal(item?.id, "gh");
  assert.equal("password" in (item ?? {}), false);
  assert.equal("username" in (item ?? {}), false);
  assert.equal("pwned_count" in (item ?? {}), false);
  assert.deepEqual(loginsFromList({ structuredContent: { items: null } }), []);
});

test("important tools save and read the full list", async () => {
  const file = await tempFile();
  const calls: string[] = [];
  const session = sessionFromCaller({
    tools: async () => ({}),
    callTool: async (args) => {
      calls.push(args.name);
      return {
        structuredContent: {
          items: [
            login({ id: "gh-id", name: "GitHub", strength: "Weak", age_days: 12 }),
            login({ id: "news", name: "News", strength: "VeryWeak" }),
          ],
        },
      };
    },
    close: async () => {},
  });
  const tools = importantTools(file, session);
  assert.deepEqual(Object.keys(tools).sort(), [
    "critical_findings",
    "list_important",
    "save_important",
  ]);

  await assert.rejects(async () => {
    await tools.save_important?.execute?.({
      items: [{ id: "gh-id" }, { id: "GitHub" }],
    }, toolOptions());
  }, /no vault item has id/);
  assert.deepEqual(await listImportant(file), []);
  const marked = await tools.save_important?.execute?.({
    items: [
      { id: "gh-id", note: "shared work account" },
      { id: "news" },
    ],
  }, toolOptions());
  assert.deepEqual(marked, { items: [{ id: "gh-id", note: "shared work account" }, { id: "news", note: "" }] });
  const listed = await tools.list_important?.execute?.({}, toolOptions());
  assert.deepEqual(listed, {
    items: [
      { id: "gh-id", note: "shared work account" },
      { id: "news", note: "" },
    ],
  });

  const findings = await tools.critical_findings?.execute?.({}, toolOptions()) as {
    findings: Array<{ id: string; note: string; age_days: number }>;
  };
  assert.deepEqual(findings.findings.map((finding) => finding.id), ["gh-id", "news"]);
  assert.equal(findings.findings[0]?.note, "shared work account");
  assert.equal(findings.findings[0]?.age_days, 12);

  const replaced = await tools.save_important?.execute?.({
    items: [{ id: "gh-id", note: "updated note" }],
  }, toolOptions());
  assert.deepEqual(replaced, { items: [{ id: "gh-id", note: "updated note" }] });
  assert.deepEqual(await listImportant(file), [{ id: "gh-id", note: "updated note" }]);
  const cleared = await tools.save_important?.execute?.({ items: [] }, toolOptions());
  assert.deepEqual(cleared, { items: [] });
  assert.deepEqual(calls, ["list_items", "list_items", "list_items", "list_items"]);
  await rm(file, { force: true });
});

test("entrypoint exposes important tools beside vault tools", async () => {
  const file = await tempFile();
  const requests: Array<{ tools?: ToolSet }> = [];
  await main({
    TELEGRAM_BOT_TOKEN: "123:abc",
    ALLOWED_CHAT_ID: "42",
    OPENAI_API_KEY: "sk-test",
    OPENAI_MODEL: "gpt-test",
    MCP_BASE_URL: "http://mcp:8080",
    IMPORTANT_PATH: file,
  }, {
    connect: async () => ({
      tools: async () => ({ list_items: { description: "list" } }) as unknown as ToolSet,
      listItems: async () => [login({ id: "gh-id", name: "GitHub" })],
      sync: async () => ({ synced_at: "2026-11-29T08:00:00Z", items_count: 0 }),
      status: async () => ({
        last_sync: null,
        cache_age_minutes: 0,
        items_in_cache: 0,
        bw_status: "unlocked",
      }),
      close: async () => {},
    }),
    languageModel: () => ({}) as LanguageModel,
    generate: async (input) => {
      requests.push(input);
      return { text: "marked" };
    },
    start: async (bot) => {
      bot.botInfo = {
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
      bot.api.config.use(async (_prev, _method, _payload) => ({
        ok: true,
        result: {
          message_id: 2,
          date: 1,
          chat: { id: 42, type: "private" as const, first_name: "Danil" },
          text: "marked",
        },
      }) as Awaited<ReturnType<typeof _prev>>);
      await bot.handleUpdate({
        update_id: 1,
        message: {
          message_id: 10,
          date: 1,
          chat: { id: 42, type: "private", first_name: "Danil" },
          from: { id: 42, is_bot: false, first_name: "Danil" },
          text: "/important GitHub",
        },
      });
    },
  });
  const names = Object.keys(requests[0]?.tools ?? {}).sort();
  assert.equal(names.includes("list_items"), true);
  assert.equal(names.includes("save_important"), true);
  assert.equal(names.includes("add_important"), false);
  assert.equal(names.includes("delete_important"), false);
  assert.equal(names.includes("list_important"), true);
  assert.equal(names.includes("critical_findings"), true);
  const rows = await listImportant(file);
  assert.deepEqual(rows, []);
  await rm(file, { force: true });
});

test("a missing important path does not start polling", async () => {
  let started = false;
  await assert.rejects(
    () => main({
      TELEGRAM_BOT_TOKEN: "123:abc",
      ALLOWED_CHAT_ID: "42",
      OPENAI_API_KEY: "sk-test",
      OPENAI_MODEL: "gpt-test",
      MCP_BASE_URL: "http://mcp:8080",
    }, {
      start: async () => {
        started = true;
      },
      connect: async () => {
        throw new Error("should not connect");
      },
    }),
    (err: unknown) => err instanceof ConfigError && /IMPORTANT_PATH/.test(err.message),
  );
  assert.equal(started, false);
});

function login(overrides: Partial<Login> & Pick<Login, "id" | "name">): Login {
  return {
    masked_username: "d***l@gmail.com",
    folder: null,
    age_days: 1,
    length: 8,
    entropy: 10,
    strength: "Weak",
    hash: "abc",
    ...overrides,
  };
}

function toolOptions() {
  return { toolCallId: "call-1", messages: [], context: {} };
}

async function tempFile(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "vault-guardian-"));
  return path.join(dir, "important.csv");
}
