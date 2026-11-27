// Problems in critical items only.
// allow_weak suppresses a strength-only finding. Age is context, not a finding.

import type { CriticalItem } from "./store.ts";
import type { Login } from "../vault/items.ts";

export type Finding = {
  id: string;
  name: string;
  masked_username: string;
  folder: string | null;
  strength: string;
  age_days: number;
  recommendation: "change";
};

const WEAK = new Set(["VeryWeak", "Weak"]);

export function criticalFindings(critical: CriticalItem[], logins: Login[]): Finding[] {
  const byId = new Map(logins.map((login) => [login.id, login]));
  const findings: Finding[] = [];
  for (const item of critical) {
    const login = byId.get(item.id);
    if (!login) continue;
    if (!WEAK.has(login.strength)) continue;
    if (item.allowWeak) continue;
    findings.push({
      id: login.id,
      name: login.name,
      masked_username: login.masked_username,
      folder: login.folder,
      strength: login.strength,
      age_days: login.age_days,
      recommendation: "change",
    });
  }
  return findings;
}
