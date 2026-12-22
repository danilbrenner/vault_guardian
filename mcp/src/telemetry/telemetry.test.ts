import assert from "node:assert/strict";
import { test } from "node:test";
import type { IncomingMessage } from "node:http";

import { context, propagation, trace } from "@opentelemetry/api";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from "@opentelemetry/sdk-trace";

import {
  recordCommunicationFailure,
  requestContext,
  setupTelemetry,
  startServe,
  traceRefresh,
} from "./telemetry.ts";

test("MCP telemetry uses static, content-free spans and extracts trace context only", async () => {
  const exporter = new InMemorySpanExporter();
  trace.disable();
  const provider = new TracerProvider({
    spanProcessors: [new SimpleSpanProcessor({ exporter })],
  });
  trace.setGlobalTracerProvider(provider);

  const propagatedTraceId = "0123456789abcdef0123456789abcdef";
  const request = {
    headers: {
      traceparent: `00-${propagatedTraceId}-0123456789abcdef-01`,
      baggage: "user.id=private-user",
    },
  } as unknown as IncomingMessage;
  const activeWithBaggage = propagation.setBaggage(
    context.active(),
    propagation.createBaggage({ "active.secret": { value: "private-baggage" } }),
  );
  const parent = context.with(activeWithBaggage, () => requestContext(request));

  assert.equal(trace.getSpanContext(parent)?.traceId, propagatedTraceId);
  assert.equal(propagation.getBaggage(parent), undefined);

  const serve = startServe();
  serve.end();

  const secret = "private vault value";
  await assert.rejects(
    traceRefresh(parent, async () => {
      throw new Error(secret);
    }),
    (error: unknown) => error instanceof Error && error.message === secret,
  );

  assert.equal(recordCommunicationFailure(parent), propagatedTraceId);

  const spans = exporter.getFinishedSpans();
  assert.deepEqual(spans.map((span) => span.name), ["mcp.serve", "vault.refresh", "mcp.session"]);
  assert.equal(spans[1]?.status.message, "Vault refresh failed");
  assert.equal(spans[2]?.status.message, "MCP communication failed");
  for (const span of spans) {
    assert.deepEqual(span.attributes, {});
    assert.deepEqual(span.events, []);
  }
  const recorded = JSON.stringify(spans.map(({ name, status, attributes, events }) => ({
    name,
    status,
    attributes,
    events,
  })));
  assert.equal(recorded.includes(secret), false);

  await provider.shutdown();
  trace.disable();
});

test("telemetry setup validates the OTLP endpoint and supports a propagated ID without an exporter", async () => {
  assert.throws(
    () => setupTelemetry("https://user:secret@collector.example/otlp"),
    /without credentials, query, or fragment/,
  );
  assert.throws(
    () => setupTelemetry("https://collector.example/otlp?token=secret"),
    /without credentials, query, or fragment/,
  );
  assert.throws(
    () => setupTelemetry("file:///var/traces"),
    /absolute HTTP\(S\) URL/,
  );

  const telemetry = setupTelemetry("");
  const propagatedTraceId = "fedcba9876543210fedcba9876543210";
  const parent = requestContext({
    headers: {
      traceparent: `00-${propagatedTraceId}-0123456789abcdef-00`,
    },
  } as unknown as IncomingMessage);
  assert.equal(recordCommunicationFailure(parent), propagatedTraceId);
  await telemetry.shutdown();
});

test("communication failure returns an empty trace ID when no context is available", () => {
  trace.disable();
  assert.equal(recordCommunicationFailure(context.active()), "");
});
