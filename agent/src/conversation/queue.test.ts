import assert from "node:assert/strict";
import { test } from "node:test";

import { SerialQueue } from "./queue.ts";

test("a rejected task does not stall later queued work", async () => {
  const queue = new SerialQueue();
  let startFirst!: () => void;
  let releaseFirst!: () => void;
  const firstStarted = new Promise<void>((resolve) => {
    startFirst = resolve;
  });
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const first = queue.enqueue(async () => {
    startFirst();
    await firstGate;
    throw new Error("first failed");
  });

  await firstStarted;
  let secondStarted = false;
  const second = queue.enqueue(async () => {
    secondStarted = true;
    return "second completed";
  });

  assert.equal(secondStarted, false);
  releaseFirst();
  await assert.rejects(first, /first failed/);
  assert.equal(await second, "second completed");
  assert.equal(secondStarted, true);
});
