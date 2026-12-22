import type { ChatMessage } from "../agent/reply.ts";
import type { ReportMemory } from "./memory.ts";
import { reportResponseSchema, type ReportResponse, type ReportState } from "./schema.ts";

export type ReportFlow = {
  generate: (text: string, prior?: ChatMessage[]) => Promise<ReportResponse>;
  recordSent: (result: ReportResponse) => void;
};

export function createReportFlow(
  memory: ReportMemory,
  generate: (text: string, state: ReportState, prior?: ChatMessage[]) => Promise<unknown>,
): ReportFlow {
  return {
    async generate(text, prior) {
      const result = reportResponseSchema.safeParse(await generate(text, memory.read(), prior));
      // Do not log invalid output: it can contain vault fields from tool results.
      if (!result.success) throw new Error("model returned an invalid report");
      return result.data;
    },
    recordSent(result) {
      memory.replace(result.memory);
    },
  };
}
