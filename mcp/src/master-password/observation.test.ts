import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";

import { entropy, codePointLength, strength } from "../metrics/metrics.ts";
import type { MasterPasswordMeasurement } from "../model/model.ts";
import { withMasterPasswordObservation } from "./observation.ts";

const encoder = new TextEncoder();

test("computes the full lowercase HMAC over password bytes and defers metrics", () => {
  const password = encoder.encode("Aa1!🙂");
  const key = encoder.encode("synthetic key material for observation tests");
  const expectedHmac = createHmac("sha256", key).update(password).digest("hex");

  const result = withMasterPasswordObservation(
    () => password,
    key,
    (hmac, measure) => {
      assert.match(hmac, /^[0-9a-f]{64}$/);
      assert.equal(hmac, expectedHmac);
      const text = "Aa1!🙂";
      const measurement = measure();
      assert.deepEqual(measurement, {
        length: codePointLength(text),
        entropy: entropy(text),
        strength: strength(text),
      });
      return "recorded";
    },
  );

  assert.equal(result, "recorded");
  assert.deepEqual(password, new Uint8Array(password.length));
  assert.notDeepEqual(key, new Uint8Array(key.length));
});

test("does not calculate metrics unless the recorder asks for them", () => {
  const password = encoder.encode("synthetic");
  const key = encoder.encode("another synthetic key with sufficient length");
  let measure!: () => MasterPasswordMeasurement;

  withMasterPasswordObservation(
    () => password,
    key,
    (_hmac, callback) => {
      measure = callback;
      return undefined;
    },
  );

  assert.throws(() => measure(), /measurement is no longer available/);
  assert.deepEqual(password, new Uint8Array(password.length));
});

test("clears password bytes when the recorder throws", () => {
  const password = encoder.encode("synthetic");
  const key = encoder.encode("test key material is synthetic and long");

  assert.throws(() => withMasterPasswordObservation(
    () => password,
    key,
    () => {
      throw new Error("store failure");
    },
  ), /store failure/);
  assert.deepEqual(password, new Uint8Array(password.length));
});
