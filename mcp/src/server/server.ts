import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Context } from "@opentelemetry/api";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Protocol } from "@modelcontextprotocol/sdk/shared/protocol.js";
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from "@modelcontextprotocol/sdk/types.js";
import type { VaultCache } from "../cache/cache.ts";
import type { ImportantStore } from "../important/important-store.ts";
import { recordCommunicationFailure, requestContext } from "../telemetry/telemetry.ts";
import { vaultTools, type MasterPasswordReader, type ToolFailureLogger } from "./tools.ts";

export const mcpPath = "/mcp";

type ToolMethod = "tools/list" | "tools/call";
type SessionFailure = { status: number; trace_id?: string; method?: ToolMethod };
type RequestState = { parent: Context; signal: AbortSignal; earlyMethod?: ToolMethod };
type McpHttpServerOptions = {
  logSessionFailure?: (fields: SessionFailure) => void;
  logToolFailure?: ToolFailureLogger;
  readMasterPassword?: MasterPasswordReader;
};

export function createMcpHttpServer(
  cache: VaultCache,
  important: ImportantStore,
  {
    logSessionFailure = (fields) => console.error("mcp: communication failed", fields),
    logToolFailure = (fields) => console.error("mcp: tool failed", fields),
    readMasterPassword,
  }: McpHttpServerOptions = {},
) {
  const tools = vaultTools(cache, important, readMasterPassword);
  const sessions = new Map<string, StreamableHTTPServerTransport>();
  const requests = new AsyncLocalStorage<RequestState>();
  const shutdown = new AbortController();

  function createSession() {
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      onsessioninitialized: (id) => { sessions.set(id, transport); },
    });
    const mcp = new McpServer({
      name: "bw-mcp",
      title: "Vault Guardian",
      version: "0.1.0",
      description: "Local MCP server for Vault Guardian.",
    }, {
      instructions: "Vault Guardian reports metadata for a local Bitwarden vault. Tools return item id, name, folder, and age in days. They do not return passwords.",
    });
    const { server } = mcp;
    server.registerCapabilities({ tools: {} });
    let initialized = false;
    server.oninitialized = () => { initialized = true; };
    server.onclose = () => {
      if (transport.sessionId) sessions.delete(transport.sessionId);
    };

    function requireInitialized(method: ToolMethod) {
      if (initialized) return;
      const exchange = requests.getStore();
      if (exchange) exchange.earlyMethod = method;
      throw new McpError(ErrorCode.InvalidRequest, `method "${method}" is invalid during session initialization`);
    }

    server.setRequestHandler(ListToolsRequestSchema, () => {
      requireInitialized("tools/list");
      return { tools: tools.map(({ spec }) => spec) };
    });

    // The Go server publishes an array schema and structured array for get_duplicates.
    // Server's extra tools/call validator only accepts objects. The base SDK handler
    // still validates the request; tools.ts validates each result against its own schema.
    const setToolHandler: typeof server.setRequestHandler = Protocol.prototype.setRequestHandler.bind(server);
    setToolHandler(CallToolRequestSchema, (request, { signal }) => {
      requireInitialized("tools/call");
      const tool = tools.find(({ spec }) => spec.name === request.params.name);
      if (!tool) throw new McpError(ErrorCode.InvalidParams, "unknown tool");
      const exchange = requests.getStore()!;
      return tool.call(request.params.arguments ?? {}, {
        parent: exchange.parent,
        signal: AbortSignal.any([signal, exchange.signal, shutdown.signal]),
        logToolFailure,
      });
    });
    return { mcp, transport };
  }

  async function handle(request: IncomingMessage, response: ServerResponse) {
    if (request.url?.split("?", 1)[0] !== mcpPath) {
      response.writeHead(404).end();
      return;
    }
    const disconnected = new AbortController();
    const exchange: RequestState = { parent: requestContext(request), signal: disconnected.signal };
    response.once("close", () => {
      if (!response.writableFinished) disconnected.abort();
    });
    response.once("finish", () => {
      const { statusCode: status } = response;
      if (status < 400 && !exchange.earlyMethod) return;
      const traceId = recordCommunicationFailure(exchange.parent);
      const fields: SessionFailure = { status };
      if (traceId) fields.trace_id = traceId;
      if (exchange.earlyMethod) fields.method = exchange.earlyMethod;
      logSessionFailure(fields);
    });

    const sessionId = request.headers["mcp-session-id"];
    const existing = typeof sessionId === "string" ? sessions.get(sessionId) : undefined;
    if (sessionId && !existing) {
      response.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32001, message: "Session not found" },
      }));
      return;
    }

    if (existing) {
      await requests.run(exchange, () => existing.handleRequest(request, response));
      return;
    }

    const { mcp, transport } = createSession();
    try {
      await mcp.connect(transport);
      await requests.run(exchange, () => transport.handleRequest(request, response));
    } finally {
      if (!transport.sessionId || shutdown.signal.aborted) await transport.close();
    }
  }

  const http = createServer({ headersTimeout: 5_000, connectionsCheckingInterval: 1_000 }, (request, response) => {
    void handle(request, response).catch(() => {
      if (response.headersSent) response.destroy();
      else response.writeHead(500).end();
    });
  });

  async function close() {
    const closed = new Promise<void>((resolve, reject) => {
      http.close((error: NodeJS.ErrnoException | undefined) => {
        if (error && error.code !== "ERR_SERVER_NOT_RUNNING") reject(error);
        else resolve();
      });
    });
    shutdown.abort();
    const deadline = setTimeout(() => http.closeAllConnections(), 5_000);
    deadline.unref();
    try {
      const results = await Promise.allSettled([closed, ...Array.from(sessions.values(), (transport) => transport.close())]);
      const failure = results.find((result) => result.status === "rejected");
      if (failure) throw failure.reason;
    } finally {
      clearTimeout(deadline);
      await cache.waitForRefresh();
    }
  }

  return { http, close };
}
