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

export function startStartup(): Span {
  return trace.getTracer(tracerName).startSpan("mcp.startup");
}

export function startRequest(parent: Context): Span {
  return trace.getTracer(tracerName).startSpan("mcp.request", {}, parent);
}

export function requestSpanContext(parent: Context, span: Span): Context {
  return trace.setSpan(parent, span);
}

export function startTool(parent: Context, name: string): Span {
  return trace.getTracer(tracerName).startSpan(
    "mcp.tool",
    { attributes: { "mcp.tool.name": name } },
    parent,
  );
}

export async function traceRPC<T>(
  parent: Context,
  method: "tools/list" | "tools/call",
  operation: (child: Context) => T | Promise<T>,
): Promise<T> {
  const span = trace.getTracer(tracerName).startSpan(
    "mcp.rpc",
    { attributes: { "mcp.rpc.method": method } },
    parent,
  );
  try {
    return await operation(requestSpanContext(parent, span));
  } catch (error) {
    markSpanFailed(span, "MCP RPC failed");
    throw error;
  } finally {
    span.end();
  }
}

export async function traceUnknownRPC<T>(
  parent: Context,
  operation: () => T | Promise<T>,
): Promise<T> {
  const span = trace.getTracer(tracerName).startSpan(
    "mcp.rpc",
    { attributes: { "mcp.rpc.method": "unknown" } },
    parent,
  );
  try {
    return await operation();
  } catch (error) {
    markSpanFailed(span, "MCP RPC failed");
    throw error;
  } finally {
    span.end();
  }
}

export function traceMasterPasswordCheck<T extends "success" | "error" | "unconfigured">(
  initial: boolean,
  check: () => T,
): T {
  const span = trace.getTracer(tracerName).startSpan("mcp.master_password.check", {
    attributes: { "mcp.master_password.initial": initial },
  });
  try {
    const result = check();
    span.setAttribute("mcp.master_password.result", result);
    if (result === "error") {
      span.setStatus({ code: SpanStatusCode.ERROR, message: "Master password check failed" });
    }
    return result;
  } catch (error) {
    span.setStatus({ code: SpanStatusCode.ERROR, message: "Master password check failed" });
    throw error;
  } finally {
    span.end();
  }
}

export function markSpanFailed(span: Span, message: string): void {
  span.setStatus({ code: SpanStatusCode.ERROR, message });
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

export function recordCommunicationFailure(parent: Context, recordedSpan?: Span): string {
  return recordedSpan
    ? validTraceId(recordedSpan)
    : recordFailure(parent, "mcp.session", "MCP communication failed");
}

export function recordProtocolFailure(parent: Context): string {
  return recordFailure(parent, "mcp.protocol", "MCP protocol failed");
}

export function recordToolFailure(parent: Context, recordedSpan?: Span): string {
  return recordedSpan
    ? validTraceId(recordedSpan)
    : recordFailure(parent, "mcp.tool", "MCP tool failed");
}

function recordFailure(parent: Context, name: string, message: string): string {
  const span = trace.getTracer(tracerName).startSpan(name, {}, parent);
  span.setStatus({ code: SpanStatusCode.ERROR, message });
  const traceId = validTraceId(span);
  span.end();
  return traceId;
}

function validTraceId(span: Span): string {
  const traceId = span.spanContext().traceId;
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
