// One incoming message in, one reply string out.
// Commands, report memory, and drafts are decided here. The model client only generates.
// Report memory is saved only after Telegram accepts the send.

import type { ToolSet } from "ai";

import type { ChatMessage } from "./reply.ts";
import type { ReportMemory } from "../report/memory.ts";
import { reportResponseSchema, type ReportState } from "../report/schema.ts";
import type { CacheStatus, SyncResult } from "../vault/cache.ts";

export const HELP_TEXT = [
  "Vault Guardian watches the accounts you marked as important and tells you which passwords need attention. It never sees or asks for a password.",
  "",
  "/report — report on important items",
  "/sync — refresh the vault cache",
  "/status — show cache status",
  "/important — mark items as important",
  "/forget — remove items from important",
  "/start — show this message",
  "/help — show this message",
  "",
  "You can also ask in plain text.",
].join("\n");

export type MessageDraft = {
  text: string;
  prior: () => ChatMessage[];
};

export type MessageContext = {
  prior?: ChatMessage[];
  draft?: MessageDraft;
  structured?: boolean;
};

export type MessageAnswer = {
  text: string;
  stage: boolean;
  accepted(): void;
};

type Generate = (
  text: string,
  options: { prior?: ChatMessage[]; tools?: ToolSet; memory?: ReportState },
) => Promise<{ text: string; output?: unknown }>;

const keepMemory = () => {};

export function createMessageProcessor(deps: {
  vault: {
    sync: () => Promise<SyncResult>;
    status: () => Promise<CacheStatus>;
  };
  memory: ReportMemory;
  tools: ToolSet;
  vaultTools: ToolSet;
  generate: Generate;
}) {
  const ordinary = (text: string, stage = true): MessageAnswer => ({
    text,
    stage,
    accepted: keepMemory,
  });
  const structured = async (text: string, prior?: ChatMessage[]): Promise<MessageAnswer> => {
    const parsed = reportResponseSchema.safeParse((await deps.generate(text, {
      prior,
      tools: deps.vaultTools,
      memory: deps.memory.read(),
    })).output);
    // Do not log invalid output: it can contain vault fields from tool results.
    if (!parsed.success) throw new Error("model returned an invalid report");
    return {
      text: parsed.data.report,
      stage: false,
      accepted() {
        deps.memory.replace(parsed.data.memory);
      },
    };
  };

  return {
    async answer(text: string, context: MessageContext = {}): Promise<MessageAnswer> {
      if (context.structured || text === "/report") {
        // An older draft contains only text, so regenerate the report and memory together.
        return structured(text, context.draft?.prior() ?? context.prior);
      }
      if (context.draft) return ordinary(context.draft.text, false);
      switch (text) {
        case "/help":
        case "/start":
          return ordinary(HELP_TEXT);
        case "/sync": {
          const synced = await deps.vault.sync();
          return ordinary([
            "Cache refreshed.",
            `Items: ${synced.items_count}`,
            `Synced at: ${synced.synced_at}`,
          ].join("\n"));
        }
        case "/status": {
          const status = await deps.vault.status();
          return ordinary([
            "Cache status",
            `Last sync: ${status.last_sync ?? "never"}`,
            `Age: ${status.cache_age_minutes} minutes`,
            `Items: ${status.items_in_cache}`,
            `Bitwarden: ${status.bw_status}`,
          ].join("\n"));
        }
      }
      const generated = await deps.generate(text, { prior: context.prior, tools: deps.tools });
      return ordinary(generated.text.trim());
    },
  };
}
