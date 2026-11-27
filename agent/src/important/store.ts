// Critical items live in a CSV file. Not SQLite.

import { readFile, rename, writeFile } from "node:fs/promises";

export type CriticalItem = {
  id: string;
  note: string;
  allowWeak: boolean;
};

export type UpsertImportant = {
  id: string;
  note?: string;
  allowWeak?: boolean;
};

const HEADER = "id,note,allow_weak";
const tails = new Map<string, Promise<unknown>>();

export async function listImportant(file: string): Promise<CriticalItem[]> {
  return exclusive(file, () => readItems(file));
}

export async function upsertImportant(file: string, input: UpsertImportant): Promise<CriticalItem> {
  if (input.id.trim() === "") throw new Error("item id is required");
  return exclusive(file, async () => {
    const items = await readItems(file);
    const index = items.findIndex((item) => item.id === input.id);
    const saved: CriticalItem = index === -1
      ? {
          id: input.id,
          note: input.note ?? "",
          allowWeak: input.allowWeak ?? false,
        }
      : {
          id: input.id,
          note: input.note ?? items[index]?.note ?? "",
          allowWeak: input.allowWeak ?? items[index]?.allowWeak ?? false,
        };
    if (index === -1) items.push(saved);
    else items[index] = saved;
    await writeItems(file, items);
    return saved;
  });
}

export async function deleteImportant(file: string, id: string): Promise<boolean> {
  return exclusive(file, async () => {
    const items = await readItems(file);
    const next = items.filter((item) => item.id !== id);
    if (next.length === items.length) return false;
    await writeItems(file, next);
    return true;
  });
}

async function readItems(file: string): Promise<CriticalItem[]> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if (isNotFound(err)) return [];
    throw err;
  }
  if (text.trim() === "") return [];
  const rows = parseRows(text);
  const [header, ...rest] = rows;
  if (!header || header.join(",") !== HEADER) {
    throw new Error("important CSV header is invalid");
  }
  return rest.filter((row) => row.some((cell) => cell !== "")).map(parseItem);
}

async function writeItems(file: string, items: CriticalItem[]): Promise<void> {
  const body = [HEADER, ...items.map(encodeItem)].join("\n") + "\n";
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, body, "utf8");
  await rename(tmp, file);
}

function parseItem(row: string[]): CriticalItem {
  if (row.length !== 3) throw new Error("important CSV row is invalid");
  const [id, note, allow] = row;
  if (!id) throw new Error("important CSV row is missing an id");
  if (allow !== "true" && allow !== "false") {
    throw new Error("allow_weak must be true or false");
  }
  return { id, note: note ?? "", allowWeak: allow === "true" };
}

function encodeItem(item: CriticalItem): string {
  return [item.id, item.note, item.allowWeak ? "true" : "false"].map(quote).join(",");
}

function quote(value: string): string {
  if (/[",\n\r]/.test(value)) return `"${value.replaceAll("\"", "\"\"")}"`;
  return value;
}

function parseRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === "\"") {
        if (text[i + 1] === "\"") {
          cell += "\"";
          i++;
        } else {
          quoted = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === "\"") {
      quoted = true;
      continue;
    }
    if (ch === ",") {
      row.push(cell);
      cell = "";
      continue;
    }
    if (ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      continue;
    }
    if (ch === "\r") continue;
    cell += ch;
  }
  if (cell !== "" || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

function exclusive<T>(file: string, fn: () => Promise<T>): Promise<T> {
  const previous = tails.get(file) ?? Promise.resolve();
  const run = previous.then(fn, fn);
  tails.set(file, run.then(() => undefined, () => undefined));
  return run;
}

function isNotFound(err: unknown): boolean {
  return typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT";
}
