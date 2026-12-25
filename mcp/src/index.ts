import path from "node:path";
import { SpanStatusCode } from "@opentelemetry/api";
import { bitwardenCli } from "./bw/cli.ts";
import { execRunner } from "./bw/runner.ts";
import { VaultCache } from "./cache/cache.ts";
import { ImportantStore } from "./important/important-store.ts";
import { fileSource } from "./secrets/secrets.ts";
import { createMasterPasswordScheduler } from "./master-password/scheduler.ts";
import { createMcpHttpServer, mcpPath } from "./server/server.ts";
import { markSpanFailed, setupTelemetry, startServe, startStartup } from "./telemetry/telemetry.ts";

function listenAddress(address: string) {
  const match = /^(?:(?:\[([^\]]+)\]|([^:]*)):)?(\d+)$/.exec(address);
  if (!match || Number(match[3]) > 65_535) throw new Error("invalid MCP listen address");
  return { host: match[1] || match[2] || undefined, port: Number(match[3]) };
}

async function run() {
  const address = listenAddress(process.env.MCP_ADDR || ":8080");
  const telemetry = setupTelemetry();
  const span = startServe();
  const startupSpan = startStartup();
  let startupComplete = false;
  const cli = bitwardenCli(execRunner(), process.env.BW_DATA_DIR || "/var/lib/bw");
  const secretsDir = process.env.BW_SECRETS_DIR || "/run/secrets";
  const secrets = fileSource(secretsDir);
  const cache = new VaultCache(cli, secrets);
  const stop = new AbortController();
  let masterPassword: ReturnType<typeof createMasterPasswordScheduler> | undefined;
  const onSignal = () => {
    masterPassword?.stop();
    stop.abort();
  };
  let important: ImportantStore | undefined;

  try {
    const mcpDir = process.env.BW_MCP_DIR || "/var/lib/bw-mcp";
    const databasePath = path.join(mcpDir, "bw-mcp.db");
    important = new ImportantStore(databasePath);
    masterPassword = createMasterPasswordScheduler({
      secretsDir,
      databasePath,
      loadPassword: secrets.loadMasterPassword,
    });
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
    masterPassword.start();
    if (stop.signal.aborted) return;
    const { http, close } = createMcpHttpServer(cache, important, {
      readMasterPassword: masterPassword.readCurrent,
    });
    await new Promise<void>((resolve, reject) => {
      http.once("error", reject);
      stop.signal.addEventListener("abort", () => { void close().then(resolve, reject); }, { once: true });
      http.listen(address, () => {
        startupComplete = true;
        startupSpan.end();
        console.info("MCP server listening", { endpoint: mcpPath });
      });
    });
  } catch (error) {
    markSpanFailed(startupSpan, "MCP startup failed");
    span.setStatus({ code: SpanStatusCode.ERROR, message: "MCP serve failed" });
    throw error;
  } finally {
    if (!startupComplete) startupSpan.end();
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    masterPassword?.stop();
    masterPassword?.close();
    span.end();
    await telemetry.shutdown().catch(() => console.warn("telemetry shutdown failed"));
    important?.close();
  }
}

try {
  await run();
} catch (error) {
  console.error("bw-mcp: server failed:", error);
  process.exitCode = 1;
}
