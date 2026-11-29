// Telegram client. grammY long polling only.
// Do not call the Telegram HTTP API from this process, and do not add another client.

import { Bot, type Context } from "grammy";
import type { BotCommand, MessageEntity } from "grammy/types";

import { allowOnly, type DropLog } from "./allowlist.ts";
import { registerCommands } from "./commands.ts";

export type Reply = (text: string) => Promise<string>;

const MAX_QUOTE_LENGTH = 1_024;
const QUOTE_ENTITY_TYPES = new Set<MessageEntity["type"]>([
  "bold",
  "italic",
  "underline",
  "strikethrough",
  "spoiler",
  "custom_emoji",
  "date_time",
]);

export function createBot(
  token: string,
  options: { allowedChatId: number; log?: DropLog; reply: Reply },
): Bot {
  const bot = new Bot(token);
  bot.catch(({ error }) => logTelegramError("update", error));
  bot.use(async (_ctx, next) => {
    try {
      await next();
    } catch (err) {
      logTelegramError("update", err);
    }
  });
  bot.use(allowOnly(options.allowedChatId, options.log));
  bot.on("message:text", async (ctx) => {
    await reactSafely(ctx, "👀");
    try {
      const reply = await options.reply(ctx.message.text);
      await ctx.reply(reply, {
        reply_parameters: {
          message_id: ctx.message.message_id,
          ...boundedQuote(ctx.message.text, ctx.message.entities),
        },
      });
    } catch (err) {
      logTelegramError("message", err);
      try {
        await ctx.reply("I couldn't complete that request. Please try again.");
      } catch (replyErr) {
        logTelegramError("failure reply", replyErr);
      }
      return;
    }
    await reactSafely(ctx, "👍");
  });
  return bot;
}

async function reactSafely(ctx: Context, emoji: "👀" | "👍"): Promise<void> {
  try {
    await ctx.react(emoji);
  } catch (err) {
    logTelegramError("reaction", err);
  }
}

function logTelegramError(scope: string, err: unknown): void {
  const kind = err instanceof Error ? "Error" : "UnknownError";
  console.error(`telegram: ${scope} failed (${kind})`);
}

function boundedQuote(
  text: string,
  entities: MessageEntity[] | undefined,
): { quote: string; quote_entities?: MessageEntity[] } {
  const sourceEntities = entities ?? [];
  const end = quoteEnd(text, sourceEntities);
  const quote = text.slice(0, end);
  const quoteEntities = sourceEntities
    .filter((entity) => QUOTE_ENTITY_TYPES.has(entity.type) && entity.offset < end)
    .map((entity) => ({
      ...entity,
      length: Math.min(entity.length, end - entity.offset),
    }));
  if (quoteEntities.length === 0) return { quote };
  return { quote, quote_entities: quoteEntities };
}

function quoteEnd(text: string, entities: MessageEntity[]): number {
  let end = Math.min(text.length, MAX_QUOTE_LENGTH);
  end = beforeSurrogatePair(text, end);
  while (true) {
    const splitSpecialEntity = entities.find((entity) =>
      (entity.type === "custom_emoji" || entity.type === "date_time")
      && entity.offset < end
      && entity.offset + entity.length > end
    );
    if (!splitSpecialEntity) return end;
    end = beforeSurrogatePair(text, splitSpecialEntity.offset);
  }
}

function beforeSurrogatePair(text: string, end: number): number {
  if (
    end > 0
    && end < text.length
    && text.charCodeAt(end - 1) >= 0xd800
    && text.charCodeAt(end - 1) <= 0xdbff
    && text.charCodeAt(end) >= 0xdc00
    && text.charCodeAt(end) <= 0xdfff
  ) {
    return end - 1;
  }
  return end;
}

export async function startPolling(bot: {
  api: { setMyCommands: (commands: readonly BotCommand[]) => Promise<true> };
  start: () => Promise<void>;
  stop: () => void;
}, shutdownSignal?: AbortSignal): Promise<void> {
  if (shutdownSignal?.aborted) return;
  await registerCommands(bot);
  if (shutdownSignal?.aborted) return;

  const stop = () => bot.stop();
  shutdownSignal?.addEventListener("abort", stop, { once: true });
  try {
    if (shutdownSignal?.aborted) stop();
    await bot.start();
  } finally {
    shutdownSignal?.removeEventListener("abort", stop);
  }
}
