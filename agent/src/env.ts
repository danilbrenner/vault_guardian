// Required configuration is read from the process environment.
// The dotenv CLI loads .env before the process starts. This module does not.

const INTEGER = /^-?\d+$/;

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export function telegramToken(env: NodeJS.ProcessEnv): string {
  const raw = env.TELEGRAM_BOT_TOKEN;
  if (raw === undefined || raw.trim() === "") {
    throw new ConfigError("TELEGRAM_BOT_TOKEN is required");
  }
  return raw.trim();
}

export function openaiApiKey(env: NodeJS.ProcessEnv): string {
  const raw = env.OPENAI_API_KEY;
  if (raw === undefined || raw.trim() === "") {
    throw new ConfigError("OPENAI_API_KEY is required");
  }
  return raw.trim();
}

export function openaiModel(env: NodeJS.ProcessEnv): string {
  const raw = env.OPENAI_MODEL;
  if (raw === undefined || raw.trim() === "") {
    throw new ConfigError("OPENAI_MODEL is required");
  }
  return raw.trim();
}

export function mcpEndpoint(env: NodeJS.ProcessEnv): string {
  const raw = env.MCP_BASE_URL;
  if (raw === undefined || raw.trim() === "") {
    throw new ConfigError("MCP_BASE_URL is required");
  }
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new ConfigError("MCP_BASE_URL must be an absolute http(s) URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ConfigError("MCP_BASE_URL must be an http(s) URL");
  }
  if (url.username !== "" || url.password !== "") {
    throw new ConfigError("MCP_BASE_URL must not include credentials");
  }
  if (url.search !== "" || url.hash !== "") {
    throw new ConfigError("MCP_BASE_URL must not include a query or fragment");
  }
  if (url.pathname.replace(/\/+$/, "") !== "") {
    throw new ConfigError("MCP_BASE_URL must be an origin");
  }
  return `${url.origin}/mcp`;
}

export function importantPath(env: NodeJS.ProcessEnv): string {
  const raw = env.IMPORTANT_PATH;
  if (raw === undefined || raw.trim() === "") {
    throw new ConfigError("IMPORTANT_PATH is required");
  }
  return raw.trim();
}

export function dailyCron(env: NodeJS.ProcessEnv): string {
  const raw = env.DAILY_CRON;
  if (raw === undefined || raw.trim() === "") return "0 8 * * *";
  return raw.trim();
}

export function weeklyCron(env: NodeJS.ProcessEnv): string {
  const raw = env.WEEKLY_CRON;
  if (raw === undefined || raw.trim() === "") return "0 8 * * 1";
  return raw.trim();
}

export function allowedChatId(env: NodeJS.ProcessEnv): number {
  const raw = env.ALLOWED_CHAT_ID;
  if (raw === undefined || raw.trim() === "") {
    throw new ConfigError("ALLOWED_CHAT_ID is required");
  }
  const trimmed = raw.trim();
  if (!INTEGER.test(trimmed)) {
    throw new ConfigError("ALLOWED_CHAT_ID must be an integer");
  }
  const id = Number(trimmed);
  if (!Number.isSafeInteger(id) || String(id) !== canonicalInteger(trimmed)) {
    throw new ConfigError("ALLOWED_CHAT_ID is out of range");
  }
  return id;
}

function canonicalInteger(trimmed: string): string {
  const negative = trimmed.startsWith("-");
  const digits = (negative ? trimmed.slice(1) : trimmed).replace(/^0+/, "") || "0";
  if (negative && digits !== "0") return `-${digits}`;
  return digits;
}
