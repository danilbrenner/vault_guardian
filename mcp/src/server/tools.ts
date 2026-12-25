import type { Context } from "@opentelemetry/api";
import { z } from "zod";
import type { VaultCache } from "../cache/cache.ts";
import type { ImportantStore } from "../important/important-store.ts";
import type { MasterPasswordStore } from "../master-password/store.ts";
import { BwCommandError, BwOutputError } from "../bw/cli.ts";
import { importantIdSchema, masterPasswordMetricsSchema, type Login } from "../model/model.ts";
import { filterLogins, findDuplicateGroups } from "./filters.ts";
import { markSpanFailed, recordToolFailure, startTool } from "../telemetry/telemetry.ts";

type MasterPasswordRead = ReturnType<MasterPasswordStore["readCurrent"]>;
export type MasterPasswordReader = () => MasterPasswordRead;

const nullableText = z.union([z.null(), z.string()]);
const integer = z.number().refine(Number.isInteger).meta({ type: "integer" });
const loginFields = {
  id: z.string(),
  name: z.string(),
  username: z.string(),
  folder: nullableText,
};
const login = z.strictObject({
  ...loginFields,
  age_days: integer,
  length: integer,
  entropy: z.number(),
  strength: z.string(),
  hash: z.string(),
});
const noArgs = z.strictObject({});
const listItemsArgs = z.strictObject({
  filter: z.enum(["all", "weak", "duplicate", "important", "not_important"]).optional(),
  min_age_days: integer.optional(),
});
const listImportantArgs = z.strictObject({
  filter: z.enum(["all", "weak", "duplicate"]).optional(),
  min_age_days: integer.optional(),
});
const importantId = importantIdSchema.describe("Bitwarden item id");

type ToolContext = { signal: AbortSignal; parent: Context; logToolFailure: ToolFailureLogger };
type ImportantLogin = Login & { note: string };
type VulnerableStrength = Extract<Login["strength"], "Moderate" | "Weak" | "VeryWeak">;
export type ToolFailureFields = {
  tool: string;
  error_type: "BwCommandError" | "BwOutputError" | "Error" | "UnknownError";
  trace_id?: string;
  bw_command?: string;
  bw_failure?: "exit" | "runner" | "output";
  bw_exit_code?: number;
  bw_output_failure?: "invalid_json" | "invalid_shape";
  bw_output_fields?: string[];
  bw_output_issue_codes?: string[];
  bw_status_output?: string;
  stack?: string;
};
export type ToolFailureLogger = (fields: ToolFailureFields) => void;

export function vaultTools(
  cache: VaultCache,
  important: ImportantStore,
  readMasterPassword?: MasterPasswordReader,
) {
  return [
    tool("ping", "Check that the Vault Guardian MCP server is running.",
      noArgs,
      z.strictObject({ status: z.string().describe("ok when the server is running") }),
      () => ({ status: "ok" })),
    tool("get_master_password_metrics", "Get metrics for the configured master password. Does not verify the password or trigger a check.",
      noArgs,
      masterPasswordMetricsSchema,
      () => {
        const current = readMasterPassword?.();
        if (!current) throw new ToolError("master password metrics unavailable");
        const { snapshot, last_checked_at, check_status } = current;
        return {
          age_days: Math.max(0, Math.floor((Date.now() - Date.parse(snapshot.observed_at)) / 86_400_000)),
          length: snapshot.length,
          entropy: snapshot.entropy,
          strength: snapshot.strength,
          previously_used: snapshot.previously_used,
          observed_at: snapshot.observed_at,
          last_checked_at,
          check_status,
        };
      }),
    tool("list_items", "List cached vault items and password metrics. Refreshes once if the cache has never been synced.",
      listItemsArgs,
      z.strictObject({ items: z.union([z.null(), z.array(login)]) }),
      async (input, { signal, parent }) => {
        const items = await cache.listItems(signal, parent);
        const importantIds = input.filter === "important" || input.filter === "not_important"
          ? new Set(important.list().map(({ id }) => id))
          : undefined;
        return { items: filterLogins(items, input, importantIds) };
      }),
    tool("list_important", "List important vault items with their custom notes. Refreshes once if the cache has never been synced.",
      listImportantArgs,
      z.strictObject({ items: z.array(login.extend({ note: z.string() })) }),
      async (input, { signal, parent }) => {
        const items = filterLogins(await cache.listItems(signal, parent), input);
        return { items: joinImportant(items, important) };
      }),
    tool("list_important_vulnerabilities", "List important vault items with passwords below Strong. Refreshes once if the cache has never been synced.",
      noArgs,
      z.strictObject({ items: z.array(login.extend({ note: z.string() })) }),
      async (_, { signal, parent }) => ({
        items: joinImportant(await cache.listItems(signal, parent), important).filter(isVulnerable),
      })),
    tool("add_important", "Mark a vault item important. Replaces its note; omit the note to clear it.",
      z.strictObject({ id: importantId, note: z.string().optional() }),
      z.strictObject({ id: z.string(), note: z.string() }),
      async ({ id, note = "" }, { signal, parent }) => {
        const items = await cache.listItems(signal, parent);
        if (!items.some((item) => item.id === id)) throw new ToolError("item not found");
        signal.throwIfAborted();
        return important.add(id, note);
      }),
    tool("forget_important", "Remove an important mark and its note. Succeeds if the item is not marked.",
      z.strictObject({ id: importantId }),
      z.strictObject({ id: z.string() }),
      ({ id }) => {
        important.forget(id);
        return { id };
      }),
    tool("get_item", "Get one cached vault item by id. Does not sync.",
      z.strictObject({ id: z.string().describe("Bitwarden item id") }),
      login,
      ({ id }) => {
        if (id === "") throw new ToolError("item id is required");
        const item = cache.getItem(id);
        if (!item) throw new ToolError("item not found");
        return item;
      }),
    tool("get_duplicates", "List groups of logins with duplicate passwords.",
      z.strictObject({ min_count: integer.optional() }),
      z.array(z.strictObject({
        hash: z.string(),
        count: integer,
        logins: z.array(z.strictObject(loginFields)),
      })),
      async ({ min_count }, { signal, parent }) => findDuplicateGroups(await cache.listItems(signal, parent), min_count)),
    tool("force_sync", "Refresh the vault cache. Returns the sync time and item count.",
      noArgs,
      z.strictObject({
        synced_at: z.string().describe("ISO 8601 time of the sync"),
        items_count: integer.describe("number of items now in the cache"),
      }),
      async (_, { signal, parent }) => {
        const { syncedAt, itemsCount } = await cache.forceSync(signal, parent);
        return { synced_at: timestamp(syncedAt), items_count: itemsCount };
      }),
    tool("cache_status", "Report cache age and Bitwarden CLI status. Does not sync.",
      noArgs,
      z.strictObject({
        last_sync: nullableText.describe("ISO 8601 time of the last sync, or null if the cache has never synced"),
        cache_age_minutes: integer.describe("minutes since the last sync"),
        items_in_cache: integer.describe("number of items in the cache"),
        bw_status: z.string().describe("Bitwarden CLI status: unauthenticated, locked, or unlocked"),
      }),
      async (_, { signal }) => {
        const { lastSync, ageMinutes, items, bwStatus } = await cache.status(signal);
        return {
          last_sync: lastSync === null ? null : timestamp(lastSync),
          cache_age_minutes: ageMinutes,
          items_in_cache: items,
          bw_status: bwStatus,
        };
      }),
  ];
}

