// Streamable HTTP client for the vault MCP server.
// This process has no Bitwarden credentials. Do not add a command handler here.

import { trace, SpanStatusCode } from "@opentelemetry/api";
import type { ToolSet } from "ai";
import { createMCPClient, MCPClientError } from "@ai-sdk/mcp";

import { recordMCPCommunicationFailure, traceparent, type MCPFailureFields } from "../telemetry.ts";
import { loginsFromList, readToolJson, type Login, type ToolResult } from "./items.ts";

export type VaultSession = {
  tools: () => Promise<ToolSet>;
  listItems: () => Promise<Login[]>;
  sync: () => Promise<void>;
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
    listItems: async () => loginsFromList(
      await caller.callTool({ name: "list_items", arguments: {} }) as ToolResult,
    ),
    sync: async () => {
      readToolJson(await caller.callTool({ name: "force_sync", arguments: {} }) as ToolResult);
    },
    close: () => caller.close(),
  };
}

async function connectStreamableHttp(config: VaultConnectConfig): Promise<VaultSession> {
  const client = await callMCP(() => createMCPClient({
    ...config,
    transport: {
      ...config.transport,
      fetch: tracedFetch,
    },
  }));
  return sessionFromClient({
    tools: () => client.tools(),
    callTool: (args) => client.callTool(args),
    close: () => client.close(),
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
