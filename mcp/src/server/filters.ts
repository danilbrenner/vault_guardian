import type { Login } from "../model/model.ts";

export type LoginFilter = "all" | "weak" | "duplicate" | "important" | "not_important";

export interface DuplicateLogin {
  id: string;
  name: string;
  username: string;
  folder: string | null;
}

export interface DuplicateGroup {
  hash: string;
  count: number;
  logins: DuplicateLogin[];
}

export function filterLogins(
  items: readonly Login[],
  input: { filter?: LoginFilter; min_age_days?: number },
  importantIds: ReadonlySet<string> = new Set(),
): Login[] {
  const duplicateCounts = new Map<string, number>();
  if (input.filter === "duplicate") {
    for (const login of items) {
      duplicateCounts.set(login.hash, (duplicateCounts.get(login.hash) ?? 0) + 1);
    }
  }

  return items.filter((login) => {
    if (input.min_age_days !== undefined && login.age_days < input.min_age_days) {
      return false;
    }

    switch (input.filter) {
      case undefined:
      case "all":
        return true;
      case "weak":
        return login.strength === "VeryWeak" || login.strength === "Weak";
      case "duplicate":
        return (duplicateCounts.get(login.hash) ?? 0) >= 2;
      case "important":
        return importantIds.has(login.id);
      case "not_important":
        return !importantIds.has(login.id);
      default:
        return false;
    }
  });
}

export function findDuplicateGroups(
  items: readonly Login[],
  minCount = 2,
): DuplicateGroup[] {
  const byHash = new Map<string, DuplicateLogin[]>();
  for (const login of items) {
    const members = byHash.get(login.hash) ?? [];
    members.push({
      id: login.id,
      name: login.name,
      username: login.username,
      folder: login.folder,
    });
    byHash.set(login.hash, members);
  }

  return [...byHash.entries()]
    .filter(([, members]) => members.length >= minCount)
    .sort(([hashA], [hashB]) => hashA < hashB ? -1 : hashA > hashB ? 1 : 0)
    .map(([hash, logins]) => ({ hash, count: logins.length, logins }));
}
