import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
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
import { deleteImportant, listImportant, upsertImportant } from "./store.ts";
import { importantTools, resolve } from "./tools.ts";

test("IMPORTANT_PATH is required", () => {
  assert.throws(() => importantPath({}), ConfigError);
  assert.throws(() => importantPath({ IMPORTANT_PATH: "  " }), ConfigError);
  assert.equal(importantPath({ IMPORTANT_PATH: " data/important.csv " }), "data/important.csv");
});

test("csv upsert, list, and delete round-trip without sqlite", async () => {
  const file = await tempFile();
  assert.deepEqual(await listImportant(file), []);

  const first = await upsertImportant(file, { id: "gh", note: "work, \"main\"", allowWeak: false });
  const second = await upsertImportant(file, { id: "mail", allowWeak: true });
  assert.deepEqual(first, { id: "gh", note: "work, \"main\"", allowWeak: false });
  assert.equal(second.allowWeak, true);

  await upsertImportant(file, { id: "gh", allowWeak: true });
  const listed = await listImportant(file);
  assert.deepEqual(listed, [
    { id: "gh", note: "work, \"main\"", allowWeak: true },
    { id: "mail", note: "", allowWeak: true },
  ]);

  assert.equal(await deleteImportant(file, "mail"), true);
  assert.equal(await deleteImportant(file, "missing"), false);
  assert.deepEqual(await listImportant(file), [
    { id: "gh", note: "work, \"main\"", allowWeak: true },
  ]);

  const text = await readFile(file, "utf8");
  assert.match(text, /^id,note,allow_weak\n/);
  assert.equal(text.includes("pwned_count"), false);
  assert.equal(text.includes("SQLite"), false);
  await rm(file, { force: true });
});

test("concurrent upserts both persist", async () => {
  const file = await tempFile();
  await Promise.all([
    upsertImportant(file, { id: "a", note: "one" }),
    upsertImportant(file, { id: "b", note: "two" }),
  ]);
  const ids = (await listImportant(file)).map((item) => item.id).sort();
  assert.deepEqual(ids, ["a", "b"]);
  await rm(file, { force: true });
});

test("allow_weak suppresses strength-only findings and age is not a finding", () => {
  const critical = [
    { id: "weak", note: "", allowWeak: false },
    { id: "allowed", note: "", allowWeak: true },
    { id: "old", note: "", allowWeak: false },
    { id: "gone", note: "", allowWeak: false },
  ];
  const logins = [
    login({ id: "weak", name: "GitHub", strength: "Weak", age_days: 640 }),
    login({ id: "allowed", name: "Mail", strength: "VeryWeak", age_days: 900 }),
    login({ id: "old", name: "Bank", strength: "Strong", age_days: 2000 }),
    login({ id: "other", name: "News", strength: "VeryWeak", age_days: 10 }),
  ];
  const findings = criticalFindings(critical, logins);
  assert.deepEqual(findings, [{
    id: "weak",
    name: "GitHub",
    masked_username: "d***l@gmail.com",
    folder: null,
    strength: "Weak",
    age_days: 640,
    recommendation: "change",
  }]);
  assert.equal(JSON.stringify(findings).includes("pwned_count"), false);
  assert.equal(findings.some((finding) => finding.id === "other"), false);
  assert.equal(findings.some((finding) => finding.id === "old"), false);
  assert.equal(findings.some((finding) => finding.id === "allowed"), false);
});

test("a name or id is resolved through the vault client", async () => {
  const calls: string[] = [];
  const github = login({ id: "gh-id", name: "GitHub" });
  const session = sessionFromCaller({
    tools: async () => ({}),
    callTool: async (args) => {
      calls.push(args.name);
      return { structuredContent: { items: [github, login({ id: "other", name: "Other" })] } };
    },
    close: async () => {},
  });
  assert.equal((await resolve(" github ", session)).id, "gh-id");
  assert.equal((await resolve("gh-id", session)).id, "gh-id");
  assert.deepEqual(calls, ["list_items", "list_items"]);
  await assert.rejects(() => resolve("missing", session), /no item matches/);
  await assert.rejects(
    () => resolve("Twin", {
      listItems: async () => [login({ id: "1", name: "Twin" }), login({ id: "2", name: "twin" })],
    }),
    /multiple items/,
  );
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

test("important tools upsert, delete, and list through the vault client", async () => {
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
    "delete_important",
    "list_important",
    "upsert_important",
  ]);

  const marked = await tools.upsert_important?.execute?.({ query: "GitHub", note: "work" }, toolOptions());
  assert.deepEqual(marked, { id: "gh-id", name: "GitHub", note: "work", allow_weak: false });
  const listed = await tools.list_important?.execute?.({}, toolOptions());
  assert.deepEqual(listed, { items: [{ id: "gh-id", note: "work", allow_weak: false }] });

  const findings = await tools.critical_findings?.execute?.({}, toolOptions()) as {
    findings: Array<{ id: string; age_days: number }>;
  };
  assert.deepEqual(findings.findings.map((finding) => finding.id), ["gh-id"]);
  assert.equal(findings.findings[0]?.age_days, 12);
  assert.equal(JSON.stringify(findings).includes("news"), false);

  const forgotten = await tools.delete_important?.execute?.({ query: "gh-id" }, toolOptions());
  assert.deepEqual(forgotten, { id: "gh-id", name: "GitHub", removed: true });
  assert.equal(calls.every((name) => name === "list_items"), true);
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
  assert.equal(names.includes("upsert_important"), true);
  assert.equal(names.includes("delete_important"), true);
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
