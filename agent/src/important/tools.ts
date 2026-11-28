// Agent tools for the important-item CSV.

import { tool } from "ai";
import { z } from "zod";

import { criticalFindings } from "./findings.ts";
import { listImportant, saveImportant } from "./store.ts";
import type { Login } from "../vault/items.ts";

export type VaultReader = {
  listItems: () => Promise<Login[]>;
};

const saveImportantSchema = z.strictObject({
  items: z.array(z.strictObject({
    id: z.string().trim().min(1).describe("Vault item id"),
    note: z.string().optional().describe("Optional non-secret context for why this item matters"),
  })),
});

const emptyInputSchema = z.strictObject({});

export function importantTools(file: string, vault: VaultReader) {
  return {
    save_important: tool({
      description: "Replace the entire important-item list with items. Call list_important first and preserve every item that should remain. An empty items array clears the list. IDs must be vault item ids. Notes are optional non-secret context; never include passwords.",
      inputSchema: saveImportantSchema,
      execute: async ({ items }) => {
        if (items.length > 0) {
          const logins = new Map((await vault.listItems()).map((login) => [login.id, login]));
          for (const item of items) {
            if (!logins.has(item.id)) throw new Error(`no vault item has id ${JSON.stringify(item.id)}`);
          }
        }
        return { items: await saveImportant(file, items) };
      },
    }),
    list_important: tool({
      description: "List important items. Non-important vault items are ignored.",
      inputSchema: emptyInputSchema,
      execute: async () => ({
        items: (await listImportant(file)).map((item) => ({
          id: item.id,
          note: item.note,
        })),
      }),
    }),
    critical_findings: tool({
      description: "Problems in important items. Strength below Strong is a finding. Age is included as context and is not a finding by itself. Non-important items are ignored. Do not report pwned counts.",
      inputSchema: emptyInputSchema,
      execute: async () => {
        const [important, logins] = await Promise.all([listImportant(file), vault.listItems()]);
        return { findings: criticalFindings(important, logins) };
      },
    }),
  };
}
