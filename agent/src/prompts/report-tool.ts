// The report instructions are loaded only when the model executes this tool.

import { tool } from "ai";
import { z } from "zod";

import type { PromptLoader } from "./prompt.ts";

const emptyInputSchema = z.strictObject({});

export function reportTools(prompts: PromptLoader) {
  return {
    get_report_prompt: tool({
      description: "Get the report format and instructions. Follow this text when responding to /report, report requests, or the daily check.",
      inputSchema: emptyInputSchema,
      execute: async () => (await prompts.loadReportPrompt()).text,
    }),
  };
}
