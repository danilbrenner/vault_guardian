// Problems in important items only. Strength below Strong is a finding.
// Age is context, not a finding.

import type { ImportantItem } from "./store.ts";
import type { Login } from "../vault/items.ts";

export type Finding = {
  id: string;
  name: string;
  note: string;
  masked_username: string;
  folder: string | null;
  strength: string;
  age_days: number;
  recommendation: "change";
};

const NOT_STRONG = new Set(["VeryWeak", "Weak", "Moderate"]);

type FindingEntry = { item: ImportantItem; login: Login };
type MaybeFindingEntry = { item: ImportantItem; login: Login | undefined };

function isFindingEntry(entry: MaybeFindingEntry): entry is FindingEntry {
  return entry.login !== undefined && NOT_STRONG.has(entry.login.strength);
}

function toFinding({ item, login }: FindingEntry): Finding {
  return {
    id: login.id,
    name: login.name,
    note: item.note,
    masked_username: login.masked_username,
    folder: login.folder,
    strength: login.strength,
    age_days: login.age_days,
    recommendation: "change",
  };
}

export function criticalFindings(important: ImportantItem[], logins: Login[]): Finding[] {
  const byId = new Map(logins.map((login) => [login.id, login]));

  return important
    .map((item) => ({ item, login: byId.get(item.id) }))
    .filter(isFindingEntry)
    .map(toFinding);
}

export function findingFingerprint(findings: Finding[]): string {
  return findings
    .map((finding) => `${finding.id}\t${finding.strength}\t${finding.recommendation}`)
    .sort()
    .join("\n");
}
