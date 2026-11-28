// Public login fields from the MCP server. No password, raw username, or pwned count.

import { z } from "zod";

export const STRENGTHS = ["VeryWeak", "Weak", "Moderate", "Strong", "VeryStrong"] as const;

const missingIdOrName = { error: "vault item is missing id or name" };
const finiteNumber = z.number().finite().catch(0);
const strengthSchema = z.enum(STRENGTHS, { error: "vault item has no strength" });

export const loginSchema = z.object({
  id: z.string(missingIdOrName).min(1, missingIdOrName),
  name: z.string(missingIdOrName),
  masked_username: z.string().catch(""),
  folder: z.string().nullable().catch(null),
  age_days: finiteNumber,
  length: finiteNumber,
  entropy: finiteNumber,
  strength: strengthSchema,
  hash: z.string().catch(""),
}, { error: "vault item is not an object" });

export type Login = z.infer<typeof loginSchema>;
export type Strength = z.infer<typeof strengthSchema>;

const listSchema = z.object({
  items: z.array(loginSchema).nullish(),
});

export type ToolResult = {
  isError?: boolean;
  structuredContent?: unknown;
  content?: Array<{ type: string; text?: string }>;
};

export function loginsFromList(result: ToolResult): Login[] {
  const parsed = listSchema.safeParse(readToolJson(result));
  if (parsed.success) return parsed.data.items ?? [];
  const itemIssue = parsed.error.issues.find((issue) => issue.path[0] === "items" && typeof issue.path[1] === "number");
  throw new Error(itemIssue?.message ?? "list_items returned no items");
}

export function readToolJson(result: ToolResult): unknown {
  if (result.isError) {
    const text = result.content?.find((part) => part.type === "text")?.text;
    throw new Error(text || "vault tool failed");
  }
  if (result.structuredContent != null) return result.structuredContent;
  const text = result.content?.find((part) => part.type === "text")?.text;
  if (text) return JSON.parse(text) as unknown;
  throw new Error("vault tool returned no content");
}
