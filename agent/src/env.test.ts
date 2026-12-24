import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  agentDataDir,
  allowedChatId,
  ConfigError,
  DEFAULT_AGENT_DATA_DIR,
  mcpEndpoint,
  openaiApiKey,
  openaiModel,
  telegramToken,
} from "./env.ts";

test("TELEGRAM_BOT_TOKEN is required and trimmed", () => {
  assert.throws(() => telegramToken({}), ConfigError);
  assert.throws(() => telegramToken({ TELEGRAM_BOT_TOKEN: "   " }), ConfigError);
  assert.equal(telegramToken({ TELEGRAM_BOT_TOKEN: " 123:from-env " }), "123:from-env");
});

test("ALLOWED_CHAT_ID is required to start", () => {
  assert.throws(() => allowedChatId({}), ConfigError);
  assert.throws(() => allowedChatId({ ALLOWED_CHAT_ID: "" }), ConfigError);
  assert.throws(() => allowedChatId({ ALLOWED_CHAT_ID: "   " }), ConfigError);
  assert.equal(allowedChatId({ ALLOWED_CHAT_ID: " 42 " }), 42);
  assert.equal(allowedChatId({ ALLOWED_CHAT_ID: "-100" }), -100);
});

test("a non-integer or out-of-range id fails closed", () => {
  assert.throws(() => allowedChatId({ ALLOWED_CHAT_ID: "12abc" }), ConfigError);
  assert.throws(() => allowedChatId({ ALLOWED_CHAT_ID: "1.5" }), ConfigError);
  assert.throws(
    () => allowedChatId({ ALLOWED_CHAT_ID: "9007199254740993" }),
    ConfigError,
  );
});

test("OPENAI_API_KEY and OPENAI_MODEL are required and trimmed", () => {
  assert.throws(() => openaiApiKey({}), ConfigError);
  assert.throws(() => openaiApiKey({ OPENAI_API_KEY: "   " }), ConfigError);
  assert.throws(() => openaiModel({ OPENAI_API_KEY: "sk-test" }), ConfigError);
  assert.throws(() => openaiModel({ OPENAI_MODEL: "  " }), ConfigError);
  assert.equal(openaiApiKey({ OPENAI_API_KEY: " sk-test " }), "sk-test");
  assert.equal(openaiModel({ OPENAI_MODEL: " gpt-test " }), "gpt-test");
});

test("MCP_BASE_URL is required and becomes the streamable HTTP endpoint", () => {
  assert.throws(() => mcpEndpoint({}), ConfigError);
  assert.throws(() => mcpEndpoint({ MCP_BASE_URL: "  " }), ConfigError);
  assert.throws(() => mcpEndpoint({ MCP_BASE_URL: "not-a-url" }), ConfigError);
  assert.throws(() => mcpEndpoint({ MCP_BASE_URL: "ftp://mcp" }), ConfigError);
  assert.throws(() => mcpEndpoint({ MCP_BASE_URL: "http://user:secret@mcp:8080" }), ConfigError);
  assert.throws(() => mcpEndpoint({ MCP_BASE_URL: "http://mcp:8080/mcp" }), ConfigError);
  assert.throws(() => mcpEndpoint({ MCP_BASE_URL: "http://mcp:8080?token=1" }), ConfigError);
  assert.equal(mcpEndpoint({ MCP_BASE_URL: " http://mcp:8080/ " }), "http://mcp:8080/mcp");
  assert.equal(mcpEndpoint({ MCP_BASE_URL: "https://vault.internal" }), "https://vault.internal/mcp");
});

test("AGENT_DATA_DIR selects the database directory under /var", () => {
  assert.equal(agentDataDir({}), DEFAULT_AGENT_DATA_DIR);
  assert.equal(agentDataDir({ AGENT_DATA_DIR: " /var/lib/custom/ " }), "/var/lib/custom");
  assert.equal(agentDataDir({ AGENT_DATA_DIR: "/private/var/lib/vault-guardian" }), "/private/var/lib/vault-guardian");
  assert.equal(agentDataDir({ AGENT_DATA_DIR: " ./data " }), "data");
  assert.equal(agentDataDir({ AGENT_DATA_DIR: "." }), ".");
  assert.throws(() => agentDataDir({ AGENT_DATA_DIR: "  " }), ConfigError);
  assert.throws(() => agentDataDir({ AGENT_DATA_DIR: "/srv/agent" }), ConfigError);
  assert.throws(() => agentDataDir({ AGENT_DATA_DIR: "/var/../etc" }), ConfigError);
  assert.equal(agentDataDir({ IMPORTANT_PATH: "important.csv" }), DEFAULT_AGENT_DATA_DIR);
  assert.equal(agentDataDir({
    AGENT_DATA_DIR: "/var/lib/vault-guardian",
    IMPORTANT_PATH: "/tmp/important.csv",
  }), "/var/lib/vault-guardian");
  const source = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "index.ts"), "utf8");
  assert.match(source, /agentDataDir\(process\.env\)/);
  assert.equal(source.includes('"/var/lib/vault-guardian"'), false);
});

test("runtime dependencies include the bot, AI, cron, and data libraries", () => {
  const pkgPath = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    "package.json",
  );
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  const deps: Record<string, string> = pkg.dependencies ?? {};
  const devDeps: Record<string, string> = pkg.devDependencies ?? {};
  assert.deepEqual(Object.keys(deps).sort(), [
    "@ai-sdk/mcp",
    "@ai-sdk/openai",
    "@ai-sdk/otel",
    "@opentelemetry/api",
    "@opentelemetry/exporter-trace-otlp-http",
    "@opentelemetry/sdk-node",
    "@opentelemetry/sdk-trace",
    "ai",
    "grammy",
    "node-cron",
    "zod",
  ]);
  assert.equal(typeof devDeps["dotenv"], "string");
  assert.equal(devDeps["dotenv-cli"], undefined);
  for (const name of [...Object.keys(deps), ...Object.keys(devDeps)]) {
    assert.equal(/telegraf|node-telegram-bot-api|anthropic|langchain/i.test(name), false, name);
  }
});
