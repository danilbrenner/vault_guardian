import type { DatabaseSync } from "node:sqlite";

type Migration = (database: DatabaseSync) => void;

export function transaction<T>(database: DatabaseSync, run: () => T): T {
  database.exec("BEGIN IMMEDIATE");
  try {
    const result = run();
    database.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // Preserve the original failure.
    }
    throw error;
  }
}

const migrations: Migration[] = [
  (database) => {
    database.exec(`
      CREATE TABLE IF NOT EXISTS important (
        id TEXT PRIMARY KEY NOT NULL,
        note TEXT NOT NULL
      );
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
  },
];

export function migrate(database: DatabaseSync): void {
  while (true) {
    const isCurrent = transaction(database, () => {
      const { user_version: currentVersion } = database.prepare("PRAGMA user_version").get() as {
        user_version: number;
      };

      if (currentVersion > migrations.length) {
        throw new Error(
          `Database schema version ${currentVersion} is newer than supported version ${migrations.length}`,
        );
      }
      if (currentVersion === migrations.length) return true;

      migrations[currentVersion](database);
      database.exec(`PRAGMA user_version = ${currentVersion + 1}`);
      return false;
    });
    if (isCurrent) return;
  }
}
