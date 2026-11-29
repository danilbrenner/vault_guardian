type SignalSource = {
  on: (signal: NodeJS.Signals, listener: () => void) => unknown;
  off: (signal: NodeJS.Signals, listener: () => void) => unknown;
};

export function registerShutdownSignals(source: SignalSource = process): {
  signal: AbortSignal;
  remove: () => void;
} {
  const controller = new AbortController();
  const abort = () => controller.abort();
  source.on("SIGINT", abort);
  source.on("SIGTERM", abort);
  return {
    signal: controller.signal,
    remove: () => {
      source.off("SIGINT", abort);
      source.off("SIGTERM", abort);
    },
  };
}
