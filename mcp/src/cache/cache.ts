import type { Context } from "@opentelemetry/api";
import type { BitwardenCli } from "../bw/cli.ts";
import { publicLogin, type Login } from "../model/model.ts";
import type { SecretSource } from "../secrets/secrets.ts";
import { traceRefresh } from "../telemetry/telemetry.ts";

type SyncResult = Readonly<{ syncedAt: number; itemsCount: number }>;

export class VaultCache {
  #snapshot?: { items: Login[]; syncedAt: number };
  #inFlight?: Promise<SyncResult>;
  #cli: BitwardenCli;
  #secrets: SecretSource;
  #now: () => Date;

  constructor(cli: BitwardenCli, secrets: SecretSource, now = () => new Date()) {
    this.#cli = cli;
    this.#secrets = secrets;
    this.#now = now;
  }

  async listItems(signal?: AbortSignal, parent?: Context): Promise<Login[]> {
    if (!this.#snapshot) await this.forceSync(signal, parent);
    if (!this.#snapshot) throw new Error("cache: sync did not fill the cache");
    return this.#snapshot.items.map((item) => ({ ...item }));
  }

  // A lookup never triggers a sync.
  getItem(id: string): Login | undefined {
    const item = this.#snapshot?.items.find((item) => item.id === id);
    return item && { ...item };
  }

  forceSync(signal?: AbortSignal, parent?: Context): Promise<SyncResult> {
    this.#inFlight ??= traceRefresh(parent, () => this.#refresh(signal)).finally(() => {
      this.#inFlight = undefined;
    });
    return this.#inFlight;
  }

  async waitForRefresh(): Promise<void> {
    await this.#inFlight?.catch(() => {});
  }

  async status(signal?: AbortSignal) {
    const { status } = await this.#cli.status(signal);
    if (status === "") throw new Error("cache: bw status is empty");
    const snapshot = this.#snapshot;
    return {
      lastSync: snapshot?.syncedAt ?? null,
      ageMinutes: snapshot ? Math.max(0, Math.floor((this.#now().getTime() - snapshot.syncedAt) / 60_000)) : 0,
      items: snapshot?.items.length ?? 0,
      bwStatus: status,
    };
  }

  async #refresh(signal?: AbortSignal): Promise<SyncResult> {
    let items: Login[];
    try {
      items = await this.#readOnce(signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      items = await this.#readOnce(signal);
    }
    const syncedAt = this.#now().getTime();
    this.#snapshot = { items, syncedAt };
    return { syncedAt, itemsCount: items.length };
  }

  async #readOnce(signal?: AbortSignal): Promise<Login[]> {
    signal?.throwIfAborted();
    await this.#cli.open(signal, this.#secrets);
    let items: Login[] | undefined;
    try {
      await this.#cli.sync(signal);
      const read = await this.#cli.read(signal, this.#now());
      signal?.throwIfAborted();
      items = read.map(publicLogin);
    } finally {
      // The caller's cancellation must not prevent the vault from locking.
      try {
        await this.#cli.close(AbortSignal.timeout(10_000));
      } catch (error) {
        if (items) throw error;
      }
    }
    signal?.throwIfAborted();
    return items;
  }
}
