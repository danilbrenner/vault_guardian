// Streamable HTTP client for the vault MCP server.
// This process has no Bitwarden credentials. Do not add a command handler here.

import type { ToolSet } from "ai";
import { createMCPClient } from "@ai-sdk/mcp";

export type VaultSession = {
  tools: () => Promise<ToolSet>;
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

async function connectStreamableHttp(config: VaultConnectConfig): Promise<VaultSession> {
  const client = await createMCPClient(config);
  return {
    tools: async () => client.tools(),
    close: () => client.close(),
  };
}
