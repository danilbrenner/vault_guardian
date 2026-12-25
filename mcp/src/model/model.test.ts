import assert from "node:assert/strict";
import { test } from "node:test";

import {
  importantItem,
  masterPasswordMetricsSchema,
  masterPasswordSnapshotSchema,
  parseStatus,
  publicLogin,
} from "./model.ts";

const login = {
  id: "item-1",
  name: "Mail",
  username: "danil@gmail.com",
  folder: null,
  age_days: 400,
  length: 16,
  entropy: 80.5,
  strength: "VeryStrong",
  hash: "abc",
};

const loginFields = [
  "id",
  "name",
  "username",
  "folder",
  "age_days",
  "length",
  "entropy",
  "strength",
  "hash",
];

test("a public login keeps the field set and wire order", () => {
  const shuffled = {
    hash: login.hash,
    strength: login.strength,
    entropy: login.entropy,
    length: login.length,
    age_days: login.age_days,
    folder: "Work",
    username: login.username,
    name: login.name,
    id: login.id,
  };

  assert.deepEqual(publicLogin(login), login);
  assert.deepEqual(publicLogin(shuffled), { ...login, folder: "Work" });
  assert.deepEqual(Object.keys(publicLogin(shuffled)), loginFields);
  assert.equal(JSON.parse(JSON.stringify(publicLogin(login))).folder, null);
});

const masterPasswordSnapshot = {
  hmac: "a".repeat(64),
  observed_at: "2026-12-13T10:00:00Z",
  length: 24,
  entropy: 98.2,
  strength: "VeryStrong",
  previously_used: false,
};

const masterPasswordMetrics = {
  age_days: 12,
  length: 24,
  entropy: 98.2,
  strength: "VeryStrong",
  previously_used: false,
  observed_at: "2026-12-13T10:00:00Z",
  last_checked_at: "2026-12-25T10:00:00Z",
  check_status: "ok",
};

test("master-password snapshot validates internal fields", () => {
  assert.deepEqual(masterPasswordSnapshotSchema.parse(masterPasswordSnapshot), masterPasswordSnapshot);
  assert.throws(() => masterPasswordSnapshotSchema.parse({ ...masterPasswordSnapshot, hmac: "A".repeat(64) }));
  assert.throws(() => masterPasswordSnapshotSchema.parse({ ...masterPasswordSnapshot, hmac: "a".repeat(63) }));
  assert.throws(() => masterPasswordSnapshotSchema.parse({
    ...masterPasswordSnapshot,
    observed_at: "2026-12-13T10:00:00+00:00",
  }));
  assert.throws(() => masterPasswordSnapshotSchema.parse({ ...masterPasswordSnapshot, extra: "value" }));
});

test("master-password metrics validate the exact public shape", () => {
  const parsed = masterPasswordMetricsSchema.parse(masterPasswordMetrics);
  assert.deepEqual(parsed, masterPasswordMetrics);
  assert.deepEqual(Object.keys(parsed), [
    "age_days",
    "length",
    "entropy",
    "strength",
    "previously_used",
    "observed_at",
    "last_checked_at",
    "check_status",
  ]);
  assert.throws(() => masterPasswordMetricsSchema.parse({ ...masterPasswordMetrics, hmac: "a".repeat(64) }));
  for (const field of ["password", "key", "history", "extra"]) {
    assert.throws(() => masterPasswordMetricsSchema.parse({ ...masterPasswordMetrics, [field]: "secret" }), field);
  }
  assert.throws(() => masterPasswordMetricsSchema.parse({ ...masterPasswordMetrics, check_status: "pending" }));
  assert.throws(() => masterPasswordMetricsSchema.parse({ ...masterPasswordMetrics, age_days: 1.5 }));
  assert.throws(() => masterPasswordMetricsSchema.parse({ ...masterPasswordMetrics, observed_at: "not-a-date" }));
});

test("a public login rejects secret and unknown fields", () => {
  for (const field of [
    "password",
    "masked_username",
    "totp",
    "notes",
    "uris",
    "passwordHistory",
    "userEmail",
    "userId",
  ]) {
    assert.throws(() => publicLogin({ ...login, [field]: "secret" }), field);
  }
  assert.throws(() => publicLogin({ ...login, folder: undefined }));
  assert.throws(() => publicLogin({ ...login, strength: "strong" }));
  assert.throws(() => publicLogin({ ...login, age_days: 1.5 }));
  assert.throws(() => publicLogin({ ...login, entropy: Infinity }));
  assert.throws(() => publicLogin({ ...login, entropy: Number.NaN }));
});

test("a login id and username are not trimmed", () => {
  assert.equal(publicLogin({ ...login, id: " id " }).id, " id ");
  assert.equal(publicLogin({ ...login, username: "  danil@gmail.com  " }).username, "  danil@gmail.com  ");
  assert.equal(publicLogin({ ...login, username: "" }).username, "");
});

test("bw status turns null identity fields into empty strings", () => {
  assert.deepEqual(parseStatus({
    serverUrl: null,
    lastSync: null,
    userEmail: null,
    userId: null,
    status: "unauthenticated",
    password: "nope",
  }), {
    serverUrl: "",
    lastSync: "",
    userEmail: "",
    userId: "",
    status: "unauthenticated",
  });
  assert.deepEqual(parseStatus({}), {
    serverUrl: "",
    lastSync: "",
    userEmail: "",
    userId: "",
    status: "",
  });
  assert.equal(parseStatus({ status: "locked", userId: "user-1" }).userId, "user-1");
  assert.throws(() => parseStatus({ serverUrl: 42, status: "locked" }));
  assert.throws(() => parseStatus({ status: null }));
});

test("an important row is id and note only", () => {
  assert.deepEqual(importantItem({ id: "  gh  ", note: "" }), { id: "gh", note: "" });
  assert.deepEqual(importantItem({ id: "gh", note: "  keep  " }), { id: "gh", note: "  keep  " });
  assert.deepEqual(Object.keys(importantItem({ id: "gh", note: "keep" })), ["id", "note"]);
  assert.throws(() => importantItem({ id: " ", note: "" }));
  assert.throws(() => importantItem({ id: "gh" }));
  assert.throws(() => importantItem({ id: "gh", note: "", strength: "Weak" }));
});
