import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { ImportantStore } from "../important/important-store.ts";
import type { MasterPasswordMeasurement } from "../model/model.ts";
import { MasterPasswordStore } from "./store.ts";

const measurement: MasterPasswordMeasurement = {
  length: 14,
  entropy: 42.5,
  strength: "Strong",
};

test("records initial and unchanged successes, measuring only on a changed HMAC", () => {
  const store = new MasterPasswordStore(":memory:");
  try {
    let measurements = 0;
    store.recordSuccess(hmac("a"), "2026-12-01T10:00:00.000Z", () => {
      measurements++;
      return measurement;
    });
    assert.deepEqual(store.readCurrent(), {
      snapshot: {
        observed_at: "2026-12-01T10:00:00.000Z",
        length: 14,
        entropy: 42.5,
        strength: "Strong",
        previously_used: false,
      },
      last_checked_at: "2026-12-01T10:00:00.000Z",
      check_status: "ok",
    });

    store.recordError();
    store.recordSuccess(hmac("a"), "2026-12-02T10:00:00.000Z", () => {
      measurements++;
      return measurement;
    });

    assert.equal(measurements, 1);
    assert.deepEqual(store.readCurrent(), {
      snapshot: {
        observed_at: "2026-12-01T10:00:00.000Z",
        length: 14,
        entropy: 42.5,
        strength: "Strong",
        previously_used: false,
      },
      last_checked_at: "2026-12-02T10:00:00.000Z",
      check_status: "ok",
    });

    assert.throws(() => store.recordSuccess(hmac("a"), "not-a-utc-date", () => {
      measurements++;
      return measurement;
    }));
    assert.equal(measurements, 1);
    assert.equal(store.readCurrent()?.last_checked_at, "2026-12-02T10:00:00.000Z");
  } finally {
    store.close();
  }
});

test("creates a fresh snapshot on A → B → A and marks the return as previously used", () => {
  const store = new MasterPasswordStore(":memory:");
  try {
    store.recordSuccess(hmac("a"), "2026-12-01T10:00:00.000Z", () => measurement);
    store.recordSuccess(hmac("b"), "2026-12-02T10:00:00.000Z", () => measurement);
    store.recordSuccess(hmac("a"), "2026-12-03T10:00:00.000Z", () => measurement);

    assert.deepEqual(store.readCurrent(), {
      snapshot: {
        observed_at: "2026-12-03T10:00:00.000Z",
        length: 14,
        entropy: 42.5,
        strength: "Strong",
        previously_used: true,
      },
      last_checked_at: "2026-12-03T10:00:00.000Z",
      check_status: "ok",
    });
  } finally {
    store.close();
  }
});

test("compares the entire HMAC and treats a changed key's HMAC as a new observation", () => {
  const store = new MasterPasswordStore(":memory:");
  try {
    const first = `${"a".repeat(63)}a`;
    const second = `${"a".repeat(63)}b`;
    store.recordSuccess(first, "2026-12-01T10:00:00.000Z", () => measurement);

    let measurements = 0;
    store.recordSuccess(second, "2026-12-02T10:00:00.000Z", () => {
      measurements++;
      return measurement;
    });

    assert.equal(measurements, 1);
    assert.deepEqual(store.readCurrent()?.snapshot, {
      observed_at: "2026-12-02T10:00:00.000Z",
      length: 14,
      entropy: 42.5,
      strength: "Strong",
      previously_used: false,
    });
  } finally {
    store.close();
  }
});

test("keeps a failed check's status while retaining the last successful time and snapshot", () => {
  const store = new MasterPasswordStore(":memory:");
  try {
    assert.equal(store.readCurrent(), undefined);
    store.recordError();
    assert.equal(store.readCurrent(), undefined);

    store.recordSuccess(hmac("a"), "2026-12-01T10:00:00.000Z", () => measurement);
    store.recordError();

    assert.deepEqual(store.readCurrent(), {
      snapshot: {
        observed_at: "2026-12-01T10:00:00.000Z",
        length: 14,
        entropy: 42.5,
        strength: "Strong",
        previously_used: false,
      },
      last_checked_at: "2026-12-01T10:00:00.000Z",
      check_status: "error",
    });
  } finally {
    store.close();
  }
});

test("persists snapshots across restarts without disturbing important-item rows", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "master-password-store-"));
  const dbPath = path.join(dir, "nested", "bw-mcp.db");
  try {
    const important = new ImportantStore(dbPath);
    const store = new MasterPasswordStore(dbPath);
    try {
      important.add("item-1", "preserve this");
      store.recordSuccess(hmac("a"), "2026-12-01T10:00:00.000Z", () => measurement);
      store.recordSuccess(hmac("b"), "2026-12-02T10:00:00.000Z", () => measurement);
    } finally {
      store.close();
      important.close();
    }

    const reopenedImportant = new ImportantStore(dbPath);
    const reopenedStore = new MasterPasswordStore(dbPath);
    try {
      assert.deepEqual(reopenedImportant.list(), [{ id: "item-1", note: "preserve this" }]);
      assert.deepEqual(reopenedStore.readCurrent(), {
        snapshot: {
          observed_at: "2026-12-02T10:00:00.000Z",
          length: 14,
          entropy: 42.5,
          strength: "Strong",
          previously_used: false,
        },
        last_checked_at: "2026-12-02T10:00:00.000Z",
        check_status: "ok",
      });
    } finally {
      reopenedStore.close();
      reopenedImportant.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rolls back a snapshot when the atomic successful-check update fails", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "master-password-atomic-"));
  const dbPath = path.join(dir, "history.db");
  const store = new MasterPasswordStore(dbPath);
  const otherConnection = new DatabaseSync(dbPath);
  try {
    store.recordSuccess(hmac("a"), "2026-12-01T10:00:00.000Z", () => measurement);
    store.recordError();
    otherConnection.exec(`
      CREATE TRIGGER reject_successful_check_update
      BEFORE UPDATE OF check_status ON master_password_check
      BEGIN
        SELECT RAISE(ABORT, 'reject check status');
      END
    `);

    assert.throws(
      () => store.recordSuccess(hmac("b"), "2026-12-02T10:00:00.000Z", () => measurement),
      /reject check status/,
    );
    assert.deepEqual(store.readCurrent(), {
      snapshot: {
        observed_at: "2026-12-01T10:00:00.000Z",
        length: 14,
        entropy: 42.5,
        strength: "Strong",
        previously_used: false,
      },
      last_checked_at: "2026-12-01T10:00:00.000Z",
      check_status: "error",
    });

    otherConnection.exec("DROP TRIGGER reject_successful_check_update");
    store.recordSuccess(hmac("b"), "2026-12-03T10:00:00.000Z", () => measurement);
    assert.deepEqual(store.readCurrent(), {
      snapshot: {
        observed_at: "2026-12-03T10:00:00.000Z",
        length: 14,
        entropy: 42.5,
        strength: "Strong",
        previously_used: false,
      },
      last_checked_at: "2026-12-03T10:00:00.000Z",
      check_status: "ok",
    });
  } finally {
    otherConnection.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function hmac(character: string): string {
  return character.repeat(64);
}
