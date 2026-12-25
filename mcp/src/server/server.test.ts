import assert from "node:assert/strict";
import { once } from "node:events";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { trace } from "@opentelemetry/api";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { bitwardenCli } from "../bw/cli.ts";
import type { BwRunner } from "../bw/runner.ts";
import { VaultCache } from "../cache/cache.ts";
import { ImportantStore } from "../important/important-store.ts";
import { createMcpHttpServer } from "./server.ts";
import type { MasterPasswordReader } from "./tools.ts";

const now = "2026-01-01T00:00:00Z";
const encoder = new TextEncoder();

async function fixture(t: TestContext, readMasterPassword?: MasterPasswordReader) {
  const calls: string[] = [];
  const logs: unknown[] = [];
  const toolLogs: unknown[] = [];
  let failRead = false;
  let failStatus = false;
  let badStatusShape = false;
  const login = { username: " login@example.test ", password: "test-vault-password", totp: "test-totp" };
  const items = ["one", "two"].map((id) => ({
    id, name: `Vault item ${id}`, type: 1, creationDate: now, login,
    notes: "test-vault-note", passwordHistory: [{ password: "test-password-history" }],
  }));
  const passwords = new Map<string, string>();
  let selectedIds = new Set(items.map(({ id }) => id));
  const commands = new Map([
    ["status", JSON.stringify({ status: "locked", userEmail: "test-private-email", userId: "test-private-user" })],
    ["unlock --passwordenv BW_PASSWORD --raw", "test-session-token"],
    ["sync", ""],
    ["list folders", "[]"],
    ["list items", JSON.stringify(items)],
    ["lock", ""],
  ]);
  const runner: BwRunner = {
    async run(_signal, args) {
      const command = args.join(" ");
      calls.push(command);
      assert.ok(commands.has(command), command);
      if (badStatusShape && command === "status") {
        return {
          stdout: encoder.encode(JSON.stringify({ status: 42, userEmail: "test-private-email" })),
          stderr: new Uint8Array(),
          exitCode: 0,
        };
      }
      if (failStatus && command === "status") {
        return {
          stdout: encoder.encode("test-vault-password"),
          stderr: encoder.encode("test-session-token test-private-email"),
          exitCode: 42,
        };
      }
      if (failRead && command === "list items") {
        return { stdout: encoder.encode("test-vault-password"), stderr: encoder.encode("test-session-token"), exitCode: 1 };
      }
      return { stdout: encoder.encode(commands.get(command)), stderr: new Uint8Array(), exitCode: 0 };
    },
  };
  const cache = new VaultCache(bitwardenCli(runner, "/var/lib/bw"), {
    loadMasterPassword: () => encoder.encode("test-master-password"),
    loadClientId: () => encoder.encode("test-client-id"),
    loadClientSecret: () => encoder.encode("test-client-secret"),
  }, () => new Date(now));
  const important = new ImportantStore(":memory:");
  const server = createMcpHttpServer(
    cache,
    important,
    {
      logSessionFailure: (fields) => logs.push(fields),
      logToolFailure: (fields) => toolLogs.push(fields),
      readMasterPassword,
    },
  );
  t.after(async () => {
    try {
      await server.close();
    } finally {
      important.close();
    }
  });
  server.http.listen(0, "127.0.0.1");
  await once(server.http, "listening");
  const address = server.http.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const headers = {
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
    traceparent: "00-1234567890abcdef1234567890abcdef-1234567890abcdef-01",
  };
  let nextId = 1;
  async function rpc(method: string, params: object, session?: string) {
    const response = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: session ? { ...headers, "mcp-session-id": session } : headers,
      body: JSON.stringify({ jsonrpc: "2.0", method, params, id: method.startsWith("notifications/") ? undefined : nextId++ }),
    });
    const text = await response.text();
    const message = text.split("\n").find((line) => line.startsWith("data: "));
    return { response, body: text ? JSON.parse(message ? message.slice(6) : text) : undefined };
  }
  async function initialize() {
    const { response, body } = await rpc("initialize", {
      protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" },
    });
    assert.equal(body.result.serverInfo.name, "bw-mcp");
    const session = response.headers.get("mcp-session-id");
    assert.ok(session);
    return session;
  }
  async function connectTools() {
    const session = await initialize();
    assert.equal((await rpc("notifications/initialized", {}, session)).response.status, 202);
    return async (name: string, args?: object) => {
      const { body } = await rpc("tools/call", { name, arguments: args }, session);
      assert.equal(body.error, undefined);
      return body.result;
    };
  }
  return {
    base, calls, logs, toolLogs, headers, initialize, rpc, important, connectTools,
    setReadFailure: (fail: boolean) => { failRead = fail; },
    setStatusFailure: (fail: boolean) => { failStatus = fail; },
    setBadStatusShape: (bad: boolean) => { badStatusShape = bad; },
    setItems: (ids: string[]) => {
      selectedIds = new Set(ids);
      updateReadItems();
    },
    setPasswords: (values: Record<string, string>) => {
      for (const [id, password] of Object.entries(values)) passwords.set(id, password);
      updateReadItems();
    },
  };

  function updateReadItems() {
    commands.set("list items", JSON.stringify(items
      .filter(({ id }) => selectedIds.has(id))
      .map((item) => ({
        ...item,
        login: { ...login, password: passwords.get(item.id) ?? login.password },
      }))));
  }
}

