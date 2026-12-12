// One generation at a time for this chat, including scheduled reports.
// The next turn waits. A thrown turn does not stall the queue.

export type Enqueue = <T>(run: () => Promise<T>) => Promise<T>;

export function createQueue(): Enqueue {
  let pending = Promise.resolve();
  return (run) => {
    const next = pending.then(run, run);
    pending = next.then(() => undefined, () => undefined);
    return next;
  };
}
