import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { ExitError, execRunner } from "./runner.ts";

test("exec runner uses the child env and does not inherit the parent", async () => {
  const dir = tempDir();
  const previous = { PATH: process.env.PATH, SENTINEL: process.env.SENTINEL };
  process.env.PATH = "/test/bin";
  process.env.SENTINEL = "from-parent";
  try {
    const runner = execRunner({ binary: helperScript(dir), timeoutMs: 5_000 });
    const result = await runner.run(undefined, ["env", "status"], ["ONLY=child"]);
    const got = JSON.parse(Buffer.from(result.stdout).toString("utf8")) as { args: string[]; env: Record<string, string> };
    assert.deepEqual(got.args, ["--nointeraction", "env", "status"]);
    assert.equal(got.env.ONLY, "child");
    assert.equal(got.env.PATH, "/test/bin");
    assert.equal(got.env.SENTINEL, undefined);
    assert.equal(got.env.BW_PASSWORD, undefined);
  } finally {
    restoreEnv(previous);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("exec runner keeps an explicit PATH and rejects secret arguments before exec", async () => {
  const dir = tempDir();
  const previous = { PATH: process.env.PATH, SENTINEL: process.env.SENTINEL };
  process.env.PATH = "/parent/bin";
  process.env.SENTINEL = "from-parent";
  try {
    const runner = execRunner({ binary: helperScript(dir), timeoutMs: 5_000 });
    const result = await runner.run(undefined, ["env"], ["PATH=/child/bin"]);
    const got = JSON.parse(Buffer.from(result.stdout).toString("utf8")) as { env: Record<string, string> };
    assert.equal(got.env.PATH, "/child/bin");
    assert.equal(got.env.SENTINEL, undefined);

    const refused = execRunner({ binary: "/nonexistent/bw" });
    for (const args of [
      ["list", "items", "--session", "key"],
      ["list", "items", "--session=key"],
      ["unlock", "BW_PASSWORD=hunter2"],
      ["login", "BW_CLIENTSECRET=secret"],
      ["sync", "BW_SESSION=key"],
    ]) {
      await assert.rejects(() => refused.run(undefined, args, []), /refusing/);
    }
  } finally {
    restoreEnv(previous);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("exec runner reports the exit code without putting stderr in the error", async () => {
  const dir = tempDir();
  try {
    const runner = execRunner({ binary: helperScript(dir), timeoutMs: 5_000 });
    await assert.rejects(() => runner.run(undefined, ["fail"], []), (err) => {
      assert.ok(err instanceof ExitError);
      assert.equal(err.exitCode, 3);
      assert.equal(Buffer.from(err.stderr).toString("utf8"), "boom");
      assert.equal(err.message.includes("boom"), false);
      return true;
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("exec runner stops at its deadline", async () => {
  const dir = tempDir();
  try {
    const runner = execRunner({ binary: helperScript(dir), timeoutMs: 200 });
    await assert.rejects(() => runner.run(undefined, ["sleep"], []), /deadline exceeded/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  return mkdtempSync(path.join(tmpdir(), "mcp-cli-"));
}

function helperScript(dir: string): string {
  const file = path.join(dir, "bw-helper.cjs");
  writeFileSync(file, `#!${process.execPath}
const mode = process.argv[3];
if (mode === "env") {
  process.stdout.write(JSON.stringify({ args: process.argv.slice(2), env: process.env }));
} else if (mode === "fail") {
  process.stderr.write("boom");
  process.exit(3);
} else if (mode === "sleep") {
  setTimeout(() => {}, 2000);
} else {
  process.exit(2);
}
`);
  chmodSync(file, 0o755);
  return file;
}

function restoreEnv(previous: { PATH: string | undefined; SENTINEL: string | undefined }): void {
  if (previous.PATH === undefined) delete process.env.PATH;
  else process.env.PATH = previous.PATH;
  if (previous.SENTINEL === undefined) delete process.env.SENTINEL;
  else process.env.SENTINEL = previous.SENTINEL;
}
