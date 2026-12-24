import assert from "node:assert/strict";
import { test } from "node:test";

import type { ToolSet } from "ai";

import { createMessageProcessor, HELP_TEXT } from "./messages.ts";
import type { ReportMemory } from "../report/memory.ts";
import type { ReportState } from "../report/schema.ts";

test("direct commands do not generate, and a report saves memory only when accepted", async () => {
  let generated = 0;
  const saved: ReportState[] = [];
  const memory: ReportMemory = {
    read: () => ({ vulnerabilities: ["old"] }),
    replace: (state) => { saved.push(state); },
  };
  const vaultTools = { list_important_vulnerabilities: {} } as unknown as ToolSet;
  const tools = { ...vaultTools, get_report_prompt: {} } as unknown as ToolSet;
  const seen: Array<{ text: string; tools?: ToolSet; memory?: ReportState }> = [];
  const processor = createMessageProcessor({
    vault: {
      sync: async () => ({ synced_at: "now", items_count: 3 }),
      status: async () => ({
        last_sync: null,
        cache_age_minutes: 1,
        items_in_cache: 3,
        bw_status: "locked",
      }),
    },
    memory,
    tools,
    vaultTools,
    generate: async (text, options) => {
      generated += 1;
      seen.push({ text, tools: options.tools, memory: options.memory });
      if (options.memory) {
        return { text: "", output: { report: "fresh report", memory: { vulnerabilities: ["new"] } } };
      }
      return { text: `model:${text}` };
    },
  });

  const help = await processor.answer("/help");
  const sync = await processor.answer("/sync");
  const status = await processor.answer("/status");
  assert.equal(help.text, HELP_TEXT);
  assert.match(sync.text, /Items: 3/);
  assert.match(status.text, /Bitwarden: locked/);
  assert.equal(generated, 0);

  const report = await processor.answer("/report", {
    draft: { text: "stale", prior: () => [{ role: "user", content: "earlier" }] },
  });
  assert.equal(report.text, "fresh report");
  assert.equal(report.stage, false);
  assert.deepEqual(saved, []);
  report.accepted();
  assert.deepEqual(saved, [{ vulnerabilities: ["new"] }]);
  assert.equal(seen[0]?.tools, vaultTools);
  assert.deepEqual(seen[0]?.memory, { vulnerabilities: ["old"] });

  const free = await processor.answer("make a report");
  assert.equal(free.text, "model:make a report");
  assert.equal(free.stage, true);
  free.accepted();
  assert.deepEqual(saved, [{ vulnerabilities: ["new"] }]);
  assert.equal(seen[1]?.memory, undefined);
  assert.equal(seen[1]?.tools, tools);
});
