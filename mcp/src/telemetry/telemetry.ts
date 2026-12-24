import {
  context,
  defaultTextMapGetter,
  diag,
  propagation,
  ROOT_CONTEXT,
  SpanStatusCode,
  trace,
  type Context,
  type Span,
} from "@opentelemetry/api";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { BatchSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import type { IncomingMessage } from "node:http";

const tracerName = "vault-guardian/mcp";
const endpointEnv = "OTEL_EXPORTER_OTLP_ENDPOINT";
const traceContextPropagator = new W3CTraceContextPropagator();

export function setupTelemetry(endpoint?: string): { shutdown(): Promise<void> } {
  // Match the Go error handler: exporter diagnostics must not leak unsafe error
  // details into logs.
  diag.disable();
  propagation.setGlobalPropagator(traceContextPropagator);

  const configuredEndpoint = (endpoint ?? process.env[endpointEnv])?.trim();
  const spanProcessors = configuredEndpoint
    ? [new BatchSpanProcessor({ exporter: new OTLPTraceExporter({ url: traceEndpoint(configuredEndpoint) }) })]
    : [];
  const provider = new TracerProvider({ spanProcessors });
  trace.setGlobalTracerProvider(provider);

  return { shutdown: () => provider.shutdown() };
}

export function requestContext(request: IncomingMessage): Context {
  // Extract only traceparent/tracestate. Deliberately do not use the global
  // propagator here, since it could also extract baggage.
  return traceContextPropagator.extract(ROOT_CONTEXT, request.headers, defaultTextMapGetter);
}

export function startServe(): Span {
  return trace.getTracer(tracerName).startSpan("mcp.serve");
}

export async function traceRefresh<T>(
  parent: Context | undefined,
  refresh: () => Promise<T>,
): Promise<T> {
  const span = trace.getTracer(tracerName).startSpan(
    "vault.refresh",
    {},
    parent ?? context.active(),
  );
  try {
    return await context.with(trace.setSpan(parent ?? context.active(), span), refresh);
  } catch (error) {
    // Never attach exception text, attributes, or events to a telemetry span.
    span.setStatus({ code: SpanStatusCode.ERROR, message: "Vault refresh failed" });
    throw error;
  } finally {
    span.end();
  }
}

export function recordCommunicationFailure(parent: Context): string {
  return recordFailure(parent, "mcp.session", "MCP communication failed");
}

export function recordToolFailure(parent: Context): string {
  return recordFailure(parent, "mcp.tool", "MCP tool failed");
}

function recordFailure(parent: Context, name: string, message: string): string {
  const span = trace.getTracer(tracerName).startSpan(name, {}, parent);
  span.setStatus({ code: SpanStatusCode.ERROR, message });
  const traceId = span.spanContext().traceId;
  span.end();
  return /^[0-9a-f]{32}$/.test(traceId) && !/^0+$/.test(traceId) ? traceId : "";
}

function traceEndpoint(endpoint: string): string {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error("telemetry: OTLP endpoint must be an absolute HTTP(S) URL");
  }

  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.hostname === "" ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error(
      "telemetry: OTLP endpoint must be an absolute HTTP(S) URL without credentials, query, or fragment",
    );
  }

  let path = url.pathname.replace(/\/+$/, "");
  if (!path.endsWith("/v1/traces")) path += "/v1/traces";
  url.pathname = path;
  return url.toString();
}
