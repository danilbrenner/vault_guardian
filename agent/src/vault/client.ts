// Streamable HTTP client for the vault MCP server.
// This process has no Bitwarden credentials. Do not add a command handler here.

import { trace, SpanStatusCode } from "@opentelemetry/api";
import type { ToolSet } from "ai";
import { createMCPClient, MCPClientError } from "@ai-sdk/mcp";

import { recordMCPCommunicationFailure, traceparent, type MCPFailureFields } from "../telemetry.ts";
import { statusFromTool, syncFromTool, type CacheStatus, type SyncResult } from "./cache.ts";
import type { ToolResult } from "./result.ts";

export type VaultSession = {
  tools: () => Promise<ToolSet>;
  sync: () => Promise<SyncResult>;
  status: () => Promise<CacheStatus>;
  close: () => Promise<void>;
};

export type ToolCaller = {
  tools: () => Promise<ToolSet>;
  callTool: (args: { name: string; arguments?: Record<string, unknown> }) => Promise<unknown>;
  close: () => Promise<void>;
};

export type VaultConnectConfig = {
  transport: {
    type: "http";
    url: string;
    redirect: "error";
  };
  clientName: string;
};

export type VaultConnect = (config: VaultConnectConfig) => Promise<VaultSession>;

export async function connectVault(
  endpoint: string,
  connect: VaultConnect = connectStreamableHttp,
): Promise<VaultSession> {
  return connect({
    transport: {
      type: "http",
      url: endpoint,
      redirect: "error",
    },
    clientName: "vault-guardian",
  });
}

export function holdVaultClient(openClient: () => Promise<ToolCaller>): VaultSession {
  let current: ToolCaller | undefined;
  let opening: Promise<ToolCaller> | undefined;
  let replacing: Promise<ToolCaller> | undefined;

  function open(): Promise<ToolCaller> {
    if (opening) return opening;
    const job = openClient().then((next) => {
      current = next;
      return next;
    });
    opening = job;
    void job.finally(() => {
      if (opening === job) opening = undefined;
    }).catch(() => undefined);
    return job;
  }

  function replace(stale: ToolCaller): Promise<ToolCaller> {
    if (replacing) return replacing;
    const job = (async () => {
      if (current === stale) current = undefined;
      await stale.close().catch(() => undefined);
      return open();
    })();
    replacing = job;
    void job.finally(() => {
      if (replacing === job) replacing = undefined;
    }).catch(() => undefined);
    return job;
  }

  async function withClient<T>(run: (client: ToolCaller) => Promise<T>): Promise<T> {
    const first = current ?? await open();
    try {
      return await callMCP(() => run(first));
    } catch (err) {
      if (!isDeadSession(err)) throw err;
      const next = await replace(first);
      return callMCP(() => run(next));
    }
  }

  return sessionFromCaller({
    tools: () => withClient(async (client) => bindTools(await client.tools(), withClient)),
    callTool: (args) => withClient((client) => client.callTool(args)),
    close: async () => {
      const client = current;
      current = undefined;
      if (client) await client.close();
    },
  });
}

export function sessionFromClient(client: ToolCaller): VaultSession {
  return sessionFromCaller({
    tools: () => callMCP(async () => noteToolExecutors(await client.tools())),
    callTool: (args) => callMCP(() => client.callTool(args)),
    close: () => client.close(),
  });
}

export function sessionFromCaller(caller: ToolCaller): VaultSession {
  return {
    tools: () => caller.tools(),
    sync: async () => syncFromTool(
      await caller.callTool({ name: "force_sync", arguments: {} }) as ToolResult,
    ),
    status: async () => statusFromTool(
      await caller.callTool({ name: "cache_status", arguments: {} }) as ToolResult,
    ),
    close: () => caller.close(),
  };
}

async function connectStreamableHttp(config: VaultConnectConfig): Promise<VaultSession> {
  return holdVaultClient(async () => {
    const client = await createMCPClient({
      ...config,
      // This MCP server uses the legacy stateful Streamable HTTP lifecycle.
      // Modern protocol discovery opts out of the session ID it requires.
      protocolVersionDiscovery: false,
      transport: {
        ...config.transport,
        fetch: tracedFetch,
      },
    });
    return {
      tools: () => client.tools(),
      callTool: (args) => client.callTool(args),
      close: () => client.close(),
    };
  });
}

const tracedFetch: typeof fetch = (input, init) => {
  const headers = new Headers(init?.headers);
  const parent = traceparent();
  if (parent) headers.set("traceparent", parent);
  const send = globalThis.fetch.bind(globalThis);
  return send(input, { ...init, headers });
};

function callMCP<T>(run: () => Promise<T>): Promise<T> {
  return trace.getTracer("vault-guardian/agent").startActiveSpan("agent.mcp", async (span) => {
    try {
      return await run();
    } catch (err) {
      if (isCommunicationFailure(err)) {
        span.setStatus({ code: SpanStatusCode.ERROR, message: "MCP communication failed" });
        recordMCPCommunicationFailure(failureFields(err));
      }
      throw err;
    } finally {
      span.end();
    }
  });
}

