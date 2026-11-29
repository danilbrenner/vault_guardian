// Telegram client. grammY long polling only.
// Do not call the Telegram HTTP API from this process, and do not add another client.

import { Bot, type Context } from "grammy";
import type { BotCommand } from "grammy/types";

import { allowOnly, type DropLog } from "./allowlist.ts";
import { registerCommands } from "./commands.ts";

export type Reply = (text: string) => Promise<string>;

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
          quote: ctx.message.text,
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

export function startPolling(bot: {
  api: { setMyCommands: (commands: readonly BotCommand[]) => Promise<true> };
  start: () => Promise<void>;
}): Promise<void> {
  return registerCommands(bot).then(() => bot.start());
}
