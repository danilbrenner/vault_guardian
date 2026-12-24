// BwRunner execs one bw invocation.
// Secrets go in the child environment, never in argv. The parent environment is not inherited.

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const DEFAULT_TIMEOUT_MS = 2 * 60 * 1000;

type Bytes = Uint8Array<ArrayBufferLike>;

export type BwResult = {
  stdout: Bytes;
  stderr: Bytes;
  exitCode: number;
};

export type BwRunner = {
  run(signal: AbortSignal | undefined, args: string[], env: string[]): Promise<BwResult>;
};

export class ExitError extends Error {
  readonly exitCode: number;
  readonly stdout: Bytes;
  readonly stderr: Bytes;

  constructor(exitCode: number, stdout: Bytes = new Uint8Array(), stderr: Bytes = new Uint8Array()) {
    super(`exit status ${exitCode}`);
    this.name = "ExitError";
    this.exitCode = exitCode;
    this.stdout = stdout;
    this.stderr = stderr;
  }
}

export function execRunner(options: { binary?: string; timeoutMs?: number } = {}): BwRunner {
  const binary = options.binary || "bw";
  const timeoutMs = options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_TIMEOUT_MS;

  const aborted = (caller: AbortSignal | undefined, deadline: AbortSignal): Error => {
    if (deadline.aborted) return new Error("deadline exceeded");
    if (caller?.reason instanceof Error) return caller.reason;
    return new Error("canceled");
  };

  return {
    async run(signal, args, env) {
      refuseSecretArgs(args);

      const childEnv = withPath(env ?? []);
      const envObject = envObjectFrom(childEnv);

      const deadline = startDeadline(timeoutMs);
      const combined = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;

      try {
        if (combined.aborted) throw aborted(signal, deadline.signal);

        const result = await spawnBw(binary, ["--nointeraction", ...args], envObject, combined);

        if (deadline.signal.aborted || signal?.aborted) throw aborted(signal, deadline.signal);
        if (result.exitCode !== 0) throw new ExitError(result.exitCode ?? 1, result.stdout, result.stderr);
        return { stdout: result.stdout, stderr: result.stderr, exitCode: 0 };
      } finally {
        deadline.cancel();
        for (const key of Object.keys(envObject)) envObject[key] = "";
        wipeStrings(childEnv);
      }
    },
  };
}

function refuseSecretArgs(args: string[]): void {
  for (const arg of args) {
    if (arg === "--session" || arg.startsWith("--session=")) {
      throw new Error("bw: refusing to pass --session as an argument; pass it as env");
    }
    if (arg.includes("BW_SESSION=") || arg.includes("BW_PASSWORD=") || arg.includes("BW_CLIENTSECRET=")) {
      throw new Error("bw: refusing to pass secret material as an argument; pass them as env");
    }
  }
}

function withPath(env: string[]): string[] {
  if (env.some((entry) => entry.startsWith("PATH="))) return [...env];
  return [...env, `PATH=${process.env.PATH ?? ""}`];
}

function envObjectFrom(env: string[]): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const entry of env) {
    const eq = entry.indexOf("=");
    if (eq === -1) continue;
    out[entry.slice(0, eq)] = entry.slice(eq + 1);
  }
  return out;
}

function wipeStrings(env: string[]): void {
  for (let i = 0; i < env.length; i++) env[i] = "";
}

function startDeadline(ms: number): { signal: AbortSignal; cancel: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("deadline exceeded")), ms);
  timer.unref?.();
  return { signal: controller.signal, cancel: () => clearTimeout(timer) };
}

async function spawnBw(
  binary: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<{ stdout: Uint8Array; stderr: Uint8Array; exitCode: number }> {
  const execAsync = promisify(execFile);
  const asBytes = (value: unknown): Uint8Array => {
    if (value instanceof Uint8Array) return new Uint8Array(value);
    if (typeof value === "string") return new TextEncoder().encode(value);
    return new Uint8Array();
  };
  const pending = execAsync(binary, args, { env, encoding: "buffer", signal, maxBuffer: Infinity });
  pending.child.stdin?.end();
  try {
    const { stdout, stderr } = await pending;
    return { stdout: new Uint8Array(stdout), stderr: new Uint8Array(stderr), exitCode: 0 };
  } catch (caught) {
    const error = caught instanceof Error ? caught : new Error(String(caught));
    const code = (error as { code?: unknown }).code;
    const exitCode = typeof code === "number" ? code : -1;
    const output = error as { stdout?: unknown; stderr?: unknown };
    return {
      stdout: asBytes(output.stdout),
      stderr: asBytes(output.stderr),
      exitCode,
    };
  }
}
