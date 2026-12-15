// Telegram client. grammY long polling only.
// Do not call the Telegram HTTP API from this process, and do not add another client.

import { Bot, GrammyError, type Context } from "grammy";
import type { BotCommand, Message, MessageEntity, ReplyParameters } from "grammy/types";

import type { ChatMessage } from "../agent/reply.ts";
import type { Enqueue } from "../conversation/queue.ts";
import type { ConversationHooks, IncomingTurn } from "../conversation/turn.ts";
import { allowOnly, type DropLog } from "./allowlist.ts";
import { registerCommands } from "./commands.ts";

export type Reply = (text: string, prior?: ChatMessage[]) => Promise<string>;

export type OutgoingOptions = {
  reply_parameters?: ReplyParameters;
};

export type FormattedApi = {
  sendRichMessage: (
    chatId: number,
    richMessage: { markdown: string; skip_entity_detection: true },
    other?: OutgoingOptions,
  ) => Promise<unknown>;
  sendMessage: (
    chatId: number,
    text: string,
    other?: OutgoingOptions,
  ) => Promise<unknown>;
};

const FAILURE_REPLY = "I couldn't complete that request. Please try again.";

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
  options: {
    allowedChatId: number;
    log?: DropLog;
    reply: Reply;
    enqueue?: Enqueue;
    conversation?: ConversationHooks;
  },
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
    const run = () => handleText(ctx, options);
    if (options.enqueue) await options.enqueue(run);
    else await run();
  });
  return bot;
}

export async function sendFormatted(
  api: FormattedApi,
  chatId: number,
  text: string,
  other?: OutgoingOptions,
): Promise<number | undefined> {
  try {
    return sentMessageId(await api.sendRichMessage(chatId, { markdown: text, skip_entity_detection: true }, other));
  } catch (err) {
    if (!isFormattingRejection(err)) throw err;
    return sentMessageId(await api.sendMessage(chatId, text, other));
  }
}

export function sentMessageId(sent: unknown): number | undefined {
  if (typeof sent !== "object" || sent === null || !("message_id" in sent)) return undefined;
  const id = sent.message_id;
  if (typeof id !== "number" || !Number.isInteger(id) || id <= 0) return undefined;
  return id;
}

async function handleText(
  ctx: Context,
  options: {
    reply: Reply;
    conversation?: ConversationHooks;
  },
): Promise<void> {
  const message = ctx.message;
  if (!message || !("text" in message) || typeof message.text !== "string") return;
  const replyParameters: ReplyParameters = {
    message_id: message.message_id,
    ...boundedQuote(message.text, message.entities),
  };
  try {
    const started = options.conversation
      ? options.conversation.begin(incomingTurn(message, message.text))
      : undefined;
    if (started?.status === "done") return;
    await reactSafely(ctx, "👀");
    const reply = started?.status === "ready"
      ? started.reply
      : await options.reply(message.text, started?.status === "pending" ? started.prior : undefined);
    if (started?.status === "pending") options.conversation?.stage(message.message_id, reply);
    const sentId = await sendFormatted(ctx.api, message.chat.id, reply, { reply_parameters: replyParameters });
    if (options.conversation) {
      try {
        if (sentId === undefined) throw new Error("telegram send did not return a message id");
        options.conversation.commit({
          messageId: sentId,
          text: reply,
          replyToId: message.message_id,
        });
      } catch (err) {
        logTelegramError("conversation", err);
      }
    }
  } catch (err) {
    logTelegramError("message", err);
    try {
      await sendFormatted(ctx.api, ctx.message.chat.id, FAILURE_REPLY, { reply_parameters: replyParameters });
    } catch (replyErr) {
      logTelegramError("failure reply", replyErr);
    }
    return;
  }
  await reactSafely(ctx, "👍");
}

function incomingTurn(message: Message, text: string): IncomingTurn {
  const parent = message.reply_to_message;
  const parentText = parent ? visibleText(parent) : "";
  const fromBot = parent !== undefined && "from" in parent && parent.from?.is_bot === true;
  return {
    messageId: message.message_id,
    text,
    receivedAt: new Date(message.date * 1000).toISOString(),
    replyTo: parent
      ? {
          messageId: parent.message_id,
          text: parentText,
          role: fromBot ? "assistant" : "user",
          receivedAt: new Date(parent.date * 1000).toISOString(),
        }
      : null,
  };
}

function visibleText(message: Message): string {
  if ("text" in message && typeof message.text === "string") return message.text;
  if ("caption" in message && typeof message.caption === "string") return message.caption;
  if ("rich_message" in message) return richPlainText(message.rich_message);
  return "";
}

function richPlainText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(richPlainText).join("");
  if (typeof value !== "object" || value === null) return "";
  if ("blocks" in value && Array.isArray(value.blocks)) {
    return value.blocks.map(richPlainText).filter((part) => part !== "").join("\n");
  }
  if ("text" in value) return richPlainText(value.text);
  return "";
}

function isFormattingRejection(err: unknown): err is GrammyError {
  if (!(err instanceof GrammyError) || err.error_code !== 400) return false;
  const description = err.description.toLowerCase();
  return description.includes("can't parse")
    || description.includes("rich_message_text_invalid")
    || description.includes("can't find end of");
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
