# Vault Guardian

Vault Guardian is a personal assistant that keeps an eye on your Bitwarden vault and tells you which passwords need attention.

It never sees or shows your actual passwords. It only looks at things like age and strength, then sends practical recommendations.

You talk to it in Telegram. Mark the accounts that matter most, and it will check them daily and send a weekly report focused on those items.

## Telegram

The bot answers one private chat. Set `ALLOWED_CHAT_ID` to your Telegram user id. In a private chat with the bot, the chat id is your user id.

Find it before the first run:

- Message [@userinfobot](https://t.me/userinfobot) and use the `Id` it replies with.
- Or message your bot, leave Vault Guardian stopped, and read `message.chat.id` from `getUpdates`. Do not run long polling and `getUpdates` at the same time.

```bash
curl -s "https://api.telegram.org/bot$TOKEN/getUpdates"
```

A group or channel has its own id, usually a negative number. Your user id will not match it.

The bot does not start without `ALLOWED_CHAT_ID`. After it is running, a message from any other chat is ignored and that chat id is logged.

Each message in that chat gets one completed reply. The bot does not stream. A reply continues that chain, and the model sees the whole path. A message that is not a reply has no prior context. Chains are stored in `vault-guardian.db` next to the important-item CSV and survive a restart. Set `OPENAI_API_KEY` and `OPENAI_MODEL` in `agent/.env`. Copy `agent/.env.example` to `agent/.env`. The process does not start if either value is missing. It never asks for a password.

`/help`, `/start`, `/sync`, and `/status` are answered without a model call. There is still no separate command handler. `/report`, `/important`, `/forget`, and other text go to the model.

Set `MCP_BASE_URL` to the MCP server origin, such as `http://localhost:8080`. The agent uses Streamable HTTP at `/mcp`. It has no Bitwarden credentials and does not read the MCP secret files.

Important item ids and optional notes are stored in the CSV at `IMPORTANT_PATH`. `/important` and `/forget` are still ordinary messages; provide item ids (the agent can look them up from the vault if you provide names). The model reads the full list and saves a complete replacement; omitted items are removed, and an empty list clears it. Notes provide non-secret context, so the model should preserve notes for entries it keeps. Strength below Strong on an important item is a critical issue. Age is shown as context and is not an issue by itself. Other items are ignored.

A report looks like this when an important item has a critical issue:

```
🔐 Vault Guardian — Report

Total items: 247
Important: 8

⚠️ Critical issues in important items (1):

1. GitHub (d***l@gmail.com)
   • Strength: Weak
   • Age: 640 days
   • Recommendation: change
```

If all important items are fine, the report says `✅ Important — all good` instead. The bot never asks for a password.

A daily check runs at 08:00 local time. It sends a message only when the set of critical findings changes. Age alone does not count. A weekly report is sent every Monday at 08:00 through the same path as `/report`. Set `DAILY_CRON` and `WEEKLY_CRON` to valid node-cron expressions to change the schedules. An invalid value stops the process.

## Langfuse prompts

For managed prompts, set `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`, and `LANGFUSE_BASE_URL` for your Langfuse instance in `agent/.env` (local) or the root `.env` (Compose). Create these text prompts in the same Langfuse project that receives the traces, and label each active version `production`:

| Prompt name | Starting text |
| --- | --- |
| `vault-guardian-system` | [`agent/src/prompts/system-prompt.md`](agent/src/prompts/system-prompt.md) |
| `vault-guardian-report` | [`agent/src/prompts/report-prompt.md`](agent/src/prompts/report-prompt.md) |

The agent caches each fetched version for 60 seconds. It uses the bundled text when configuration is missing or a fetch fails, including after a five-second timeout. A generation using the managed system prompt links to its version. For reports, the model loads the format through `get_report_prompt`. Prompt fetching is independent of the OTLP collector.

## MCP server

The MCP server uses Streamable HTTP at `http://localhost:8080/mcp` by default. For local development, use Node.js 22.18 or newer and run `npm ci` in `mcp/`. Copy `mcp/.env.example` to `mcp/.env`, then run `just run-mcp` from the repo root. It sources `mcp/.env` before starting the server. Set `MCP_ADDR` to change the listen address. `BW_DATA_DIR`, `BW_SECRETS_DIR`, and `IMPORTANT_DB` override the defaults `/var/lib/bw`, `/run/secrets`, and `/var/lib/important/important.db`. The MCP needs write access to the Bitwarden data directory and the SQLite database directory. To inspect a running server, use `just inspect-mcp`. The endpoint has no authentication, so keep it on a trusted network and do not expose it publicly.

## Docker Compose deployment

The Compose deployment builds both application images locally. The MCP service owns separate volumes for Bitwarden CLI data and its SQLite important-item database. It reads the three Bitwarden credentials from Docker secret files. The agent has its own volume for its conversation database and important-item CSV. Neither service publishes a port on the host.

1. Copy `.env.example` to `.env` and fill in `TELEGRAM_BOT_TOKEN`, `ALLOWED_CHAT_ID`, `OPENAI_API_KEY`, and `OPENAI_MODEL`. The cron values are optional and default to 08:00 daily and 08:00 Monday.
2. Create `secrets/bw_client_id`, `secrets/bw_client_secret`, and `secrets/bw_master_password`. Put one Bitwarden credential in each file. Keep these files private; the `secrets/` directory is git-ignored.
3. Build and start the services:

   ```sh
   docker compose build
   docker compose up -d
   ```

4. Check service logs with `docker compose logs -f agent mcp`; stop the deployment with `docker compose down`. Named volumes preserve service data across restarts. `docker compose down -v` removes those volumes and their data.

The services use a private Compose bridge with no published ports. They still need outbound network access: the MCP must reach Bitwarden, and the agent must reach Telegram and the configured OpenAI provider. Do not publish an MCP or inspector port.

The sample OTLP collector is opt-in rather than commented out or left unconfigured. To use it, uncomment `OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318` in the root `.env`, then start the deployment with the telemetry profile:

```sh
docker compose --profile telemetry up -d
```

The collector reads `otel-collector-config.yml`, accepts OTLP/HTTP traces on the private Compose network, and prints them with the debug exporter. Inspect them with `docker compose logs -f otel-collector`. The collector is not started by default; with the endpoint unset, both applications start without configuring an exporter. No collector port is published to the host. The sample debug exporter is for local inspection; replace it with your chosen trace backend for persistent or production observability.
