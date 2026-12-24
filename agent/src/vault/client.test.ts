import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import type { ToolSet } from "ai";
import { MCPClientError } from "@ai-sdk/mcp";

import { connectVault, holdVaultClient, sessionFromCaller, sessionFromClient } from "./client.ts";

const FORBIDDEN = [
  "BW_CLIENTID",
  "BW_CLIENTSECRET",
  "BW_CLIENT_ID",
  "BW_CLIENT_SECRET",
  "BW_PASSWORD",
  "BW_SESSION",
  "BW_MASTER",
  "bw_client_id",
  "bw_client_secret",
  "bw_master_password",
  "BITWARDENCLI",
  "/run/secrets",
];

test("connectVault uses streamable HTTP and does not follow redirects", async () => {
  const seen: unknown[] = [];
  const session = await connectVault("http://mcp:8080/mcp", async (config) => {
    seen.push(config);
    return {
      tools: async () => ({ list_items: { description: "list" } }) as unknown as ToolSet,
      sync: async () => ({ synced_at: "2026-11-29T08:00:00Z", items_count: 1 }),
      status: async () => ({
        last_sync: null,
        cache_age_minutes: 0,
        items_in_cache: 0,
        bw_status: "unlocked",
      }),
      close: async () => {},
    };
  });
  assert.equal(seen.length, 1);
  const config = seen[0] as {
    transport: { type: string; url: string; redirect?: string; headers?: unknown };
    clientName?: string;
  };
  assert.equal(config.transport.type, "http");
  assert.equal(config.transport.url, "http://mcp:8080/mcp");
  assert.equal(config.transport.redirect, "error");
  assert.equal(config.transport.headers, undefined);
  assert.equal(config.clientName, "vault-guardian");
  const tools = await session.tools();
  assert.deepEqual(Object.keys(tools), ["list_items"]);
  await session.sync();
  await session.close();
});

test("session sync invokes force_sync and propagates MCP errors", async () => {
  const toolCalls: string[] = [];
  const session = sessionFromCaller({
    tools: async () => ({}) as ToolSet,
    callTool: async ({ name }) => {
      toolCalls.push(name);
      return { structuredContent: { synced_at: "2026-11-29T08:00:00Z", items_count: 1 } };
    },
    close: async () => {},
  });
  assert.deepEqual(await session.sync(), { synced_at: "2026-11-29T08:00:00Z", items_count: 1 });
  assert.deepEqual(toolCalls, ["force_sync"]);
  const failed = sessionFromCaller({
    tools: async () => ({}) as ToolSet,
    callTool: async () => ({ isError: true, content: [{ type: "text", text: "sync failed" }] }),
    close: async () => {},
  });
  await assert.rejects(() => failed.sync(), /sync failed/);
  await assert.rejects(() => failed.status(), /sync failed/);
});

test("session status invokes cache_status and does not sync", async () => {
  const toolCalls: string[] = [];
  const session = sessionFromCaller({
    tools: async () => ({}) as ToolSet,
    callTool: async ({ name }) => {
      toolCalls.push(name);
      return {
        structuredContent: {
          last_sync: null,
          cache_age_minutes: 3,
          items_in_cache: 4,
          bw_status: "locked",
        },
      };
    },
    close: async () => {},
  });
  assert.deepEqual(await session.status(), {
    last_sync: null,
    cache_age_minutes: 3,
    items_in_cache: 4,
    bw_status: "locked",
  });
  assert.deepEqual(toolCalls, ["cache_status"]);

  const bad = sessionFromCaller({
    tools: async () => ({}) as ToolSet,
    callTool: async ({ name }) => {
      if (name === "force_sync") return { structuredContent: { synced_at: "", items_count: 1 } };
      return { structuredContent: { last_sync: null, cache_age_minutes: 0, items_in_cache: 0, bw_status: "asleep" } };
    },
    close: async () => {},
  });
  await assert.rejects(() => bad.sync(), /force_sync/);
  await assert.rejects(() => bad.status(), /cache_status/);
});

test("an MCP communication failure is logged and the call still fails", async () => {
  const secret = "session-secret-value";
  const errors: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
  try {
    const session = sessionFromClient({
      tools: async () => ({
        list_items: {
          execute: async () => {
            throw new MCPClientError({
              message: `method "tools/call" is invalid during session initialization ${secret}`,
              responseBody: secret,
            });
          },
        },
      }) as unknown as ToolSet,
      callTool: async () => {
        throw new MCPClientError({
          message: `MCP HTTP Transport Error: POSTing to endpoint (HTTP 404): session not found ${secret}`,
          statusCode: 404,
          responseBody: secret,
        });
      },
      close: async () => {},
    });
    const tools = await session.tools();
    const execute = tools.list_items?.execute as ((input: unknown, options: unknown) => Promise<unknown>) | undefined;
    if (!execute) throw new Error("missing execute");
    await assert.rejects(() => execute({}, {}), /invalid during session initialization/);
    await assert.rejects(() => session.sync(), /session not found/);
    const refused = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error(`connect ${secret}`), { code: "ECONNREFUSED" }),
    });
    const down = sessionFromClient({
      tools: async () => ({}) as ToolSet,
      callTool: async () => { throw refused; },
      close: async () => {},
    });
    await assert.rejects(() => down.sync(), /fetch failed/);
    assert.deepEqual(errors.map(withoutTraceID), [
      "agent: MCP communication failed name=MCPClientError",
      "agent: MCP communication failed name=MCPClientError status=404",
      "agent: MCP communication failed name=TypeError syscall=ECONNREFUSED",
    ]);
    assert.equal(errors.join("\n").includes(secret), false);
    assert.equal(errors.join("\n").includes("fetch failed"), false);

    const quiet = sessionFromClient({
      tools: async () => ({}) as ToolSet,
      callTool: async () => { throw new Error(`sync failed ${secret}`); },
      close: async () => {},
    });
    await assert.rejects(() => quiet.sync(), /sync failed/);
    assert.equal(errors.length, 3);
  } finally {
    console.error = original;
  }
});

