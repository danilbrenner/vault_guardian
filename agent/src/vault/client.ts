// Streamable HTTP client for the vault MCP server.
// This process has no Bitwarden credentials. Do not add a command handler here.

import type { ToolSet } from "ai";
import { createMCPClient } from "@ai-sdk/mcp";

import { recordMCPSessionDead, type DeadSessionKind } from "../telemetry.ts";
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
    tools: () => noteDeadSession(async () => noteToolExecutors(await client.tools())),
    callTool: (args) => noteDeadSession(() => client.callTool(args)),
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
  const client = await createMCPClient(config);
  return sessionFromClient({
    tools: () => client.tools(),
    callTool: (args) => client.callTool(args),
    close: () => client.close(),
  });
}

async function noteDeadSession<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    const kind = deadSessionKind(err) ?? deadSessionKind(causeOf(err));
    if (kind) recordMCPSessionDead(kind);
    throw err;
  }
}

function noteToolExecutors(tools: ToolSet): ToolSet {
  const noted: ToolSet = { ...tools };
  for (const [name, tool] of Object.entries(tools)) {
    if (!tool?.execute) continue;
    const execute = tool.execute;
    noted[name] = {
      ...tool,
      execute: (input, options) => noteDeadSession(() => execute(input, options)),
    };
  }
  return noted;
}

function deadSessionKind(err: unknown): DeadSessionKind | null {
  if (err == null) return null;
  const message = err instanceof Error ? err.message : "";
  if (message.includes("invalid during session initialization")) return "uninitialized";
  if (statusOf(err) === 404 || message.includes("session not found") || message.includes("session expired")) {
    return "missing";
  }
  return null;
}

function causeOf(err: unknown): unknown {
  if (typeof err !== "object" || err === null || !("cause" in err)) return undefined;
  return err.cause;
}

function statusOf(err: unknown): number | undefined {
  if (typeof err !== "object" || err === null || !("statusCode" in err)) return undefined;
  return typeof err.statusCode === "number" ? err.statusCode : undefined;
}
