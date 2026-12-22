import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { importantIdSchema, importantItem, type ImportantItem } from "../model/model.ts";

export class ImportantStore {
  private readonly database: DatabaseSync;
  private readonly listStatement;
  private readonly upsertStatement;
  private readonly deleteStatement;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.database = new DatabaseSync(path);
    try {
      this.database.exec(`
        CREATE TABLE IF NOT EXISTS important (
          id TEXT PRIMARY KEY NOT NULL,
          note TEXT NOT NULL
        )
      `);
      // Node 22 truncates SQLite text results at embedded NUL characters.
      this.listStatement = this.database.prepare("SELECT id, CAST(note AS BLOB) AS note FROM important ORDER BY id");
      this.upsertStatement = this.database.prepare(`
        INSERT INTO important (id, note)
        VALUES (?, ?)
        ON CONFLICT(id) DO UPDATE SET note = excluded.note
      `);
      this.deleteStatement = this.database.prepare("DELETE FROM important WHERE id = ?");
    } catch (error) {
      this.database.close();
      throw error;
    }
  }

  list(): ImportantItem[] {
    return this.listStatement.all().map(({ id, note }) =>
      importantItem({ id, note: Buffer.from(note as Uint8Array).toString("utf8") }));
  }

  add(id: string, note: string): ImportantItem {
    const item = importantItem({ id, note });
    this.upsertStatement.run(item.id, item.note);
    return item;
  }

  forget(id: string): void {
    this.deleteStatement.run(importantIdSchema.parse(id));
  }

  close(): void {
    this.database.close();
  }
}
