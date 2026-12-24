import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { codePointLength, entropy, hash, strength } from "./metrics.ts";

test("strength matches the Go table boundaries", () => {
  const cases: Array<[string, string, string, number, string]> = [
    ["all classes: 16 is very strong", "aA1!", "a", 16, "VeryStrong"],
    ["all classes: 15 is strong", "aA1!", "a", 15, "Strong"],
    ["all classes: 13 is strong", "aA1!", "a", 13, "Strong"],
    ["all classes: 12 is moderate", "aA1!", "a", 12, "Moderate"],
    ["all classes: 11 is moderate", "aA1!", "a", 11, "Moderate"],
    ["all classes: 10 is weak", "aA1!", "a", 10, "Weak"],
    ["all classes: 7 is weak", "aA1!", "a", 7, "Weak"],
    ["all classes: 6 is very weak", "aA1!", "a", 6, "VeryWeak"],

    ["digit lower upper: 17 is very strong", "aA1", "a", 17, "VeryStrong"],
    ["digit lower upper: 16 is strong", "aA1", "a", 16, "Strong"],
    ["digit lower upper: 14 is strong", "aA1", "a", 14, "Strong"],
    ["digit lower upper: 13 is moderate", "aA1", "a", 13, "Moderate"],
    ["digit lower upper: 11 is moderate", "aA1", "a", 11, "Moderate"],
    ["digit lower upper: 10 is weak", "aA1", "a", 10, "Weak"],
    ["digit lower upper: 7 is weak", "aA1", "a", 7, "Weak"],
    ["digit lower upper: 6 is very weak", "aA1", "a", 6, "VeryWeak"],

    ["lower upper: 18 is very strong", "aA", "a", 18, "VeryStrong"],
    ["lower upper: 17 is strong", "aA", "a", 17, "Strong"],
    ["lower upper: 15 is strong", "aA", "a", 15, "Strong"],
    ["lower upper: 14 is moderate", "aA", "a", 14, "Moderate"],
    ["lower upper: 12 is moderate", "aA", "a", 12, "Moderate"],
    ["lower upper: 11 is weak", "aA", "a", 11, "Weak"],
    ["lower upper: 7 is weak", "aA", "a", 7, "Weak"],
    ["lower upper: 6 is very weak", "aA", "a", 6, "VeryWeak"],

    ["upper only: 18 is strong", "A", "A", 18, "Strong"],
    ["upper only: 17 is moderate", "A", "A", 17, "Moderate"],
    ["upper only: 14 is moderate", "A", "A", 14, "Moderate"],
    ["upper only: 13 is weak", "A", "A", 13, "Weak"],
    ["upper only: 9 is weak", "A", "A", 9, "Weak"],
    ["upper only: 8 is very weak", "A", "A", 8, "VeryWeak"],

    ["lower only: 18 is strong", "a", "a", 18, "Strong"],
    ["lower only: 17 is moderate", "a", "a", 17, "Moderate"],
    ["lower only: 14 is moderate", "a", "a", 14, "Moderate"],
    ["lower only: 13 is weak", "a", "a", 13, "Weak"],
    ["lower only: 9 is weak", "a", "a", 9, "Weak"],
    ["lower only: 8 is very weak", "a", "a", 8, "VeryWeak"],

    ["digit only: 12 is weak", "1", "1", 12, "Weak"],
    ["digit only: 11 is very weak", "1", "1", 11, "VeryWeak"],
    ["unclassified: very weak", "?", "?", 20, "VeryWeak"],
  ];

  for (const [name, prefix, fill, length, want] of cases) {
    const password = prefix + fill.repeat(length - prefix.length);
    assert.equal(strength(password), want, name);
  }
});

test("length and strength count Unicode code points, not UTF-16 units", () => {
  const password = `aA1!${"😀".repeat(2)}${"a".repeat(6)}`;
  assert.equal(password.length, 14);
  assert.equal(codePointLength(password), 12);
  assert.equal(strength(password), "Moderate");
});

test("entropy of aabb is 4 bits", () => {
  assert.ok(Math.abs(entropy("aabb") - 4) < 1e-9);
  assert.equal(entropy(""), 0);
});

test("duplicate hash is SHA-256 of the password followed by the user id", () => {
  const password = "correct horse";
  const userId = "user-42";
  const want = createHash("sha256").update(password).update(userId).digest("hex");
  const sha1 = createHash("sha1").update(password).digest("hex");

  assert.equal(hash(password, userId), want);
  assert.notEqual(hash(password, userId), sha1);
});
