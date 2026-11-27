// Public login fields from the MCP server. No password, raw username, or pwned count.

export const STRENGTHS = ["VeryWeak", "Weak", "Moderate", "Strong", "VeryStrong"] as const;

export type Strength = (typeof STRENGTHS)[number];

export type Login = {
  id: string;
  name: string;
  masked_username: string;
  folder: string | null;
  age_days: number;
  length: number;
  entropy: number;
  strength: Strength;
  hash: string;
};

export type ToolResult = {
  isError?: boolean;
  structuredContent?: unknown;
  content?: Array<{ type: string; text?: string }>;
};

export function loginsFromList(result: ToolResult): Login[] {
  const body = readToolJson(result);
  if (!body || typeof body !== "object") {
    throw new Error("list_items returned no items");
  }
  const items = (body as { items?: unknown }).items;
  if (items == null) return [];
  if (!Array.isArray(items)) throw new Error("list_items returned no items");
  return items.map(parseLogin);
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

function parseLogin(value: unknown): Login {
  if (!value || typeof value !== "object") throw new Error("vault item is not an object");
  const raw = value as Record<string, unknown>;
  if (typeof raw.id !== "string" || raw.id === "" || typeof raw.name !== "string") {
    throw new Error("vault item is missing id or name");
  }
  if (typeof raw.strength !== "string" || !STRENGTHS.includes(raw.strength as Strength)) {
    throw new Error("vault item has no strength");
  }
  return {
    id: raw.id,
    name: raw.name,
    masked_username: typeof raw.masked_username === "string" ? raw.masked_username : "",
    folder: typeof raw.folder === "string" ? raw.folder : null,
    age_days: numberField(raw.age_days),
    length: numberField(raw.length),
    entropy: numberField(raw.entropy),
    strength: raw.strength as Strength,
    hash: typeof raw.hash === "string" ? raw.hash : "",
  };
}

function numberField(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
