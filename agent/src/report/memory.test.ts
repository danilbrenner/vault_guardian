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
  const db = openDatabase(file);
  try {
    const memory = openReportMemory(db, 42, () => "2026-12-24T08:00:00.000Z");
    assert.deepEqual(memory.read(), { vulnerabilities: [] });
    memory.replace({ vulnerabilities: ["old", "removed"] });
    memory.replace({ vulnerabilities: ["new"] });
    assert.throws(() => memory.replace({ vulnerabilities: ["bad", "bad"] }));
    const row = db.prepare("SELECT key, value, updated_at FROM report_memory").get();
    assert.deepEqual({ ...row }, {
      key: "chat:42",
      value: '{"vulnerabilities":["new"]}',
      updated_at: "2026-12-24T08:00:00.000Z",
    });
    openReportMemory(db, -100).replace({ vulnerabilities: ["other-chat"] });
    assert.deepEqual(memory.read(), { vulnerabilities: ["new"] });
  } finally {
    db.close();
  }

  const reopened = openDatabase(file);
  try {
    assert.deepEqual(openReportMemory(reopened, 42).read(), { vulnerabilities: ["new"] });
    assert.deepEqual(openReportMemory(reopened, -100).read(), { vulnerabilities: ["other-chat"] });
    assert.deepEqual(openReportMemory(reopened, 7).read(), { vulnerabilities: [] });
  } finally {
    reopened.close();
  }
});

test("an unscoped report row is used only when this chat owns it", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "vault-guardian-memory-unscoped-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = agentDbPath(dir);
  const db = openDatabase(file);
  try {
    db.prepare(`
      INSERT INTO report_memory (key, value, updated_at)
      VALUES ('state', ?, '2026-12-01T00:00:00.000Z')
    `).run('{"vulnerabilities":["owned"]}');
    assert.deepEqual(openReportMemory(db, 42).read(), { vulnerabilities: [] });
    assert.equal(db.prepare("SELECT key FROM report_memory WHERE key = 'state'").get()?.key, "state");

    db.prepare(`
      INSERT INTO messages (chat_id, message_id, reply_to_id, role, message, received_at, processing_status, draft)
      VALUES (42, 1, NULL, 'user', 'hello', '2026-12-01T00:00:00.000Z', NULL, NULL)
    `).run();
    assert.deepEqual(openReportMemory(db, 7).read(), { vulnerabilities: [] });
    assert.equal(db.prepare("SELECT value FROM report_memory WHERE key = 'state'").get()?.value, '{"vulnerabilities":["owned"]}');

    const owner = openReportMemory(db, 42);
    assert.deepEqual(owner.read(), { vulnerabilities: ["owned"] });
    assert.equal(db.prepare("SELECT key FROM report_memory WHERE key = 'state'").get(), undefined);
    assert.equal(
      db.prepare("SELECT updated_at FROM report_memory WHERE key = 'chat:42'").get()?.updated_at,
      "2026-12-01T00:00:00.000Z",
    );
    assert.deepEqual(openReportMemory(db, 7).read(), { vulnerabilities: [] });
  } finally {
    db.close();
  }

  const shared = openDatabase(path.join(dir, "shared.db"));
  try {
    shared.prepare(`
      INSERT INTO report_memory (key, value, updated_at)
      VALUES ('state', '{"vulnerabilities":["shared"]}', '2026-12-01T00:00:00.000Z')
    `).run();
    shared.prepare(`
      INSERT INTO messages (chat_id, message_id, role, message, received_at)
      VALUES (42, 1, 'user', 'one', '2026-12-01T00:00:00.000Z'),
             (7, 1, 'user', 'two', '2026-12-01T00:00:00.000Z')
    `).run();
    assert.deepEqual(openReportMemory(shared, 42).read(), { vulnerabilities: [] });
    assert.deepEqual(openReportMemory(shared, 7).read(), { vulnerabilities: [] });
    assert.equal(shared.prepare("SELECT key FROM report_memory WHERE key = 'state'").get()?.key, "state");
  } finally {
    shared.close();
  }
});
