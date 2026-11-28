// Important items live in a CSV file. Not SQLite.

import { randomUUID } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";

import Papa from "papaparse";
import { z } from "zod";

const importantIdSchema = z.string().trim().min(1, "item id is required");

export const importantItemSchema = z.strictObject({
  id: importantIdSchema,
  note: z.string().default(""),
});

export type ImportantItem = z.infer<typeof importantItemSchema>;

const HEADER = ["id", "note"];
const csvHeaderSchema = z.tuple([z.literal("id"), z.literal("note")]);
const saveImportantInputSchema = z.array(z.strictObject({
  id: importantIdSchema,
  note: z.string().optional(),
}));

export async function listImportant(file: string): Promise<ImportantItem[]> {
  return readItems(file);
}

export async function saveImportant(
  file: string,
  input: Array<{ id: string; note?: string }>,
): Promise<ImportantItem[]> {
  const entries = saveImportantInputSchema.parse(input);
  const ids = entries.map((item) => item.id);
  if (new Set(ids).size !== ids.length) throw new Error("important item ids must be unique");
  const items = entries.map((entry) => importantItemSchema.parse(entry));
  await writeItems(file, items);
  return items;
}

async function readItems(file: string): Promise<ImportantItem[]> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    // A missing store is the normal empty state; readFile avoids a racy exists-then-read check.
    if (isNotFound(err)) return [];
    throw err;
  }
  if (text.trim() === "") return [];
  const parsed = Papa.parse<Record<string, string>>(text, {
    delimiter: ",",
    header: true,
    skipEmptyLines: true,
  });
  if (parsed.errors.length > 0)
    throw new Error("important CSV is invalid");
  if (!csvHeaderSchema.safeParse(parsed.meta.fields ?? []).success)
    throw new Error("important CSV header is invalid");
  const items = z.array(importantItemSchema).safeParse(parsed.data);
  if (!items.success)
    throw new Error("important CSV row is invalid");
  return items.data;
}

async function writeItems(file: string, items: ImportantItem[]): Promise<void> {
  const body = Papa.unparse({
    fields: HEADER,
    data: items.map((item) => [item.id, item.note]),
  }, { newline: "\n" }) + "\n";
  // Write beside the destination, then atomically replace it to avoid partial/corrupt CSV on failure.
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(tmp, body, "utf8");
  await rename(tmp, file);
}

function isNotFound(err: unknown): boolean {
  return typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT";
}