function tool<Input extends z.ZodType, Output extends z.ZodType>(
  name: string,
  description: string,
  input: Input,
  output: Output,
  run: (args: z.output<Input>, context: ToolContext) => z.input<Output> | Promise<z.input<Output>>,
) {
  return {
    spec: {
      name,
      description,
      inputSchema: wireSchema(input),
      outputSchema: wireSchema(output),
    },
    async call(args: unknown, context: ToolContext) {
      const span = startTool(context.parent, name);
      try {
        const parsed = input.safeParse(args);
        if (!parsed.success) {
          markSpanFailed(span, "Invalid tool arguments");
          return toolError("invalid tool arguments");
        }
        try {
          const value = output.parse(await run(parsed.data, context));
          return {
            content: [{ type: "text", text: JSON.stringify(value) }],
            structuredContent: value,
          };
        } catch (error) {
          markSpanFailed(span, `${name} failed`);
          // CLI stderr, model validation errors, and vault fields stay internal.
          if (!(error instanceof ToolError)) {
            const fields: ToolFailureFields = {
              tool: name,
              error_type: error instanceof BwCommandError
                ? "BwCommandError"
                : error instanceof BwOutputError
                  ? "BwOutputError"
                  : error instanceof Error ? "Error" : "UnknownError",
            };
            const stack = errorStack(error);
            if (stack) fields.stack = stack;
            const traceId = recordToolFailure(context.parent, span);
            if (traceId) fields.trace_id = traceId;
            if (error instanceof BwCommandError) {
              fields.bw_command = error.command;
              fields.bw_failure = error.failure;
              if (error.exitCode !== undefined) fields.bw_exit_code = error.exitCode;
            } else if (error instanceof BwOutputError) {
              fields.bw_command = error.command;
              fields.bw_failure = "output";
              fields.bw_output_failure = error.failure;
              if (error.fields.length > 0) fields.bw_output_fields = error.fields;
              if (error.issueCodes.length > 0) fields.bw_output_issue_codes = error.issueCodes;
              if (error.safeOutput !== undefined) fields.bw_status_output = error.safeOutput;
            }
            context.logToolFailure(fields);
          }
          return toolError(error instanceof ToolError ? error.message : `${name} failed`);
        }
      } finally {
        span.end();
      }
    },
  };
}

function errorStack(error: unknown): string | undefined {
  if (!(error instanceof Error) || !error.stack) return undefined;
  const frames = error.stack
    .split("\n")
    .slice(1)
    .filter((line) => /^\s+at /.test(line))
    .slice(0, 8);
  return frames.length > 0 ? frames.join("\n") : undefined;
}

function wireSchema(schema: z.ZodType) {
  const { $schema: _, ...json } = z.toJSONSchema(schema);
  // Keep the Go server's anyOf form for nullable fields.
  return JSON.parse(JSON.stringify(json, (_key, value) => {
    if (!Array.isArray(value?.type) || !value.type.includes("null")) return value;
    const { type, ...rest } = value;
    return { ...rest, anyOf: type.map((branch: string) => ({ type: branch })) };
  })) as typeof json;
}

class ToolError extends Error {}

function joinImportant(items: readonly Login[], important: ImportantStore): ImportantLogin[] {
  const notes = new Map(important.list().map(({ id, note }) => [id, note]));
  return items.flatMap((item) => {
    const note = notes.get(item.id);
    return note === undefined ? [] : [{ ...item, note }];
  });
}

function isVulnerable(item: ImportantLogin): item is ImportantLogin & { strength: VulnerableStrength } {
  return item.strength === "Moderate" || item.strength === "Weak" || item.strength === "VeryWeak";
}

function toolError(text: string) {
  return { content: [{ type: "text", text }], isError: true };
}

function timestamp(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}
