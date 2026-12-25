import { createHmac } from "node:crypto";

import { codePointLength, entropy, strength } from "../metrics/metrics.ts";
import type { MasterPasswordMeasurement } from "../model/model.ts";

export function withMasterPasswordObservation<T>(
  loadPassword: () => Uint8Array,
  key: Uint8Array,
  record: (hmac: string, measure: () => MasterPasswordMeasurement) => T,
): T {
  const password = loadPassword();
  try {
    const hmac = createHmac("sha256", key).update(password).digest("hex");
    let recording = true;
    const measure = (): MasterPasswordMeasurement => {
      if (!recording) throw new Error("master password observation: measurement is no longer available");
      const text = new TextDecoder().decode(password);
      return {
        length: codePointLength(text),
        entropy: entropy(text),
        strength: strength(text),
      };
    };

    try {
      return record(hmac, measure);
    } finally {
      recording = false;
    }
  } finally {
    password.fill(0);
  }
}
