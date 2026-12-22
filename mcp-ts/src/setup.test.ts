import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

test("the MCP package is ESM and has no model SDK", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    private: boolean;
    type: string;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  assert.equal(pkg.private, true);
  assert.equal(pkg.type, "module");

  const names = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
  for (const name of names) {
    assert.equal(name === "ai" || name.startsWith("@ai-sdk/"), false, name);
  }
});
