// OpenTelemetry setup and static-name spans. Span attributes are intentionally
// omitted so prompts, completions, vault values, and credentials stay private.

import { diag, SpanStatusCode, trace } from "@opentelemetry/api";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { NodeSDK } from "@opentelemetry/sdk-node";
import { BatchSpanProcessor } from "@opentelemetry/sdk-trace";
import { OpenTelemetry } from "@ai-sdk/otel";
import { registerTelemetry } from "ai";

export type AgentSpanName = "agent.reply";

export type DeadSessionKind = "uninitialized" | "missing";

export function startAgentTelemetry(env: NodeJS.ProcessEnv = process.env): NodeSDK {
  diag.disable();
  const endpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
  const spanProcessors = endpoint
    ? [new BatchSpanProcessor({ exporter: new OTLPTraceExporter({ url: tracesURL(endpoint) }) })]
    : [];
  const sdk = new NodeSDK({
    autoDetectResources: false,
    resourceDetectors: [],
    serviceName: "vault-guardian-agent",
    spanProcessors,
  });
  sdk.start();
  registerTelemetry(new OpenTelemetry({
    agentSpanName: () => "agent.generate",
  }));
  return sdk;
}

export async function withAgentSpan<T>(
  name: AgentSpanName,
  operation: () => Promise<T>,
): Promise<T> {
  const tracer = trace.getTracer("vault-guardian/agent");
  return tracer.startActiveSpan(name, async (span) => {
    try {
      return await operation();
    } catch (err) {
      span.setStatus({ code: SpanStatusCode.ERROR });
      throw err;
    } finally {
      span.end();
    }
  });
}

export function recordMCPSessionDead(kind: DeadSessionKind): void {
  console.error(`agent: MCP session dead (${kind})`);
  const span = trace.getTracer("vault-guardian/agent").startSpan("agent.mcp");
  span.setStatus({ code: SpanStatusCode.ERROR, message: "MCP session dead" });
  span.end();
}

export async function shutdownAgentTelemetry(sdk: NodeSDK): Promise<void> {
  try {
    await sdk.shutdown();
  } catch {
    console.error("telemetry: shutdown failed");
  }
}

function tracesURL(endpoint: string): string {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error("OTEL_EXPORTER_OTLP_ENDPOINT must be an absolute HTTP(S) URL");
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error("OTEL_EXPORTER_OTLP_ENDPOINT must be an absolute HTTP(S) URL without credentials, query, or fragment");
  }
  let path = url.pathname.replace(/\/+$/, "");
  if (!path.endsWith("/v1/traces")) path += "/v1/traces";
  url.pathname = path;
  return url.toString();
}
