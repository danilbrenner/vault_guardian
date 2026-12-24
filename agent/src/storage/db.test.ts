import assert from "node:assert/strict";
import { mkdirSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { agentDbPath, openDatabase, transaction } from "./db.ts";

test("database path and file permissions stay private", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "vault-guardian-db-permissions-"));
  try {
    const dataDir = path.join(dir, "data");
    mkdirSync(dataDir, { mode: 0o755 });
    const file = agentDbPath(dataDir);
    const db = openDatabase(file);
    try {
      assert.equal(statSync(dataDir).mode & 0o777, 0o700);
      assert.equal(statSync(file).mode & 0o777, 0o600);
    } finally {
      db.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("transactions roll back when their callback fails", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE values_table (value TEXT)");
  try {
    assert.throws(() => transaction(db, () => {
      db.prepare("INSERT INTO values_table VALUES ('temporary')").run();
      throw new Error("failed");
    }), /failed/);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM values_table").get()?.count, 0);
  } finally {
    db.close();
  }
});