test("Streamable HTTP tools preserve schemas and expose only public vault fields", async (t) => {
  const { rpc, initialize, calls, setReadFailure } = await fixture(t);
  const session = await initialize();
  assert.equal((await rpc("notifications/initialized", {}, session)).response.status, 202);

  const { body: { result: { tools } } } = await rpc("tools/list", {}, session);
  assert.deepEqual(tools.map(({ name }: { name: string }) => name).sort(),
    ["add_important", "cache_status", "force_sync", "forget_important", "get_duplicates", "get_item", "get_master_password_metrics", "list_important", "list_important_vulnerabilities", "list_items", "ping"]);
  assert.equal(tools.some(({ name }: { name: string }) => name === "critical_findings"), false);
  const schemas = Object.fromEntries(tools.map(({ name, outputSchema }: { name: string; outputSchema: unknown }) => [name, outputSchema]));
  assert.equal(schemas.get_duplicates.type, "array");
  assert.deepEqual(schemas.get_duplicates.items.properties.logins.items.required, ["id", "name", "username", "folder"]);
  assert.deepEqual(schemas.get_item.properties.folder.anyOf, [{ type: "null" }, { type: "string" }]);
  assert.deepEqual(schemas.cache_status.properties.last_sync.anyOf, [{ type: "null" }, { type: "string" }]);
  assert.deepEqual(Object.keys(schemas.get_master_password_metrics.properties), [
    "age_days", "length", "entropy", "strength", "previously_used", "observed_at", "last_checked_at", "check_status",
  ]);
  assert.deepEqual(schemas.get_master_password_metrics.required, [
    "age_days", "length", "entropy", "strength", "previously_used", "observed_at", "last_checked_at", "check_status",
  ]);
  assert.deepEqual(tools.find(({ name }: { name: string }) => name === "get_master_password_metrics").inputSchema, {
    additionalProperties: false, properties: {}, type: "object",
  });
  assert.deepEqual(tools.find(({ name }: { name: string }) => name === "list_important_vulnerabilities").inputSchema, {
    additionalProperties: false, properties: {}, type: "object",
  });
  assert.deepEqual(Object.keys(schemas.list_important_vulnerabilities.properties), ["items"]);
  const inputSchemas = Object.fromEntries(tools.map(({ name, inputSchema }: { name: string; inputSchema: unknown }) => [name, inputSchema]));
  assert.deepEqual(inputSchemas.list_items.properties.filter.enum, ["all", "weak", "duplicate", "important", "not_important"]);
  assert.deepEqual(inputSchemas.list_important.properties.filter.enum, ["all", "weak", "duplicate"]);

  async function call(name: string, args?: object) {
    const { body } = await rpc("tools/call", { name, arguments: args }, session);
    assert.equal(body.error, undefined);
    assert.doesNotMatch(JSON.stringify(body), /masked_username|test-(?:vault-password|vault-note|password-history|totp|private-|master-password|session-token)/);
    const result = body.result;
    if (!result.isError) assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
    return result;
  }
  assert.deepEqual((await call("ping")).structuredContent, { status: "ok" });
  assert.equal((await call("get_item", { id: "one" })).isError, true);
  assert.deepEqual((await call("cache_status")).structuredContent, {
    last_sync: null, cache_age_minutes: 0, items_in_cache: 0, bw_status: "locked",
  });
  assert.equal((await call("list_items", { filter: "old" })).isError, true);
  assert.deepEqual(calls, ["status"]);

  const listed = (await call("list_items", { filter: "duplicate", min_age_days: 0 })).structuredContent.items;
  assert.equal(listed.length, 2);
  assert.equal(listed[0].username, " login@example.test ");
  assert.equal(listed[0].folder, null);
  assert.deepEqual((await call("get_item", { id: "one" })).structuredContent, listed[0]);
  assert.deepEqual((await call("get_duplicates")).structuredContent, [{
    hash: listed[0].hash,
    count: 2,
    logins: listed.map(({ id, name, username, folder }: typeof listed[number]) => ({ id, name, username, folder })),
  }]);
  assert.equal(calls.filter((command) => command === "sync").length, 1);
  assert.deepEqual((await call("force_sync")).structuredContent, { synced_at: now, items_count: 2 });
  setReadFailure(true);
  assert.equal((await call("force_sync")).isError, true);
  assert.equal(calls.filter((command) => command === "sync").length, 4);
  assert.equal(calls.at(-1), "lock");
  assert.deepEqual((await call("list_items")).structuredContent.items, listed);
});

