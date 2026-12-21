// OpenTelemetry setup and static-name application spans. AI SDK exception
// details are scrubbed at the OTLP export boundary.

import {
  context,
  createContextKey,
  diag,
  SpanStatusCode,
  trace,
  type Span,
} from "@opentelemetry/api";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { NodeSDK } from "@opentelemetry/sdk-node";
import { BatchSpanProcessor, type ReadableSpan } from "@opentelemetry/sdk-trace";
import { OpenTelemetry, type EnrichSpan } from "@ai-sdk/otel";
import { registerTelemetry } from "ai";

export type AgentSpanName = "agent.reply";
export type PromptObservation = { name: string; version: number };

const promptObservationKey = createContextKey("vault-guardian.langfuse-prompt-observation");

export function startAgentTelemetry(env: NodeJS.ProcessEnv = process.env): NodeSDK {
  diag.disable();
  const endpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
  const spanProcessors = endpoint
    ? [new BatchSpanProcessor({ exporter: new ContentSafeOTLPTraceExporter({ url: tracesURL(endpoint) }) })]
    : [];
  const sdk = new NodeSDK({
    autoDetectResources: false,
    resourceDetectors: [],
    serviceName: "vault-guardian-agent",
    spanProcessors,
  });
  sdk.start();
  registerTelemetry(createAgentOpenTelemetry());
  return sdk;
}

export function createAgentOpenTelemetry(): OpenTelemetry {
  return new OpenTelemetry({
    agentSpanName: () => "agent.generate",
    enrichSpan: enrichPromptSpan,
  });
}

export function withPromptObservation<T>(
  prompt: PromptObservation | undefined,
  operation: () => T,
): T {
  const active = context.active();
  const enriched = prompt
    ? active.setValue(promptObservationKey, prompt)
    : active.deleteValue(promptObservationKey);
  return context.with(enriched, operation);
}

function enrichPromptSpan({
  spanType,
  operationId,
}: Parameters<EnrichSpan>[0]): ReturnType<EnrichSpan> {
  if (spanType !== "operation" || operationId !== "ai.generateText") return undefined;
  const prompt: unknown = context.active().getValue(promptObservationKey);
  if (!isPromptObservation(prompt)) return undefined;
  return {
    "langfuse.observation.type": "generation",
    "langfuse.observation.prompt.name": prompt.name,
    "langfuse.observation.prompt.version": prompt.version,
  };
}

function isPromptObservation(value: unknown): value is PromptObservation {
  return typeof value === "object"
    && value !== null
    && "name" in value
    && typeof value.name === "string"
    && "version" in value
    && Number.isSafeInteger(value.version)
    && (value.version as number) > 0;
}

class ContentSafeOTLPTraceExporter extends OTLPTraceExporter {
  override export(
    spans: ReadableSpan[],
    resultCallback: Parameters<OTLPTraceExporter["export"]>[1],
  ): void {
    super.export(spans.map(sanitizeAIReadableSpan), resultCallback);
  }
}

export function sanitizeAIReadableSpan(span: ReadableSpan): ReadableSpan {
  if (span.instrumentationScope.name !== "gen_ai") return span;
  return new Proxy(span, {
    get(target, property) {
      if (property === "events") {
        return target.events.filter((event) => event.name !== "exception");
      }
      if (property === "status") {
        return { code: target.status.code };
      }
      return Reflect.get(target, property, target);
    },
  });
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

export type MCPFailureFields = {
  name?: string;
  status?: number;
  rpc?: number;
  syscall?: string;
};

const failureNames = new Set(["MCPClientError", "TypeError", "AggregateError"]);
const syscallCodes = new Set([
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

export function recordMCPCommunicationFailure(fields: MCPFailureFields = {}): void {
  const active = trace.getActiveSpan();
  const span = active ?? trace.getTracer("vault-guardian/agent").startSpan("agent.mcp");
  span.setStatus({ code: SpanStatusCode.ERROR, message: "MCP communication failed" });
  console.error(formatMCPFailure(traceIdOf(span), fields));
  if (!active) span.end();
}

export function traceparent(): string | undefined {
  const span = trace.getActiveSpan();
  const ctx = span?.spanContext();
  if (!ctx || !trace.isSpanContextValid(ctx)) return undefined;
  const flags = (ctx.traceFlags & 0x1) === 1 ? "01" : "00";
  return `00-${ctx.traceId}-${ctx.spanId}-${flags}`;
}

function traceIdOf(span: Span): string | undefined {
  const traceId = span.spanContext().traceId;
  if (!/^[0-9a-f]{32}$/.test(traceId) || /^0+$/.test(traceId)) return undefined;
  return traceId;
}

function formatMCPFailure(traceId: string | undefined, fields: MCPFailureFields): string {
  const parts = ["agent: MCP communication failed"];
  if (traceId) parts.push(`trace_id=${traceId}`);
  const name = fields.name !== undefined && failureNames.has(fields.name) ? fields.name : undefined;
  if (name) parts.push(`name=${name}`);
  if (isHttpStatus(fields.status)) parts.push(`status=${fields.status}`);
  if (isRpcCode(fields.rpc)) parts.push(`rpc=${fields.rpc}`);
  if (fields.syscall !== undefined && syscallCodes.has(fields.syscall)) parts.push(`syscall=${fields.syscall}`);
  return parts.join(" ");
}

function isHttpStatus(status: number | undefined): status is number {
  return typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599;
}

function isRpcCode(code: number | undefined): code is number {
  return typeof code === "number" && Number.isInteger(code) && code >= -32768 && code <= 32767;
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
