// Direct replies for commands that do not need a model call.
// Not a grammY command handler and not a second dispatcher.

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

const DIRECT_COMMAND = /^\/(help|start|sync|status)(?:@[A-Za-z0-9_]{5,32})?$/i;

export type DirectActions = {
  sync: () => Promise<SyncResult>;
  status: () => Promise<CacheStatus>;
};

export function formatSync(result: SyncResult): string {
  return [
    "Cache refreshed.",
    `Items: ${result.items_count}`,
    `Synced at: ${result.synced_at}`,
  ].join("\n");
}

export function formatStatus(result: CacheStatus): string {
  return [
    "Cache status",
    `Last sync: ${result.last_sync ?? "never"}`,
    `Age: ${result.cache_age_minutes} minutes`,
    `Items: ${result.items_in_cache}`,
    `Bitwarden: ${result.bw_status}`,
  ].join("\n");
}

export async function answerDirect(text: string, actions: DirectActions): Promise<string | undefined> {
  const command = DIRECT_COMMAND.exec(text.trim())?.[1]?.toLowerCase();
  if (command === "help" || command === "start") return HELP_TEXT;
  if (command === "sync") return formatSync(await actions.sync());
  if (command === "status") return formatStatus(await actions.status());
  return undefined;
}