test("master password metrics are read-only, age at request time, and expose only the public projection", async (t) => {
  const readAt = Date.now();
  const observedAt = new Date(readAt - (12 * 86_400_000 + 10_000)).toISOString().replace(/\.\d{3}Z$/, "Z");
  const lastCheckedAt = new Date(readAt - 1_000).toISOString().replace(/\.\d{3}Z$/, "Z");
  let reads = 0;
  let checkStatus: "ok" | "error" = "ok";
  const fakeRead = () => {
    reads += 1;
    return {
      snapshot: {
        observed_at: observedAt,
        length: 24,
        entropy: 98.2,
        strength: "VeryStrong" as const,
        previously_used: true,
        hmac: "private-master-password-hmac",
        password: "private-master-password",
      },
      last_checked_at: lastCheckedAt,
      check_status: checkStatus,
      key: "private-hmac-key",
    };
  };
  const { connectTools, calls } = await fixture(t, fakeRead);
  const call = await connectTools();
  const metrics = await call("get_master_password_metrics");

  assert.equal(reads, 1);
  assert.deepEqual(metrics.structuredContent, {
    age_days: 12,
    length: 24,
    entropy: 98.2,
    strength: "VeryStrong",
    previously_used: true,
    observed_at: observedAt,
    last_checked_at: lastCheckedAt,
    check_status: "ok",
  });
  assert.deepEqual(Object.keys(metrics.structuredContent), [
    "age_days", "length", "entropy", "strength", "previously_used", "observed_at", "last_checked_at", "check_status",
  ]);
  assert.doesNotMatch(JSON.stringify(metrics), /private-master-password|private-hmac-key/);
  checkStatus = "error";
  const staleMetrics = await call("get_master_password_metrics");
  assert.equal(staleMetrics.structuredContent.age_days, 12);
  assert.equal(staleMetrics.structuredContent.check_status, "error");
  assert.equal(reads, 2);
  assert.deepEqual(calls, []);

  const rollbackRead = () => ({
    snapshot: {
      observed_at: new Date(Date.now() + 86_400_000).toISOString().replace(/\.\d{3}Z$/, "Z"),
      length: 10,
      entropy: 20,
      strength: "Moderate" as const,
      previously_used: false,
    },
    last_checked_at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    check_status: "ok" as const,
  });
  const rollbackFixture = await fixture(t, rollbackRead);
  const rollbackMetrics = await (await rollbackFixture.connectTools())("get_master_password_metrics");
  assert.equal(rollbackMetrics.structuredContent.age_days, 0);
  assert.deepEqual(rollbackFixture.calls, []);
});

