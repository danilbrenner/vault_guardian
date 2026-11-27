// Agent tools for the critical-item CSV. Names and ids are resolved through the vault client.

import { jsonSchema, tool } from "ai";

import { criticalFindings } from "./findings.ts";
import { deleteImportant, listImportant, upsertImportant } from "./store.ts";
import type { Login } from "../vault/items.ts";

export type VaultReader = {
  listItems: () => Promise<Login[]>;
};

export function importantTools(file: string, vault: VaultReader) {
  return {
    upsert_important: tool({
      description: "Mark a vault item as critical, or update its note and allow_weak flag. query is an item id or exact name, resolved through the vault. allow_weak suppresses a strength-only finding. Never ask for a password.",
      inputSchema: jsonSchema<{ query: string; note?: string; allow_weak?: boolean }>({
        type: "object",
        properties: {
          query: { type: "string", description: "Vault item id or exact name" },
          note: { type: "string", description: "Optional note. Omitted on update keeps the current note." },
          allow_weak: {
            type: "boolean",
            description: "When true, weak strength is not a finding. Omitted on update keeps the current flag.",
          },
        },
        required: ["query"],
        additionalProperties: false,
      }),
      execute: async ({ query, note, allow_weak }) => {
        const login = await resolve(query, vault);
        const saved = await upsertImportant(file, { id: login.id, note, allowWeak: allow_weak });
        return {
          id: saved.id,
          name: login.name,
          note: saved.note,
          allow_weak: saved.allowWeak,
        };
      },
    }),
    delete_important: tool({
      description: "Remove an item from the critical list. query is an item id or exact name, resolved through the vault.",
      inputSchema: jsonSchema<{ query: string }>({
        type: "object",
        properties: {
          query: { type: "string", description: "Vault item id or exact name" },
        },
        required: ["query"],
        additionalProperties: false,
      }),
      execute: async ({ query }) => {
        const login = await resolve(query, vault);
        const removed = await deleteImportant(file, login.id);
        return { id: login.id, name: login.name, removed };
      },
    }),
    list_important: tool({
      description: "List critical items. Non-critical vault items are ignored.",
      inputSchema: jsonSchema<Record<string, never>>({
        type: "object",
        properties: {},
        additionalProperties: false,
      }),
      execute: async () => ({
        items: (await listImportant(file)).map((item) => ({
          id: item.id,
          note: item.note,
          allow_weak: item.allowWeak,
        })),
      }),
    }),
    critical_findings: tool({
      description: "Problems in critical items. Weak or VeryWeak strength is a finding unless allow_weak is set. Age is included as context and is not a finding by itself. Non-critical items are ignored. Do not report pwned counts.",
      inputSchema: jsonSchema<Record<string, never>>({
        type: "object",
        properties: {},
        additionalProperties: false,
      }),
      execute: async () => {
        const [critical, logins] = await Promise.all([listImportant(file), vault.listItems()]);
        return { findings: criticalFindings(critical, logins) };
      },
    }),
  };
}

export async function resolve(query: string, vault: VaultReader): Promise<Login> {
  const trimmed = query.trim();
  if (trimmed === "") throw new Error("item name or id is required");
  const logins = await vault.listItems();
  const byId = logins.find((login) => login.id === trimmed);
  if (byId) return byId;
  const byName = logins.filter((login) => login.name.toLowerCase() === trimmed.toLowerCase());
  if (byName.length === 1) return byName[0] as Login;
  if (byName.length > 1) throw new Error(`multiple items named ${JSON.stringify(trimmed)}`);
  throw new Error(`no item matches ${JSON.stringify(trimmed)}`);
}
