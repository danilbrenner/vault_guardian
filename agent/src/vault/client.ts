// Streamable HTTP client for the vault MCP server.
// This process has no Bitwarden credentials. Do not add a command handler here.

import type { ToolSet } from "ai";
import { createMCPClient } from "@ai-sdk/mcp";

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
  return sessionFromCaller({
    tools: () => client.tools(),
    callTool: (args) => client.callTool(args),
    close: () => client.close(),
  });
}