test("master password metrics are unavailable when unconfigured or no snapshot is recorded", async (t) => {
  const unconfigured = await fixture(t);
  const unconfiguredCall = await unconfigured.connectTools();
  const unavailable = await unconfiguredCall("get_master_password_metrics");
  assert.equal(unavailable.isError, true);
  assert.deepEqual(unavailable.content, [{ type: "text", text: "master password metrics unavailable" }]);
  assert.deepEqual(unconfigured.calls, []);

  let reads = 0;
  const empty = await fixture(t, () => {
    reads += 1;
    return undefined;
  });
  const emptyCall = await empty.connectTools();
  assert.equal((await emptyCall("get_master_password_metrics")).isError, true);
  assert.equal(reads, 1);
  assert.deepEqual(empty.calls, []);
});

test("master password metrics reject arguments and report database errors generically", async (t) => {
  let reads = 0;
  const { connectTools, calls, toolLogs } = await fixture(t, () => {
    reads += 1;
    throw new Error("database failure containing private-master-password");
  });
  const call = await connectTools();

  const extra = await call("get_master_password_metrics", { include_history: true });
  assert.equal(extra.isError, true);
  assert.deepEqual(extra.content, [{ type: "text", text: "invalid tool arguments" }]);
  assert.equal(reads, 0);

  const failure = await call("get_master_password_metrics");
  assert.equal(failure.isError, true);
  assert.deepEqual(failure.content, [{ type: "text", text: "get_master_password_metrics failed" }]);
  assert.equal(reads, 1);
  assert.equal(toolLogs.length, 1);
  assert.equal((toolLogs[0] as { tool: string }).tool, "get_master_password_metrics");
  assert.doesNotMatch(JSON.stringify({ failure, toolLogs }), /private-master-password/);
  assert.deepEqual(calls, []);
});

test("HTTP, RPC, and tool failures are traced without request content", async (t) => {
  trace.disable();
  const exporter = new InMemorySpanExporter();
  const provider = new TracerProvider({
    spanProcessors: [new SimpleSpanProcessor({ exporter })],
  });
  trace.setGlobalTracerProvider(provider);

  const { base, headers, initialize, rpc } = await fixture(t);
  const session = await initialize();
  assert.equal((await rpc("notifications/initialized", {}, session)).response.status, 202);
  const failedTool = await rpc("tools/call", {
    name: "get_item",
    arguments: { id: "private-item-identifier" },
  }, session);
  assert.ok(failedTool.body.result, JSON.stringify(failedTool.body));
  assert.equal(failedTool.body.result.isError, true);

  const failedRPC = await rpc("tools/call", { name: "unknown_private_tool" }, session);
  assert.ok(failedRPC.body.error);

  const unknownMethod = await rpc("private_unknown_method", {}, session);
  assert.ok(unknownMethod.body.error);

  const failedHTTP = await fetch(`${base}/not-mcp`, { headers });
  assert.equal(failedHTTP.status, 404);
  await failedHTTP.text();

  const spans = exporter.getFinishedSpans();
  const request = spans.find((span) => span.name === "mcp.request" && span.attributes["http.response.status_code"] === 404);
  const toolSpan = spans.find((span) => span.name === "mcp.tool" && span.status.code === 2);
  const rpcSpan = spans.find((span) =>
    span.name === "mcp.rpc" && span.spanContext().spanId === toolSpan?.parentSpanContext?.spanId);
  const failedRpcSpan = spans.find((span) => span.name === "mcp.rpc" && span.status.code === 2);
  const unknownMethodSpan = spans.find((span) =>
    span.name === "mcp.rpc" && span.attributes["mcp.rpc.method"] === "unknown" && span.status.code === 2);
  assert.ok(request);
  assert.ok(rpcSpan);
  assert.ok(failedRpcSpan);
  assert.ok(unknownMethodSpan);
  assert.ok(toolSpan);
  assert.equal(request.spanContext().traceId, "1234567890abcdef1234567890abcdef");
  assert.equal(rpcSpan.spanContext().traceId, request.spanContext().traceId);
  assert.equal(toolSpan.parentSpanContext?.spanId, rpcSpan.spanContext().spanId);
  assert.equal(failedRpcSpan.attributes["mcp.rpc.method"], "tools/call");
  assert.equal(toolSpan.attributes["mcp.tool.name"], "get_item");
  const recorded = JSON.stringify(spans.map(({ name, status, attributes, events }) => ({
    name,
    status,
    attributes,
    events,
  })));
  assert.equal(recorded.includes("private-item-identifier"), false);
  assert.equal(recorded.includes("unknown_private_tool"), false);
  assert.equal(recorded.includes("private_unknown_method"), false);
  for (const span of spans) assert.deepEqual(span.events, []);

  await provider.shutdown();
  trace.disable();
});

