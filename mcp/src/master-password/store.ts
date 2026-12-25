import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  masterPasswordSnapshotSchema,
  type MasterPasswordMeasurement,
  type MasterPasswordSnapshot,
} from "../model/model.ts";

type CurrentMasterPassword = {
  snapshot: Omit<MasterPasswordSnapshot, "hmac">;
  last_checked_at: string;
  check_status: "ok" | "error";
};

export class MasterPasswordStore {
  private readonly database: DatabaseSync;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.database = new DatabaseSync(path);
    try {
      this.database.exec(`
        CREATE TABLE IF NOT EXISTS master_password_snapshots (
          id INTEGER PRIMARY KEY,
          hmac TEXT NOT NULL,
          observed_at TEXT NOT NULL,
          length INTEGER NOT NULL,
          entropy REAL NOT NULL,
          strength TEXT NOT NULL,
          previously_used INTEGER NOT NULL CHECK (previously_used IN (0, 1))
        );
        CREATE INDEX IF NOT EXISTS master_password_snapshots_hmac
          ON master_password_snapshots (hmac);
        CREATE TABLE IF NOT EXISTS master_password_check (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          last_checked_at TEXT,
          check_status TEXT NOT NULL CHECK (check_status IN ('ok', 'error'))
        );
        INSERT OR IGNORE INTO master_password_check (id, last_checked_at, check_status)
          VALUES (1, NULL, 'ok');
      `);
    } catch (error) {
      this.database.close();
      throw error;
    }
  }

  recordSuccess(hmac: string, checkedAt: string, measure: () => MasterPasswordMeasurement): void {
    masterPasswordSnapshotSchema.shape.hmac.parse(hmac);
    masterPasswordSnapshotSchema.shape.observed_at.parse(checkedAt);

    this.transaction(() => {
      const latest = this.database.prepare(
        "SELECT hmac FROM master_password_snapshots ORDER BY id DESC LIMIT 1",
      ).get() as { hmac: string } | undefined;

      if (latest?.hmac !== hmac) {
        const previouslyUsed = this.database.prepare(
          "SELECT 1 AS found FROM master_password_snapshots WHERE hmac = ? LIMIT 1",
        ).get(hmac) !== undefined;
        const measurement = measure();
        const snapshot = masterPasswordSnapshotSchema.parse({
          hmac,
          observed_at: checkedAt,
          ...measurement,
          previously_used: previouslyUsed,
        });

        this.database.prepare(`
          INSERT INTO master_password_snapshots
            (hmac, observed_at, length, entropy, strength, previously_used)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(
          snapshot.hmac,
          snapshot.observed_at,
          snapshot.length,
          snapshot.entropy,
          snapshot.strength,
          snapshot.previously_used ? 1 : 0,
        );
      }

      this.database.prepare(`
        UPDATE master_password_check
        SET last_checked_at = ?, check_status = 'ok'
        WHERE id = 1
      `).run(checkedAt);
    });
  }

  recordError(): void {
    this.database.prepare(`
      UPDATE master_password_check
      SET check_status = 'error'
      WHERE id = 1
    `).run();
  }

  readCurrent(): CurrentMasterPassword | undefined {
    // A single statement observes the current snapshot and check status together.
    const row = this.database.prepare(`
      SELECT
        s.observed_at,
        s.length,
        s.entropy,
        s.strength,
        s.previously_used,
        c.last_checked_at,
        c.check_status
      FROM master_password_check AS c
      LEFT JOIN master_password_snapshots AS s
        ON s.id = (
          SELECT id FROM master_password_snapshots ORDER BY id DESC LIMIT 1
        )
      WHERE c.id = 1
    `).get() as {
      observed_at: string | null;
      length: number | null;
      entropy: number | null;
      strength: MasterPasswordSnapshot["strength"] | null;
      previously_used: number | null;
      last_checked_at: string | null;
      check_status: "ok" | "error";
    } | undefined;

    if (!row || row.observed_at === null || row.last_checked_at === null) return undefined;
    return {
      snapshot: {
        observed_at: row.observed_at,
        length: row.length!,
        entropy: row.entropy!,
        strength: row.strength!,
        previously_used: row.previously_used === 1,
      },
      last_checked_at: row.last_checked_at,
      check_status: row.check_status,
    };
  }

  close(): void {
    this.database.close();
  }

  private transaction<T>(operation: () => T): T {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.database.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.database.exec("ROLLBACK");
      } catch {
        // Preserve the original failure.
      }
      throw error;
    }
  }
}
