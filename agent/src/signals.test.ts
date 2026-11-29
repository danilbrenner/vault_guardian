import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";

import { registerShutdownSignals } from "./signals.ts";

test("SIGINT and SIGTERM request a graceful shutdown and handlers can be removed", () => {
  const source = new EventEmitter();
  const shutdown = registerShutdownSignals(source);

  source.emit("SIGTERM");
  assert.equal(shutdown.signal.aborted, true);

  shutdown.remove();
  assert.equal(source.listenerCount("SIGINT"), 0);
  assert.equal(source.listenerCount("SIGTERM"), 0);
});