test("important tools join notes to public logins and use vault-wide duplicate counts", async (t) => {
  const { connectTools, calls, setItems, logs } = await fixture(t);
  const call = await connectTools();

  assert.deepEqual((await call("forget_important", { id: "missing" })).structuredContent, { id: "missing" });
  assert.deepEqual(calls, []);
  assert.deepEqual((await call("add_important", { id: "one", note: "  custom note  " })).structuredContent,
    { id: "one", note: "  custom note  " });
  const { items: [one] } = (await call("list_items")).structuredContent;
  const listed = await call("list_important");
  assert.deepEqual(listed.structuredContent, { items: [{ ...one, note: "  custom note  " }] });
  assert.deepEqual(JSON.parse(listed.content[0].text), listed.structuredContent);
  assert.deepEqual((await call("list_important", { filter: "duplicate", min_age_days: 0 })).structuredContent,
    listed.structuredContent);
  assert.deepEqual((await call("list_important", { filter: "duplicate", min_age_days: 1 })).structuredContent,
    { items: [] });
  assert.deepEqual((await call("list_important", { filter: "weak" })).structuredContent, { items: [] });
  assert.deepEqual((await call("add_important", { id: "one", note: "replacement" })).structuredContent,
    { id: "one", note: "replacement" });
  assert.deepEqual((await call("add_important", { id: "one" })).structuredContent, { id: "one", note: "" });
  assert.deepEqual((await call("list_important")).structuredContent, { items: [{ ...one, note: "" }] });
  assert.equal((await call("add_important", { id: "missing" })).isError, true);
  assert.equal(calls.filter((command) => command === "sync").length, 1);

  setItems(["two"]);
  await call("force_sync");
  assert.deepEqual((await call("list_important")).structuredContent, { items: [] });
  setItems(["one", "two"]);
  await call("force_sync");
  assert.deepEqual((await call("list_important")).structuredContent, { items: [{ ...one, note: "" }] });

  setItems(["two"]);
  await call("force_sync");
  assert.deepEqual((await call("forget_important", { id: "one" })).structuredContent, { id: "one" });
  setItems(["one", "two"]);
  await call("force_sync");
  assert.deepEqual((await call("list_important")).structuredContent, { items: [] });
  assert.deepEqual(logs, []);
});

test("important tools propagate cold refresh failure and reuse a successful empty snapshot", async (t) => {
  const { connectTools, calls, important, setItems, setReadFailure } = await fixture(t);
  important.add("one", "stored note");
  const call = await connectTools();

  setReadFailure(true);
  const failure = await call("list_important");
  assert.equal(failure.isError, true);
  assert.deepEqual(failure.content, [{ type: "text", text: "list_important failed" }]);
  assert.equal((await call("add_important", { id: "one", note: "replacement" })).isError, true);
  assert.equal(calls.filter((command) => command === "sync").length, 4);

  setReadFailure(false);
  setItems([]);
  assert.deepEqual((await call("list_important")).structuredContent, { items: [] });
  assert.deepEqual((await call("list_important")).structuredContent, { items: [] });
  assert.equal((await call("add_important", { id: "one" })).isError, true);
  assert.equal(calls.filter((command) => command === "sync").length, 5);
  assert.deepEqual(important.list(), [{ id: "one", note: "stored note" }]);
});

