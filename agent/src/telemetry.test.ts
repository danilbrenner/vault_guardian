import assert from "node:assert/strict";
import { test } from "node:test";

import { NodeSDK } from "@opentelemetry/sdk-node";
import { InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace";

import { withAgentSpan } from "./telemetry.ts";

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
