import { MasterPasswordStore } from "./store.ts";
import { withMasterPasswordObservation } from "./observation.ts";
import { loadMasterPasswordHmacKey } from "../secrets/secrets.ts";
import { traceMasterPasswordCheck } from "../telemetry/telemetry.ts";

const DAILY = 24 * 60 * 60 * 1000;
const HOURLY = 60 * 60 * 1000;
const MAX_RETRIES = 4;

type Timer = ReturnType<typeof setTimeout>;
type CheckResult = "success" | "error" | "unconfigured";
export type MasterPasswordStoreAccess = Pick<
  MasterPasswordStore,
  "recordSuccess" | "recordError" | "readCurrent" | "close"
>;

export type MasterPasswordSchedulerOptions = {
  secretsDir: string;
  databasePath: string;
  loadPassword: () => Uint8Array;
  now?: () => number;
  setTimer?: (callback: () => void, delay: number) => Timer;
  clearTimer?: (timer: Timer) => void;
  loadKey?: typeof loadMasterPasswordHmacKey;
  createStore?: (path: string) => MasterPasswordStoreAccess;
  logFailure?: () => void;
};

export type MasterPasswordScheduler = {
  start(): void;
  readCurrent(): ReturnType<MasterPasswordStore["readCurrent"]>;
  stop(): void;
  close(): void;
};

/**
 * Runs the initial observation before start() returns, then checks daily at
 * times anchored to start(). Failed checks get at most four hourly retries.
 */
export function createMasterPasswordScheduler(options: MasterPasswordSchedulerOptions): MasterPasswordScheduler {
  const now = options.now ?? Date.now;
  const setTimer: (callback: () => void, delay: number) => Timer =
    options.setTimer ?? ((callback, delay) => setTimeout(callback, delay) as Timer);
  const clearTimer: (timer: Timer) => void =
    options.clearTimer ?? ((timer) => clearTimeout(timer));
  const loadKey = options.loadKey ?? loadMasterPasswordHmacKey;
  const createStore = options.createStore ?? ((file) => new MasterPasswordStore(file));
  const logFailure = options.logFailure ?? (() => console.warn("master-password history check failed"));

  let store: MasterPasswordStoreAccess | undefined;
  let started = false;
  let enabled = false;
  let closed = false;
  let timer: Timer | undefined;
  let nextDailyAt = 0;
  // Number of hourly retries already scheduled after the latest daily/startup check.
  let retriesScheduled = 0;

  function getStore(): MasterPasswordStoreAccess {
    if (!store) store = createStore(options.databasePath);
    return store;
  }

  function discardStore() {
    const current = store;
    store = undefined;
    try {
      current?.close();
    } catch {
      // A failed history database is isolated from MCP availability.
    }
  }

  function persistError() {
    try {
      getStore().recordError();
    } catch {
      discardStore();
    }
    logFailure();
  }

  function performCheck(initial: boolean): CheckResult {
    let key: Uint8Array | undefined;
    try {
      key = loadKey(options.secretsDir);
      if (key === undefined) {
        if (initial) return "unconfigured";
        throw new Error("missing HMAC key");
      }
      enabled = true;

      const checkedAt = new Date(now()).toISOString();
      const target = getStore();
      withMasterPasswordObservation(
        options.loadPassword,
        key,
        (hmac, measure) => target.recordSuccess(hmac, checkedAt, measure),
      );
      return "success";
    } catch {
      // A startup load error means a key was supplied but invalid/unreadable.
      // In contrast, a clean ENOENT result above leaves the feature disabled.
      if (initial) enabled = true;
      persistError();
      return "error";
    } finally {
      key?.fill(0);
    }
  }

  function scheduleAt(when: number) {
    if (closed) return;
    if (timer !== undefined) clearTimer(timer);
    timer = setTimer(() => {
      timer = undefined;
      runScheduledCheck(false);
    }, Math.max(0, when - now()));
  }

  function runScheduledCheck(initial: boolean) {
    if (closed) return;

    const current = now();
    if (initial) nextDailyAt = current;
    if (initial || current >= nextDailyAt) {
      // Advance from the original anchor, not from the time a check runs.
      do {
        nextDailyAt += DAILY;
      } while (nextDailyAt <= current);
      retriesScheduled = 0;
    }

    const result = traceMasterPasswordCheck(initial, () => performCheck(initial));
    if (result === "unconfigured") return;
    if (result === "success") {
      retriesScheduled = 0;
      scheduleAt(nextDailyAt);
      return;
    }

    if (retriesScheduled < MAX_RETRIES) {
      retriesScheduled += 1;
      scheduleAt(Math.min(current + HOURLY, nextDailyAt));
    } else {
      scheduleAt(nextDailyAt);
    }
  }

  function start() {
    if (started || closed) return;
    started = true;
    runScheduledCheck(true);
  }

  function readCurrent(): ReturnType<MasterPasswordStore["readCurrent"]> {
    if (!enabled || closed) return undefined;
    if (!store) throw new Error("master-password history is unavailable");
    try {
      return store.readCurrent();
    } catch {
      throw new Error("master-password history is unavailable");
    }
  }

  function stop() {
    closed = true;
    if (timer !== undefined) {
      clearTimer(timer);
      timer = undefined;
    }
  }

  function close() {
    stop();
    discardStore();
  }

  return { start, readCurrent, stop, close };
}
