import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ImportantStore } from "./important-store.ts";

test("creates its parent directory and starts empty", () => {
  const dir = tempDir();
  const dbPath = path.join(dir, "nested", "important.db");
  try {
    const store = new ImportantStore(dbPath);
    try {
      assert.deepEqual(store.list(), []);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("adds rows, replaces notes on upsert, and persists them", () => {
  const dir = tempDir();
  const dbPath = path.join(dir, "important.db");
  const note = "updated\0note";
  try {
    const store = new ImportantStore(dbPath);
    try {
      assert.deepEqual(store.add("  item-1  ", "  keep this  "), {
        id: "item-1",
        note: "  keep this  ",
      });
      assert.deepEqual(store.add("item-1", note), { id: "item-1", note });
      assert.deepEqual(store.add("item-2", ""), { id: "item-2", note: "" });
      assert.deepEqual(store.list(), [
        { id: "item-1", note },
        { id: "item-2", note: "" },
      ]);
    } finally {
      store.close();
    }

    const reopened = new ImportantStore(dbPath);
    try {
      assert.deepEqual(reopened.list(), [
        { id: "item-1", note },
        { id: "item-2", note: "" },
      ]);
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("forget removes a row and is harmless for an unknown id", () => {
  const dir = tempDir();
  try {
    const store = new ImportantStore(path.join(dir, "important.db"));
    try {
      store.add("item-1", "note");
      store.forget("missing");
      assert.deepEqual(store.list(), [{ id: "item-1", note: "note" }]);

      store.forget("item-1");
      assert.deepEqual(store.list(), []);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rejects invalid rows using the shared important-item model", () => {
  const dir = tempDir();
  try {
    const store = new ImportantStore(path.join(dir, "important.db"));
    try {
      assert.throws(() => store.add(" ", "note"), /item id is required/);
      assert.throws(() => store.add("item-1", undefined as unknown as string));
      assert.deepEqual(store.list(), []);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  return mkdtempSync(path.join(tmpdir(), "important-store-"));
}
