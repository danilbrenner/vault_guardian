// Langfuse prompt loading is independent of the OTLP exporter configuration.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const directory = path.dirname(fileURLToPath(import.meta.url));

const SYSTEM_PROMPT_NAME = "vault-guardian-system";
const REPORT_PROMPT_NAME = "vault-guardian-report";
export const PRODUCTION_PROMPT_LABEL = "production";

const PROMPT_TIMEOUT_MS = 5_000;
const SUCCESS_CACHE_TTL_MS = 60_000;
const FALLBACK_CACHE_TTL_MS = 5_000;

export type LoadedPrompt =
  | { text: string; version: null }
  | { text: string; version: number; promptName: string };

export type PromptClientConfig = {
  baseUrl?: string;
  publicKey?: string;
  secretKey?: string;
};

export interface PromptLoader {
  loadSystemPrompt: () => Promise<LoadedPrompt>;
  loadReportPrompt: () => Promise<LoadedPrompt>;
}

export type PromptClientDependencies = {
  fetch?: typeof fetch;
  now?: () => number;
};

type PromptResponse = {
  name: string;
  type: "text";
  prompt: string;
  version: number;
};

export function createPromptClient(
  config: PromptClientConfig,
  dependencies: PromptClientDependencies = {},
): PromptLoader {
  return new PromptClient(config, dependencies);
}

const SYSTEM_PROMPT_FALLBACK = readPromptFile("system-prompt.md");
const MASTER_PASSWORD_INSTRUCTIONS = readPromptFile("master-password-instructions.md");
const REPORT_PROMPT_FALLBACK = readPromptFile("report-prompt.md");

class PromptClient implements PromptLoader {
  private readonly fetcher: typeof fetch;
  private readonly now: () => number;
  private readonly config: NormalizedConfig;
  private readonly cache = new Map<string, { prompt: LoadedPrompt; expiresAt: number }>();
  private readonly inFlight = new Map<string, Promise<LoadedPrompt>>();

  constructor(config: PromptClientConfig, dependencies: PromptClientDependencies) {
    this.fetcher = dependencies.fetch ?? fetch;
    this.now = dependencies.now ?? Date.now;
    this.config = normalizeConfig(config);
  }

  loadSystemPrompt(): Promise<LoadedPrompt> {
    return this.load(SYSTEM_PROMPT_NAME, withMasterPasswordInstructions(SYSTEM_PROMPT_FALLBACK));
  }

  loadReportPrompt(): Promise<LoadedPrompt> {
    return this.load(REPORT_PROMPT_NAME, REPORT_PROMPT_FALLBACK);
  }

  private load(name: string, fallback: string): Promise<LoadedPrompt> {
    const currentTime = this.now();
    const cached = this.cache.get(name);
    if (cached && cached.expiresAt > currentTime) return Promise.resolve(cached.prompt);

    const pending = this.inFlight.get(name);
    if (pending) return pending;

    const loaded = fetchPrompt(name, fallback, this.config, this.fetcher)
      .then((prompt) => {
        const ttl = prompt.version === null ? FALLBACK_CACHE_TTL_MS : SUCCESS_CACHE_TTL_MS;
        this.cache.set(name, { prompt, expiresAt: this.now() + ttl });
        return prompt;
      })
      .finally(() => this.inFlight.delete(name));
    this.inFlight.set(name, loaded);
    return loaded;
  }
}

type NormalizedConfig = {
  baseUrl: URL | null;
  publicKey?: string;
  secretKey?: string;
};

function trimToUndefined(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function normalizeConfig(config: PromptClientConfig): NormalizedConfig {
  const baseUrlValue = trimToUndefined(config.baseUrl);
  const publicKey = trimToUndefined(config.publicKey);
  const secretKey = trimToUndefined(config.secretKey);
  if (!baseUrlValue || !publicKey || !secretKey) {
    return { baseUrl: null, publicKey, secretKey };
  }

  try {
    const baseUrl = new URL(baseUrlValue);
    if (
      (baseUrl.protocol !== "http:" && baseUrl.protocol !== "https:")
      || baseUrl.username !== ""
      || baseUrl.password !== ""
      || baseUrl.search !== ""
      || baseUrl.hash !== ""
      || baseUrlValue.includes("?")
      || baseUrlValue.includes("#")
    ) {
      return { baseUrl: null, publicKey, secretKey };
    }
    return { baseUrl, publicKey, secretKey };
  } catch {
    return { baseUrl: null, publicKey, secretKey };
  }
}

async function fetchPrompt(
  name: string,
  fallback: string,
  config: NormalizedConfig,
  fetcher: typeof fetch,
): Promise<LoadedPrompt> {
  const { baseUrl, publicKey, secretKey } = config;
  if (!baseUrl || !publicKey || !secretKey) return { text: fallback, version: null };

  try {
    const url = new URL(baseUrl.href);
    const prefix = url.pathname.replace(/\/+$/, "");
    url.pathname = `${prefix}/api/public/v2/prompts/${encodeURIComponent(name)}`;
    url.searchParams.set("label", PRODUCTION_PROMPT_LABEL);
    const response = await fetcher(url, {
      headers: {
        Authorization: `Basic ${Buffer.from(`${publicKey}:${secretKey}`).toString("base64")}`,
      },
      redirect: "error",
      signal: AbortSignal.timeout(PROMPT_TIMEOUT_MS),
    });
    if (!response.ok) {
      try {
        await response.body?.cancel();
      } catch {
        // A failed response is already falling back; cancellation is best-effort.
      }
      return { text: fallback, version: null };
    }

    const body: unknown = await response.json();
    if (!isPromptResponse(body, name)) return { text: fallback, version: null };
    return {
      text: name === SYSTEM_PROMPT_NAME
        ? withMasterPasswordInstructions(body.prompt)
        : body.prompt,
      version: body.version,
      promptName: body.name,
    };
  } catch {
    // A prompt service outage must not prevent the local agent from answering.
    return { text: fallback, version: null };
  }
}

function withMasterPasswordInstructions(prompt: string): string {
  return `${prompt}\n\n${MASTER_PASSWORD_INSTRUCTIONS}`;
}

function isPromptResponse(value: unknown, requestedName: string): value is PromptResponse {
  if (typeof value !== "object" || value === null) return false;
  const prompt = value as Record<string, unknown>;
  return prompt.name === requestedName
    && prompt.type === "text"
    && typeof prompt.prompt === "string"
    && prompt.prompt.trim().length > 0
    && Number.isSafeInteger(prompt.version)
    && (prompt.version as number) > 0;
}

function readPromptFile(name: string): string {
  return readFileSync(path.join(directory, name), "utf8").trim();
}

export const defaultPromptLoader = createPromptClient({});