test("a dead MCP session reconnects once and a recovered call keeps the log", async () => {
  const errors: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
  const closed: number[] = [];
  let opens = 0;
  try {
    const session = holdVaultClient(async () => {
      const generation = ++opens;
      return {
        tools: async () => ({
          list_items: { execute: async () => ({ unexpected: true }) },
        }) as unknown as ToolSet,
        callTool: async () => {
          if (generation === 1) {
            throw new MCPClientError({
              message: 'method "tools/call" is invalid during session initialization',
            });
          }
          return { structuredContent: { synced_at: "2026-01-01T00:00:00Z", items_count: 1 } };
        },
        close: async () => { closed.push(generation); },
      };
    });
    await session.sync();
    const tools = await session.tools();
    const execute = tools.list_items?.execute as ((input: unknown) => Promise<unknown>) | undefined;
    if (!execute) throw new Error("missing execute");
    await execute({});
    assert.equal(opens, 2);
    assert.deepEqual(closed, [1]);
    assert.equal(errors.length, 1);
    assert.match(errors[0] ?? "", /agent: MCP communication failed name=MCPClientError/);
  } finally {
    console.error = original;
  }
});

test("a server-not-initialized response after MCP restart reconnects once", async () => {
  const original = console.error;
  console.error = () => {};
  let opens = 0;
  const closed: number[] = [];
  const session = holdVaultClient(async () => {
    const generation = ++opens;
    return {
      tools: async () => ({}) as ToolSet,
      callTool: async () => {
        if (generation === 1) {
          throw new MCPClientError({
            message: "MCP HTTP Transport Error: POSTing to endpoint (HTTP 400)",
            statusCode: 400,
            responseBody: JSON.stringify({
              jsonrpc: "2.0",
              error: { code: -32000, message: "Bad Request: Server not initialized" },
              id: null,
            }),
          });
        }
        return { structuredContent: { synced_at: "2026-01-01T00:00:00Z", items_count: 1 } };
      },
      close: async () => { closed.push(generation); },
    };
  });
  try {
    assert.deepEqual(await session.sync(), {
      synced_at: "2026-01-01T00:00:00Z",
      items_count: 1,
    });
    assert.equal(opens, 2);
    assert.deepEqual(closed, [1]);
  } finally {
    console.error = original;
  }
});

test("overlapping dead sessions share one reconnect", async () => {
  const original = console.error;
  console.error = () => {};
  let opens = 0;
  let release: () => void = () => {};
  const started = new Promise<void>((resolve) => { release = resolve; });
  const session = holdVaultClient(async () => {
    const generation = ++opens;
    if (generation === 1) await started;
    return {
      tools: async () => ({}) as ToolSet,
      callTool: async () => {
        if (generation === 1) throw new MCPClientError({ message: "session not found", statusCode: 404 });
        return { structuredContent: { synced_at: "2026-01-01T00:00:00Z", items_count: 1 } };
      },
      close: async () => {},
    };
  });
  const first = session.sync();
  const second = session.sync();
  release();
  try {
    await Promise.all([first, second]);
    assert.equal(opens, 2);
  } finally {
    console.error = original;
  }
});

test("a failed reconnect leaves no client and a tool error does not reconnect", async () => {
  const original = console.error;
  console.error = () => {};
  let opens = 0;
  const session = holdVaultClient(async () => {
    opens += 1;
    if (opens === 2) throw new Error("handshake failed");
    return {
      tools: async () => ({}) as ToolSet,
      callTool: async () => {
        if (opens === 1) throw new MCPClientError({ message: "The MCP session expired", statusCode: 404 });
        return { isError: true, content: [{ type: "text", text: "sync failed" }] };
      },
      close: async () => {},
    };
  });
  try {
    await assert.rejects(() => session.sync(), /handshake failed/);
    await assert.rejects(() => session.sync(), /sync failed/);
    assert.equal(opens, 3);
  } finally {
    console.error = original;
  }
});

test("a refused connection does not open another client", async () => {
  const original = console.error;
  console.error = () => {};
  let opens = 0;
  const session = holdVaultClient(async () => {
    opens += 1;
    return {
      tools: async () => ({}) as ToolSet,
      callTool: async () => { throw Object.assign(new TypeError("fetch failed"), { code: "ECONNREFUSED" }); },
      close: async () => {},
    };
  });
  try {
    await assert.rejects(() => session.sync(), /fetch failed/);
    assert.equal(opens, 1);
  } finally {
    console.error = original;
  }
});

test("the agent process does not read Bitwarden secrets or call the vault by hand", () => {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
  for (const file of walk(root)) {
    if (file.endsWith(".test.ts")) continue;
    const text = readFileSync(file, "utf8");
    for (const name of FORBIDDEN) {
      assert.equal(text.includes(name), false, `${file} mentions ${name}`);
    }
    assert.equal(text.includes("stdio"), false, file);
    assert.equal(/\bfetch\s*\(/.test(text), false, file);
  }
  const client = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "client.ts"), "utf8");
  assert.match(client, /@ai-sdk\/mcp/);
  assert.match(client, /createMCPClient/);
  assert.match(client, /type:\s*"http"/);
});

function withoutTraceID(line: string): string {
  return line.replace(/ trace_id=[0-9a-f]{32}/, "");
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