test("important vulnerability listing returns marked items below Strong in the list_important shape", async (t) => {
  const { connectTools, setPasswords } = await fixture(t);
  const call = await connectTools();
  setPasswords({
    one: "abcdefghijklmn", // Moderate
    two: "Abcdefghijklmno", // Strong
  });
  await call("add_important", { id: "one", note: "rotate soon" });
  await call("add_important", { id: "two", note: "keep strong" });
  await call("force_sync");

  const moderate = await call("list_important_vulnerabilities");
  const allImportant = (await call("list_important")).structuredContent.items;
  assert.deepEqual(allImportant.map(({ id }: { id: string }) => id), ["one", "two"]);
  assert.deepEqual(moderate.structuredContent, { items: [allImportant[0]] });
  assert.equal(moderate.structuredContent.items[0].strength, "Moderate");
  assert.equal((await call("list_important_vulnerabilities", { filter: "all" })).isError, true);

  setPasswords({ one: "abc" }); // VeryWeak
  await call("force_sync");
  assert.deepEqual((await call("list_important_vulnerabilities")).structuredContent.items.map(
    ({ id, strength, note }: { id: string; strength: string; note: string }) => ({ id, strength, note }),
  ), [{ id: "one", strength: "VeryWeak", note: "rotate soon" }]);

  setPasswords({ one: "abcdefghijk" }); // Weak
  await call("force_sync");
  assert.equal((await call("list_important_vulnerabilities")).structuredContent.items[0].strength, "Weak");
});

test("list_items important filters combine with age without exposing mark metadata", async (t) => {
  const { connectTools } = await fixture(t);
  const call = await connectTools();
  await call("add_important", { id: "one", note: "private mark note" });

  const importantItems = (await call("list_items", { filter: "important" })).structuredContent.items;
  assert.deepEqual(importantItems.map(({ id }: { id: string }) => id), ["one"]);
  assert.equal("note" in importantItems[0], false);
  assert.equal("is_important" in importantItems[0], false);
  assert.deepEqual((await call("list_items", { filter: "not_important" })).structuredContent.items.map(
    ({ id }: { id: string }) => id,
  ), ["two"]);
  assert.deepEqual((await call("list_items", { filter: "important", min_age_days: 1 })).structuredContent.items, []);
  assert.deepEqual((await call("list_items", { filter: "not_important", min_age_days: 1 })).structuredContent.items, []);
});

test("list_important_vulnerabilities propagates cold refresh failure", async (t) => {
  const { connectTools, important, setReadFailure } = await fixture(t);
  important.add("one", "stored note");
  setReadFailure(true);
  const failure = await (await connectTools())("list_important_vulnerabilities");
  assert.equal(failure.isError, true);
  assert.deepEqual(failure.content, [{ type: "text", text: "list_important_vulnerabilities failed" }]);
});

test("session diagnostics contain only status, trace id, and a known initialization method", async (t) => {
  const { base, headers, rpc, initialize, logs } = await fixture(t);
  const session = await initialize();
  const early = await rpc("tools/call", { name: "test-vault-note", arguments: { id: "private" } }, session);
  assert.equal(early.response.status, 200);
  assert.match(early.body.error.message, /invalid during session initialization/);
  await rpc("notifications/initialized", {}, session);
  const deleted = await fetch(`${base}/mcp`, { method: "DELETE", headers: { ...headers, "mcp-session-id": session } });
  assert.equal(deleted.status, 200);
  assert.equal((await rpc("tools/list", {}, session)).response.status, 404);
  assert.equal((await fetch(`${base}/other`)).status, 404);
  assert.deepEqual(logs, [
    { status: 200, trace_id: "1234567890abcdef1234567890abcdef", method: "tools/call" },
    { status: 404, trace_id: "1234567890abcdef1234567890abcdef" },
  ]);
});

test("Bitwarden command failures log safe command metadata and the request trace id", async (t) => {
  const { connectTools, toolLogs, setStatusFailure } = await fixture(t);
  const call = await connectTools();
  setStatusFailure(true);

  const failure = await call("cache_status");
  assert.equal(failure.isError, true);
  assert.deepEqual(failure.content, [{ type: "text", text: "cache_status failed" }]);
  assert.equal(toolLogs.length, 1);
  const { stack, ...loggedFailure } = toolLogs[0] as {
    tool: string;
    error_type: string;
    trace_id: string;
    bw_command: string;
    bw_failure: string;
    bw_exit_code: number;
    stack: string;
  };
  assert.match(stack, /cache\.ts/);
  assert.deepEqual(loggedFailure, {
    tool: "cache_status",
    error_type: "BwCommandError",
    trace_id: "1234567890abcdef1234567890abcdef",
    bw_command: "status",
    bw_failure: "exit",
    bw_exit_code: 42,
  });
  assert.equal(stack.includes("test-session-token"), false);
  assert.equal(stack.includes("test-private-email"), false);
  assert.equal(stack.includes("test-vault-password"), false);
  assert.equal(JSON.stringify(toolLogs).includes("test-session-token"), false);
  assert.equal(JSON.stringify(toolLogs).includes("test-private-email"), false);
  assert.equal(JSON.stringify(toolLogs).includes("test-vault-password"), false);
});

