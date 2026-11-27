import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import type { ToolSet } from "ai";

import { connectVault } from "./client.ts";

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
    return fakeSession();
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
  await session.close();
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

function fakeSession() {
  return {
    tools: async () => ({ list_items: { description: "list" } }) as unknown as ToolSet,
    listItems: async () => [],
    close: async () => {},
  };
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
