import assert from "node:assert/strict";
import test from "node:test";
import type { MasterPasswordStore } from "./store.ts";
import { createMasterPasswordScheduler, type MasterPasswordStoreAccess } from "./scheduler.ts";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const CURRENT = {
  snapshot: {
    length: 12,
    entropy: 40,
    strength: "Strong" as const,
    previously_used: false,
    observed_at: "2026-01-01T00:00:00.000Z",
  },
  last_checked_at: "2026-01-01T00:00:00.000Z",
  check_status: "ok" as const,
};

class FakeClock {
  time = Date.parse("2026-01-01T00:00:00.000Z");
  private nextId = 0;
  private timers = new Map<number, { at: number; callback: () => void }>();

  now = () => this.time;

  setTimer = (callback: () => void, delay: number) => {
    const id = ++this.nextId;
    this.timers.set(id, { at: this.time + delay, callback });
    return id as unknown as ReturnType<typeof setTimeout>;
  };

  clearTimer = (timer: ReturnType<typeof setTimeout>) => {
    this.timers.delete(timer as unknown as number);
  };

  nextDelay(): number | undefined {
    const next = [...this.timers.values()].sort((a, b) => a.at - b.at)[0];
    return next && next.at - this.time;
  }

  advance(milliseconds: number) {
    const end = this.time + milliseconds;
    while (true) {
      const due = [...this.timers.entries()]
        .filter(([, timer]) => timer.at <= end)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      const [id, timer] = due;
      this.timers.delete(id);
      this.time = timer.at;
      timer.callback();
    }
    this.time = end;
  }
}

function fakeStore(
  record: { success: number; errors: number },
  read: () => ReturnType<MasterPasswordStore["readCurrent"]> = () => CURRENT,
): MasterPasswordStoreAccess {
  return {
    recordSuccess: (_hmac, _checkedAt, measure) => {
      measure();
      record.success += 1;
    },
    recordError: () => { record.errors += 1; },
    readCurrent: read,
    close: () => {},
  };
}

function makeScheduler(
  clock: FakeClock,
  overrides: Partial<Parameters<typeof createMasterPasswordScheduler>[0]> = {},
) {
  const counts = { success: 0, errors: 0 };
  const scheduler = createMasterPasswordScheduler({
    secretsDir: "/synthetic/secrets",
    databasePath: "/synthetic/history.db",
    loadPassword: () => new TextEncoder().encode("SyntheticPassword!"),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    loadKey: () => new Uint8Array(32).fill(7),
    createStore: () => fakeStore(counts),
    logFailure: () => {},
    ...overrides,
  });
  return { scheduler, counts };
}

test("retries a failed startup check and recovers without shifting the daily anchor", () => {
  const clock = new FakeClock();
  let observations = 0;
  const { scheduler, counts } = makeScheduler(clock, {
    loadPassword: () => {
      observations += 1;
      if (observations === 1) throw new Error("synthetic failure");
      return new TextEncoder().encode("SyntheticPassword!");
    },
  });

  scheduler.start();
  assert.equal(observations, 1);
  assert.equal(clock.nextDelay(), HOUR);

  clock.advance(HOUR);
  assert.equal(observations, 2);
  assert.equal(counts.errors, 1);
  assert.equal(counts.success, 1);
  assert.equal(scheduler.readCurrent(), CURRENT);
  assert.equal(clock.nextDelay(), DAY - HOUR);

  clock.advance(DAY - HOUR - 1);
  assert.equal(observations, 2);
  clock.advance(1);
  assert.equal(observations, 3);
  assert.equal(clock.time, Date.parse("2026-01-02T00:00:00.000Z"));
  scheduler.close();
});

test("limits retries to four, then resumes on the startup-anchored daily check", () => {
  const clock = new FakeClock();
  let observations = 0;
  const { scheduler } = makeScheduler(clock, {
    loadPassword: () => {
      observations += 1;
      throw new Error("synthetic failure");
    },
  });

  scheduler.start();
  assert.equal(observations, 1);
  for (let retry = 1; retry <= 4; retry += 1) {
    clock.advance(HOUR);
    assert.equal(observations, retry + 1);
  }
  assert.equal(clock.nextDelay(), DAY - 4 * HOUR);

  clock.advance(DAY - 4 * HOUR);
  assert.equal(observations, 6);
  assert.equal(clock.nextDelay(), HOUR);
  scheduler.close();
});

test("a missing key at startup keeps the feature disabled until restart", () => {
  const clock = new FakeClock();
  let passwordReads = 0;
  let stores = 0;
  const { scheduler } = makeScheduler(clock, {
    loadKey: () => undefined,
    loadPassword: () => {
      passwordReads += 1;
      return new TextEncoder().encode("SyntheticPassword!");
    },
    createStore: () => {
      stores += 1;
      return fakeStore({ success: 0, errors: 0 });
    },
  });

  scheduler.start();
  assert.equal(scheduler.readCurrent(), undefined);
  assert.equal(passwordReads, 0);
  assert.equal(stores, 0);
  assert.equal(clock.nextDelay(), undefined);
  clock.advance(DAY * 2);
  assert.equal(passwordReads, 0);
  scheduler.close();
});

