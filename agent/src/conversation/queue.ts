// One generation at a time for this chat, including scheduled reports.
// The next task waits. A rejected task does not stall the queue.

export interface Queue {
  enqueue<T>(run: () => Promise<T>): Promise<T>;
}

export class SerialQueue implements Queue {
  private pending: Promise<void> = Promise.resolve();

  enqueue<T>(run: () => Promise<T>): Promise<T> {
    const next = this.pending.then(run, run);
    this.pending = next.then(() => undefined, () => undefined);
    return next;
  }
}
