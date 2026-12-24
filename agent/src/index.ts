// Process entry. Starts telemetry, then runs the agent until SIGINT or SIGTERM.
// The graph is built in app.ts. Do not wire collaborators here.

import path from "node:path";
import { pathToFileURL } from "node:url";

import { main } from "./app.ts";
import { agentDataDir } from "./env.ts";
import { registerShutdownSignals } from "./signals.ts";
import { shutdownAgentTelemetry, startAgentTelemetry } from "./telemetry.ts";

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(path.resolve(entry)).href;
}

if (isDirectRun()) {
  const shutdown = registerShutdownSignals();
  try {
    const telemetry = startAgentTelemetry();
    main(agentDataDir(process.env), process.env, { shutdownSignal: shutdown.signal })
      .catch((err: unknown) => {
        const kind = err instanceof Error ? "Error" : "UnknownError";
        console.error(`agent: startup failed (${kind})`);
        process.exitCode = 1;
      })
      .finally(async () => {
        await shutdownAgentTelemetry(telemetry);
        shutdown.remove();
      });
  } catch {
    console.error("agent: telemetry setup failed");
    shutdown.remove();
    process.exitCode = 1;
  }
}
