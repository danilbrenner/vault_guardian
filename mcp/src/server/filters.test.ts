import assert from "node:assert/strict";
import test from "node:test";
import type { Login } from "../model/model.ts";
import { filterLogins, findDuplicateGroups } from "./filters.ts";

function login(
  id: string,
  hash: string,
  strength: Login["strength"],
  age_days: number,
  username = id,
  folder: string | null = null,
): Login {
  return {
    id,
    name: `Name ${id}`,
    username,
    folder,
    age_days,
    length: 12,
    entropy: 40,
    strength,
    hash,
  };
}

const items: Login[] = [
  login("dup-old-1", "hash-a", "Weak", 100, "  danil@gmail.com ", "Work"),
  login("dup-young", "hash-a", "Weak", 5, "bobbie@gmail.com"),
  login("dup-old-2", "hash-a", "Weak", 200, "charlie@gmail.com"),
  login("very-weak", "hash-b", "VeryWeak", 20, "vicky@gmail.com"),
  login("strong", "hash-c", "Strong", 300, "sally@gmail.com"),
  login("weak-young", "hash-d", "Weak", 1, "wendy@gmail.com"),
  login("dup-strong-1", "hash-z", "Strong", 50, "penny@gmail.com", "Personal"),
  login("dup-strong-2", "hash-z", "Strong", 25, "robin@gmail.com"),
];

test("filterLogins preserves input order and applies the Go filter thresholds", () => {
  assert.deepEqual(filterLogins(items, {}), items);
  assert.deepEqual(filterLogins(items, { filter: "all" }), items);
  assert.deepEqual(
    filterLogins(items, { filter: "weak" }).map(({ id }) => id),
    ["dup-old-1", "dup-young", "dup-old-2", "very-weak", "weak-young"],
  );
  assert.deepEqual(
    filterLogins(items, { min_age_days: 50 }).map(({ id }) => id),
    ["dup-old-1", "dup-old-2", "strong", "dup-strong-1"],
  );
  assert.deepEqual(
    filterLogins(items, { filter: "weak", min_age_days: 50 }).map(({ id }) => id),
    ["dup-old-1", "dup-old-2"],
  );
  assert.deepEqual(
    filterLogins(items, { filter: "duplicate" }).map(({ id }) => id),
    ["dup-old-1", "dup-young", "dup-old-2", "dup-strong-1", "dup-strong-2"],
  );
  assert.deepEqual(
    filterLogins(items, { filter: "duplicate", min_age_days: 50 }).map(({ id }) => id),
    ["dup-old-1", "dup-old-2", "dup-strong-1"],
  );
});

test("important filters use mark membership and combine with minimum age", () => {
  const importantIds = new Set(["dup-old-1", "strong"]);
  assert.deepEqual(
    filterLogins(items, { filter: "important" }, importantIds).map(({ id }) => id),
    ["dup-old-1", "strong"],
  );
  assert.deepEqual(
    filterLogins(items, { filter: "important", min_age_days: 100 }, importantIds).map(({ id }) => id),
    ["dup-old-1", "strong"],
  );
  assert.deepEqual(
    filterLogins(items, { filter: "not_important", min_age_days: 50 }, importantIds).map(({ id }) => id),
    ["dup-old-2", "dup-strong-1"],
  );
});

test("findDuplicateGroups sorts hashes and preserves member order and public fields", () => {
  const groups = findDuplicateGroups(items);
  assert.deepEqual(groups.map(({ hash }) => hash), ["hash-a", "hash-z"]);
  assert.deepEqual(groups, [
    {
      hash: "hash-a",
      count: 3,
      logins: [
        { id: "dup-old-1", name: "Name dup-old-1", username: "  danil@gmail.com ", folder: "Work" },
        { id: "dup-young", name: "Name dup-young", username: "bobbie@gmail.com", folder: null },
        { id: "dup-old-2", name: "Name dup-old-2", username: "charlie@gmail.com", folder: null },
      ],
    },
    {
      hash: "hash-z",
      count: 2,
      logins: [
        { id: "dup-strong-1", name: "Name dup-strong-1", username: "penny@gmail.com", folder: "Personal" },
        { id: "dup-strong-2", name: "Name dup-strong-2", username: "robin@gmail.com", folder: null },
      ],
    },
  ]);
  assert.deepEqual(findDuplicateGroups(items, 3).map(({ hash }) => hash), ["hash-a"]);
  assert.deepEqual(findDuplicateGroups(items, 4), []);
  assert.deepEqual(findDuplicateGroups(items, 1).map(({ hash }) => hash), [
    "hash-a",
    "hash-b",
    "hash-c",
    "hash-d",
    "hash-z",
  ]);
});
