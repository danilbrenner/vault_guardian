// Telegram client. grammY long polling only.
// Do not call the Telegram HTTP API from this process, and do not add another client.

import { Bot, GrammyError, type Context } from "grammy";
import type { BotCommand, Message, MessageEntity, ReplyParameters } from "grammy/types";

import type { ChatMessage } from "../agent/reply.ts";
import type { MessageAnswer, MessageDraft } from "../agent/messages.ts";
import type { Queue } from "../conversation/queue.ts";
import type { ConversationStore, IncomingMessage, Turn } from "../conversation/store.ts";
import { allowOnly, type DropLog } from "./allowlist.ts";
import { registerCommands } from "./commands.ts";

export type Reply = (
  text: string,
  prior?: ChatMessage[],
  draft?: MessageDraft,
) => Promise<string | MessageAnswer>;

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
    queue?: Queue;
    conversation?: ConversationStore;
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
    if (options.queue) await options.queue.enqueue(run);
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
    conversation?: ConversationStore;
  },
): Promise<void> {
  const message = ctx.message;
  if (!message || !("text" in message) || typeof message.text !== "string") return;
  const replyParameters: ReplyParameters = {
    message_id: message.message_id,
    ...boundedQuote(message.text, message.entities),
  };
  let replySent = false;

  try {
    const turn = beginTurn(options.conversation, incomingMessage(message, message.text));
    if (!turn) return;

    await reactSafely(ctx, "👀");

    const answer = asAnswer(await options.reply(message.text, turn.prior, turn.draft));
    if (answer.stage) turn.stage?.(answer.text);

    const sentId = await sendFormatted(ctx.api, message.chat.id, answer.text, { reply_parameters: replyParameters });
    replySent = true;

    try {
      answer.accepted();
    } finally {
      if (turn.commit) {
        if (sentId === undefined) throw new Error("telegram send did not return a message id");
        turn.commit({ messageId: sentId, text: answer.text });
      }
    }

    await reactSafely(ctx, "👍");
  } catch (err) {
    logTelegramError("message", err);
    if (!replySent) {
      try {
        await sendFormatted(ctx.api, ctx.message.chat.id, FAILURE_REPLY, { reply_parameters: replyParameters });
      } catch (replyErr) {
        logTelegramError("failure reply", replyErr);
      }
    }
  }
}

function asAnswer(result: string | MessageAnswer): MessageAnswer {
  if (typeof result === "string") return { text: result, stage: true, accepted() {} };
  return result;
}

const untrackedTurn: Turn = {};

function beginTurn(conversation: ConversationStore | undefined, incoming: IncomingMessage): Turn | undefined {
  if (!conversation) return untrackedTurn;
  return conversation.begin(incoming);
}

function incomingMessage(message: Message, text: string): IncomingMessage {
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
  console.error(`telegram: ${scope} failed`, err);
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
