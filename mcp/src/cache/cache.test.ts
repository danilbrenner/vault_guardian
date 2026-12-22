import assert from "node:assert/strict";
import { test } from "node:test";
import type { BitwardenCli } from "../bw/cli.ts";
import { parseStatus, type Login } from "../model/model.ts";
import { VaultCache } from "./cache.ts";

const login: Login = {
  id: "item", name: "Item", username: " user ", folder: null,
  age_days: 12, length: 10, entropy: 28, strength: "Weak", hash: "hash",
};
const secrets = {
  loadClientId: () => new Uint8Array(),
  loadClientSecret: () => new Uint8Array(),
  loadMasterPassword: () => new Uint8Array(),
};

function fixture() {
  const calls: string[] = [];
  const cli: BitwardenCli = {
    async open() { calls.push("open"); },
    async sync() { calls.push("sync"); },
    async read() { calls.push("read"); return [login]; },
    async close() { calls.push("lock"); },
    async status() {
      calls.push("status");
      return parseStatus({ status: "locked", userId: "internal", userEmail: "internal" });
    },
  };
  let now = 0;
  const cache = new VaultCache(cli, secrets, () => new Date(now));
  return { cli, calls, cache, setTime: (time: number) => { now = time; } };
}

test("cold lists and forced syncs share one refresh, even for an empty vault", async () => {
  const { cli, cache, calls } = fixture();
  let finishRead!: (items: Login[]) => void;
  const read = new Promise<Login[]>((resolve) => { finishRead = resolve; });
  cli.read = async () => { calls.push("read"); return read; };
  assert.equal(cache.getItem("item"), undefined);
  assert.deepEqual(await cache.status(), { lastSync: null, ageMinutes: 0, items: 0, bwStatus: "locked" });
  const list = cache.listItems();
  const force = cache.forceSync();
  const secondList = cache.listItems();
  finishRead([]);
  assert.deepEqual(await Promise.all([list, force, secondList]), [[], { syncedAt: 0, itemsCount: 0 }, []]);
  assert.deepEqual(await cache.listItems(), []);
  assert.deepEqual(calls, ["status", "open", "sync", "read", "lock"]);
  await cache.forceSync();
  assert.deepEqual(calls.slice(5), ["open", "sync", "read", "lock"]);
});

test("read and lock failures retry the whole refresh and never replace a good snapshot", async () => {
  const { cli, cache, calls, setTime } = fixture();
  const goodRead = cli.read;
  cli.read = async () => {
    cli.read = goodRead;
    calls.push("read failed");
    throw new Error("read failed");
  };
  const [item] = await cache.listItems();
  assert.deepEqual(calls, ["open", "sync", "read failed", "lock", "open", "sync", "read", "lock"]);
  item.name = "changed outside the cache";
  assert.deepEqual(cache.getItem(login.id), login);

  cli.read = async () => { calls.push("read"); return []; };
  cli.close = async () => { calls.push("lock failed"); throw new Error("lock failed"); };
  setTime(90 * 60_000 + 1);
  await assert.rejects(cache.forceSync(), /lock failed/);
  assert.deepEqual(calls.slice(8), ["open", "sync", "read", "lock failed", "open", "sync", "read", "lock failed"]);
  assert.deepEqual(await cache.listItems(), [login]);
  assert.deepEqual(await cache.status(), { lastSync: 0, ageMinutes: 90, items: 1, bwStatus: "locked" });
});

test("a failed cold sync stays cold and cancellation still locks without retrying", async () => {
  const { cli, cache, calls } = fixture();
  cli.sync = async () => { calls.push("sync failed"); throw new Error("sync failed"); };
  await assert.rejects(cache.listItems(), /sync failed/);
  assert.deepEqual(calls, ["open", "sync failed", "lock", "open", "sync failed", "lock"]);

  const controller = new AbortController();
  cli.sync = async () => { calls.push("sync"); };
  cli.read = async () => {
    calls.push("read");
    controller.abort(new Error("canceled"));
    return [login];
  };
  cli.close = async (signal) => {
    assert.ok(signal);
    assert.equal(signal.aborted, false);
    calls.push("lock");
  };
  await assert.rejects(cache.listItems(controller.signal), /canceled/);
  assert.deepEqual(calls.slice(6), ["open", "sync", "read", "lock"]);
  assert.equal(cache.getItem(login.id), undefined);
});