test("Bitwarden status shape failures log only safe validation paths and issue codes", async (t) => {
  const { connectTools, toolLogs, setBadStatusShape } = await fixture(t);
  const call = await connectTools();
  setBadStatusShape(true);

  const failure = await call("cache_status");
  assert.equal(failure.isError, true);
  assert.equal(toolLogs.length, 1);
  const logged = toolLogs[0] as {
    tool: string;
    error_type: string;
    trace_id: string;
    bw_command: string;
    bw_failure: string;
    bw_output_failure: string;
    bw_output_fields: string[];
    bw_output_issue_codes: string[];
    bw_status_output: string;
    stack: string;
  };
  assert.deepEqual({
    tool: logged.tool,
    error_type: logged.error_type,
    trace_id: logged.trace_id,
    bw_command: logged.bw_command,
    bw_failure: logged.bw_failure,
    bw_output_failure: logged.bw_output_failure,
    bw_output_fields: logged.bw_output_fields,
    bw_output_issue_codes: logged.bw_output_issue_codes,
    bw_status_output: logged.bw_status_output,
  }, {
    tool: "cache_status",
    error_type: "BwOutputError",
    trace_id: "1234567890abcdef1234567890abcdef",
    bw_command: "status",
    bw_failure: "output",
    bw_output_failure: "invalid_shape",
    bw_output_fields: ["status"],
    bw_output_issue_codes: ["invalid_type"],
    bw_status_output: "{\"userEmail\":\"<redacted:string>\",\"status\":\"number\"}",
  });
  assert.equal(JSON.stringify(toolLogs).includes("test-private-email"), false);
  assert.equal(JSON.stringify(toolLogs).includes("42"), false);
});

test("shutdown is clean if HTTP has not finished listening", async (t) => {
  const important = new ImportantStore(":memory:");
  t.after(() => important.close());
  const server = createMcpHttpServer(new VaultCache(bitwardenCli(null, "/var/lib/bw"), {
    loadClientId: () => new Uint8Array(),
    loadClientSecret: () => new Uint8Array(),
    loadMasterPassword: () => new Uint8Array(),
  }), important);
  server.http.listen(0, "localhost");
  await server.close();
  assert.equal(server.http.listening, false);
});

test("shutdown waits for the vault to lock before reporting an HTTP close failure", async (t) => {
  let startLock!: () => void;
  let finishLock!: () => void;
  const locking = new Promise<void>((resolve) => { startLock = resolve; });
  const lock = new Promise<void>((resolve) => { finishLock = resolve; });
  const cache = new VaultCache({
    async open() {},
    async sync() {},
    async read() { return []; },
    async close() {
      startLock();
      await lock;
    },
    async status() { throw new Error("unexpected status call"); },
  }, {
    loadClientId: () => new Uint8Array(),
    loadClientSecret: () => new Uint8Array(),
    loadMasterPassword: () => new Uint8Array(),
  });

  const important = new ImportantStore(":memory:");
  t.after(() => important.close());
  const server = createMcpHttpServer(cache, important);
  const failure = new Error("HTTP shutdown failed");
  t.mock.method(server.http, "close", (callback: (error: Error) => void) => {
    callback(failure);
    return server.http;
  });
  const refresh = cache.forceSync();
  await locking;

  let stopped = false;
  const shutdown = assert.rejects(server.close(), (error) => error === failure)
    .finally(() => { stopped = true; });
  try {
    await setImmediate();
    assert.equal(stopped, false);
  } finally {
    finishLock();
    await Promise.all([refresh, shutdown]);
  }
});