test("an invalid startup key is recorded as an error and retried hourly", () => {
  const clock = new FakeClock();
  let keyLoads = 0;
  const counts = { success: 0, errors: 0 };
  const scheduler = createMasterPasswordScheduler({
    secretsDir: "/synthetic/secrets",
    databasePath: "/synthetic/history.db",
    loadPassword: () => new TextEncoder().encode("SyntheticPassword!"),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    loadKey: () => {
      keyLoads += 1;
      if (keyLoads === 1) throw new Error("synthetic invalid key");
      return new Uint8Array(32).fill(9);
    },
    createStore: () => fakeStore(counts),
    logFailure: () => {},
  });

  scheduler.start();
  assert.equal(keyLoads, 1);
  assert.equal(counts.errors, 1);
  assert.equal(clock.nextDelay(), HOUR);

  clock.advance(HOUR);
  assert.equal(keyLoads, 2);
  assert.equal(counts.success, 1);
  assert.equal(counts.errors, 1);
  scheduler.close();
});

test("reloads the key for every check and treats later key removal as an error", () => {
  const clock = new FakeClock();
  let keyLoads = 0;
  const counts = { success: 0, errors: 0 };
  const scheduler = createMasterPasswordScheduler({
    secretsDir: "/synthetic/secrets",
    databasePath: "/synthetic/history.db",
    loadPassword: () => new TextEncoder().encode("SyntheticPassword!"),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    loadKey: () => {
      keyLoads += 1;
      return keyLoads === 1 ? new Uint8Array(32).fill(3) : undefined;
    },
    createStore: () => fakeStore(counts),
    logFailure: () => {},
  });

  scheduler.start();
  assert.equal(counts.success, 1);
  assert.equal(clock.nextDelay(), DAY);
  clock.advance(DAY);
  assert.equal(keyLoads, 2);
  assert.equal(counts.errors, 1);
  assert.equal(clock.nextDelay(), HOUR);
  scheduler.close();
});

test("stop cancels the pending timer promptly", () => {
  const clock = new FakeClock();
  let observations = 0;
  const { scheduler } = makeScheduler(clock, {
    loadPassword: () => {
      observations += 1;
      return new TextEncoder().encode("SyntheticPassword!");
    },
  });

  scheduler.start();
  assert.equal(clock.nextDelay(), DAY);
  scheduler.stop();
  assert.equal(clock.nextDelay(), undefined);
  clock.advance(DAY * 2);
  assert.equal(observations, 1);
  scheduler.close();
});

test("history database failures do not prevent startup and can recover on retry", () => {
  const clock = new FakeClock();
  let storeOpens = 0;
  const counts = { success: 0, errors: 0 };
  const { scheduler } = makeScheduler(clock, {
    createStore: () => {
      storeOpens += 1;
      if (storeOpens === 1) throw new Error("synthetic database failure");
      return fakeStore(counts);
    },
  });

  scheduler.start();
  assert.equal(clock.nextDelay(), HOUR);
  clock.advance(HOUR);
  assert.equal(counts.success, 1);
  scheduler.close();
});

test("reading after a failed store open does not reopen or write the database", () => {
  const clock = new FakeClock();
  let storeOpens = 0;
  const { scheduler } = makeScheduler(clock, {
    createStore: () => {
      storeOpens += 1;
      throw new Error("synthetic database failure");
    },
  });

  scheduler.start();
  assert.equal(storeOpens, 2); // initial observation and best-effort error persistence
  assert.throws(() => scheduler.readCurrent(), { message: "master-password history is unavailable" });
  assert.equal(storeOpens, 2);
  scheduler.close();
});

test("a transient read failure leaves the open store in place", () => {
  const clock = new FakeClock();
  let storeOpens = 0;
  let reads = 0;
  let closes = 0;
  const { scheduler } = makeScheduler(clock, {
    createStore: () => {
      storeOpens += 1;
      return {
        recordSuccess: () => {},
        recordError: () => {},
        readCurrent: () => {
          reads += 1;
          if (reads === 1) throw new Error("synthetic transient read failure");
          return CURRENT;
        },
        close: () => { closes += 1; },
      };
    },
  });

  scheduler.start();
  assert.throws(() => scheduler.readCurrent(), {
    message: "master-password history is unavailable",
  });
  assert.equal(scheduler.readCurrent(), CURRENT);
  assert.equal(storeOpens, 1);
  assert.equal(closes, 0);
  scheduler.close();
  assert.equal(closes, 1);
});
