// System prompt for every completed generation. Not a command and not a tool.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function systemPrompt(): string {
  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), "system-prompt.md");
  return readFileSync(file, "utf8").trim();
}
