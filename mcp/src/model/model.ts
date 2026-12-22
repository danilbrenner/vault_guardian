// Public vault items, the internal Bitwarden status, and an important-item row.
// Login is the only item shape that may leave this process.
// username is the Bitwarden login username. It is not masked.
// A login has no password, TOTP, notes, URIs, or password history.
// Status keeps userEmail and userId here. An important row is id and note only.

import { z } from "zod";

const STRENGTHS = ["VeryWeak", "Weak", "Moderate", "Strong", "VeryStrong"] as const;

const loginSchema = z.strictObject({
  id: z.string().min(1),
  name: z.string(),
  username: z.string(),
  folder: z.string().nullable(),
  age_days: z.number().int(),
  length: z.number().int(),
  entropy: z.number(),
  strength: z.enum(STRENGTHS),
  hash: z.string(),
});

export type Login = z.infer<typeof loginSchema>;
export type Strength = z.infer<typeof loginSchema.shape.strength>;

const emptyText = z.string().nullable().optional().transform((value) => value ?? "");

const statusSchema = z.object({
  serverUrl: z.string().optional().default(""),
  lastSync: emptyText,
  userEmail: emptyText,
  userId: emptyText,
  status: z.string().optional().default(""),
});

export type Status = z.infer<typeof statusSchema>;

export const importantIdSchema = z.string().trim().min(1, "item id is required");

const importantItemSchema = z.strictObject({
  id: importantIdSchema,
  note: z.string(),
});

export type ImportantItem = z.infer<typeof importantItemSchema>;

// Copies the public fields in wire order. An unknown field is an error, not dropped.
export function publicLogin(value: unknown): Login {
  const item = loginSchema.parse(value);
  return {
    id: item.id,
    name: item.name,
    username: item.username,
    folder: item.folder,
    age_days: item.age_days,
    length: item.length,
    entropy: item.entropy,
    strength: item.strength,
    hash: item.hash,
  };
}

// bw status JSON. A missing or null userId, userEmail, or lastSync is an empty string.
// A null serverUrl or status is invalid. Unknown fields are dropped.
export function parseStatus(value: unknown): Status {
  return statusSchema.parse(value);
}

// Stored row. note is required and may be empty.
// Omitting a note is a write rule, not a missing row field.
export function importantItem(value: unknown): ImportantItem {
  const item = importantItemSchema.parse(value);
  return {
    id: item.id,
    note: item.note,
  };
}
