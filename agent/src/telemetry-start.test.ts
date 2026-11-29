import assert from "node:assert/strict";
import { test } from "node:test";

import { shutdownAgentTelemetry, startAgentTelemetry } from "./telemetry.ts";

test("agent telemetry starts without an exporter when the endpoint is unset", async () => {
  const sdk = startAgentTelemetry({});
  await shutdownAgentTelemetry(sdk);
  assert.equal(typeof sdk.shutdown, "function");
});

test("agent telemetry rejects an invalid endpoint without logging it", () => {
  assert.throws(
    () => startAgentTelemetry({ OTEL_EXPORTER_OTLP_ENDPOINT: "https://user:password@host/trace?token=secret" }),
    /without credentials/,
  );
});