const networkCodes = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "ENOTFOUND",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
]);

function failureFields(err: unknown): MCPFailureFields {
  const fields: MCPFailureFields = {};
  const name = errorName(err);
  if (name) fields.name = name;
  collectFailureFields(err, fields, 0);
  return fields;
}

function collectFailureFields(err: unknown, fields: MCPFailureFields, depth: number): void {
  if (err == null || depth > 4) return;
  if (MCPClientError.isInstance(err)) {
    if (fields.status === undefined && isHttpStatus(err.statusCode)) fields.status = err.statusCode;
    if (fields.rpc === undefined && isRpcCode(err.code)) fields.rpc = err.code;
  }
  if (fields.syscall === undefined) {
    const syscall = syscallOf(err);
    if (syscall) fields.syscall = syscall;
  }
  if (typeof err !== "object") return;
  if ("cause" in err) collectFailureFields(err.cause, fields, depth + 1);
  if ("errors" in err && Array.isArray(err.errors)) {
    for (const item of err.errors) collectFailureFields(item, fields, depth + 1);
  }
}

function errorName(err: unknown): MCPFailureFields["name"] {
  if (MCPClientError.isInstance(err)) return "MCPClientError";
  if (err instanceof TypeError) return "TypeError";
  if (err instanceof AggregateError) return "AggregateError";
  return undefined;
}

function syscallOf(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null || !("code" in err)) return undefined;
  return typeof err.code === "string" && networkCodes.has(err.code) ? err.code : undefined;
}

function isHttpStatus(status: number | undefined): status is number {
  return typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599;
}

function isRpcCode(code: number | undefined): code is number {
  return typeof code === "number" && Number.isInteger(code) && code >= -32768 && code <= 32767;
}

function bindTools(
  tools: ToolSet,
  call: <T>(run: (client: ToolCaller) => Promise<T>) => Promise<T>,
): ToolSet {
  const bound: ToolSet = { ...tools };
  for (const [name, tool] of Object.entries(tools)) {
    if (!tool?.execute) continue;
    bound[name] = {
      ...tool,
      execute: (input) => call((client) => client.callTool({
        name,
        arguments: argumentsOf(input),
      })),
    };
  }
  return bound;
}

function argumentsOf(input: unknown): Record<string, unknown> {
  if (typeof input === "object" && input !== null && !Array.isArray(input)) {
    return input as Record<string, unknown>;
  }
  return {};
}

function noteToolExecutors(tools: ToolSet): ToolSet {
  const noted: ToolSet = { ...tools };
  for (const [name, tool] of Object.entries(tools)) {
    if (!tool?.execute) continue;
    const execute = tool.execute;
    noted[name] = {
      ...tool,
      execute: (input, options) => callMCP(() => execute(input, options)),
    };
  }
  return noted;
}

function isDeadSession(err: unknown, depth = 0): boolean {
  if (err == null || depth > 4) return false;
  const message = err instanceof Error ? err.message : "";
  if (message.includes("invalid during session initialization")) return true;
  if (message.includes("session not found") || message.includes("session expired")) return true;
  if (isServerNotInitialized(err)) return true;
  if (statusOf(err) === 404) return true;
  if (typeof err !== "object") return false;
  if ("cause" in err && isDeadSession(err.cause, depth + 1)) return true;
  if ("errors" in err && Array.isArray(err.errors)) {
    return err.errors.some((item) => isDeadSession(item, depth + 1));
  }
  return false;
}

function isServerNotInitialized(err: unknown): boolean {
  if (!MCPClientError.isInstance(err) || typeof err.responseBody !== "string") return false;
  try {
    const body: unknown = JSON.parse(err.responseBody);
    return (
      typeof body === "object" &&
      body !== null &&
      "error" in body &&
      typeof body.error === "object" &&
      body.error !== null &&
      "message" in body.error &&
      typeof body.error.message === "string" &&
      body.error.message.includes("Server not initialized")
    );
  } catch {
    return false;
  }
}

function statusOf(err: unknown): number | undefined {
  if (typeof err !== "object" || err === null || !("statusCode" in err)) return undefined;
  return typeof err.statusCode === "number" ? err.statusCode : undefined;
}

function isCommunicationFailure(err: unknown, depth = 0): boolean {
  if (err == null || depth > 4) return false;
  if (MCPClientError.isInstance(err)) return true;
  if (isNetworkError(err)) return true;
  if (typeof err !== "object") return false;
  if ("cause" in err && isCommunicationFailure(err.cause, depth + 1)) return true;
  if ("errors" in err && Array.isArray(err.errors)) {
    return err.errors.some((item) => isCommunicationFailure(item, depth + 1));
  }
  return false;
}

function isNetworkError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  if ("code" in err && typeof err.code === "string" && networkCodes.has(err.code)) return true;
  return err instanceof TypeError && err.message === "fetch failed";
}
