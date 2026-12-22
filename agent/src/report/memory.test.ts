import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { agentDbPath, openDatabase } from "../storage/db.ts";
import { openReportMemory } from "./memory.ts";

test("report memory replaces the entire saved state and persists across restarts", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "vault-guardian-memory-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = agentDbPath(dir);
  const db = openDatabase(file, 42);
  try {
    const memory = openReportMemory(db, () => "2026-12-24T08:00:00.000Z");
    assert.deepEqual(memory.read(), { vulnerabilities: [] });
    memory.replace({ vulnerabilities: ["old", "removed"] });
    memory.replace({ vulnerabilities: ["new"] });
    assert.throws(() => memory.replace({ vulnerabilities: ["bad", "bad"] }));
    const row = db.prepare("SELECT key, value, updated_at FROM report_memory").get();
    assert.deepEqual({ ...row }, {
      key: "state",
      value: '{"vulnerabilities":["new"]}',
      updated_at: "2026-12-24T08:00:00.000Z",
    });
  } finally {
    db.close();
  }

  const reopened = openDatabase(file, 42);
  try {
    const memory = openReportMemory(reopened);
    assert.deepEqual(memory.read(), { vulnerabilities: ["new"] });
    reopened.exec("UPDATE report_memory SET is_deleted = 1 WHERE key = 'state'");
    assert.deepEqual(memory.read(), { vulnerabilities: [] });
    memory.replace({ vulnerabilities: ["current"] });
    assert.deepEqual(memory.read(), { vulnerabilities: ["current"] });
  } finally {
    reopened.close();
  }
});
