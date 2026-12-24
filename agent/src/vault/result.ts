export type ToolResult = {
  isError?: boolean;
  structuredContent?: unknown;
  content?: Array<{ type: string; text?: string }>;
};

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
