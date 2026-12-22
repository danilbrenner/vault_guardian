import type { DatabaseSync } from "node:sqlite";

import { reportStateSchema, type ReportState } from "./schema.ts";

export type ReportMemory = {
  read(): ReportState;
  replace(state: ReportState): void;
};

export function openReportMemory(
  db: DatabaseSync,
  now = () => new Date().toISOString(),
): ReportMemory {
  const getValue = db.prepare(`
    SELECT value FROM report_memory
    WHERE key = 'state' AND is_deleted = 0
  `);
  const putValue = db.prepare(`
    INSERT INTO report_memory (key, value, updated_at, is_deleted)
    VALUES ('state', ?, ?, 0)
    ON CONFLICT(key) DO UPDATE SET
      value = excluded.value,
      updated_at = excluded.updated_at,
      is_deleted = 0
  `);
  return {
    read() {
      const row = getValue.get();
      return row ? reportStateSchema.parse(JSON.parse(String(row.value))) : { vulnerabilities: [] };
    },
    replace(state) {
      putValue.run(JSON.stringify(reportStateSchema.parse(state)), now());
    },
  };
}
