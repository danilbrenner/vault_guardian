import assert from "node:assert/strict";
import { test } from "node:test";

import { trace } from "@opentelemetry/api";
import { NodeSDK } from "@opentelemetry/sdk-node";
import { InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace";

import { recordMCPCommunicationFailure, withAgentSpan } from "./telemetry.ts";

test("agent spans use static names and contain no secret-bearing attributes", async () => {
  const exporter = new InMemorySpanExporter();
  const sdk = new NodeSDK({
    autoDetectResources: false,
    resourceDetectors: [],
    serviceName: "vault-guardian-agent-test",
    spanProcessors: [new SimpleSpanProcessor({ exporter })],
  });
  sdk.start();
  try {
    const prompt = "private vault prompt";
    const completion = "private vault completion";
    assert.equal(await withAgentSpan("agent.reply", async () => completion), completion);

    const spans = exporter.getFinishedSpans();
    assert.equal(spans.length, 1);
    assert.equal(spans[0]?.name, "agent.reply");
    assert.deepEqual(spans[0]?.attributes, {});
    assert.deepEqual(spans[0]?.events, []);
    const recorded = JSON.stringify(spans.map((span) => ({
      name: span.name,
      attributes: span.attributes,
      events: span.events,
      links: span.links,
      resource: span.resource.attributes,
    })));
    assert.equal(recorded.includes(prompt), false);
    assert.equal(recorded.includes(completion), false);
  } finally {
    await sdk.shutdown();
  }
});

test("an MCP communication failure span has a static name and no content", async () => {
  const exporter = new InMemorySpanExporter();
  const sdk = new NodeSDK({
    autoDetectResources: false,
    resourceDetectors: [],
    serviceName: "vault-guardian-agent-test",
    spanProcessors: [new SimpleSpanProcessor({ exporter })],
  });
  trace.disable();
  sdk.start();
  const secret = "session-secret-value";
  const errors: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
  try {
    recordMCPCommunicationFailure({
      name: "MCPClientError secret",
      status: 404,
      rpc: -32603,
      syscall: "ECONNREFUSED",
    });
    const spans = exporter.getFinishedSpans();
    assert.equal(spans.length, 1);
    assert.equal(spans[0]?.name, "agent.mcp");
    assert.equal(spans[0]?.status.code, 2);
    assert.equal(spans[0]?.status.message, "MCP communication failed");
    assert.deepEqual(spans[0]?.attributes, {});
    assert.deepEqual(spans[0]?.events, []);
    const recorded = JSON.stringify({
      name: spans[0]?.name,
      status: spans[0]?.status,
      attributes: spans[0]?.attributes,
      events: spans[0]?.events,
    }) + errors.join("\n");
    assert.equal(recorded.includes(secret), false);
    assert.equal(errors[0]?.includes("name="), false);
    assert.match(errors[0] ?? "", /^agent: MCP communication failed trace_id=[0-9a-f]{32} status=404 rpc=-32603 syscall=ECONNREFUSED$/);
    assert.equal(errors[0]?.includes(spans[0]?.spanContext().traceId ?? "missing"), true);
  } finally {
    console.error = original;
    await sdk.shutdown();
    trace.disable();
  }
});
