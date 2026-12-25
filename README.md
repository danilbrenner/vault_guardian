# Vault Guardian

Vault Guardian is a personal assistant that keeps an eye on your Bitwarden vault and tells you which passwords need attention.

The Telegram agent never sees or shows your actual vault passwords. It works with metadata and derived metrics from the MCP, then sends practical recommendations.

You talk to it in Telegram. Mark the accounts that matter most, and it will check them daily and weekly, reporting current critical problems and highlighting changes.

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

The bot sends one completed reply at a time and does not stream. A reply continues that chain, and the model sees the whole path. A message that is not a reply has no prior context. Chains and report memory are stored in `vault-guardian.db` under `AGENT_DATA_DIR` and survive a restart. Copy `agent/.env.example` to `agent/.env`; that example sets `AGENT_DATA_DIR=./data`. If the variable is unset, the default is `/var/lib/vault-guardian`. Compose sets that path. An absolute value must be under `/var`. Report memory belongs to `ALLOWED_CHAT_ID`; changing that chat does not reuse the previous vulnerability IDs. Set `OPENAI_API_KEY` and `OPENAI_MODEL` in `agent/.env`. Copy `agent/.env.example` to `agent/.env`. The process does not start if either value is missing. It never asks for a password.

`/help`, `/start`, `/sync`, and `/status` are answered without a model call. `/important`, `/forget`, and other text go to the model. `/report` always generates and sends a report.

Set `MCP_BASE_URL` to the MCP server origin, such as `http://localhost:8080`. The agent uses Streamable HTTP at `/mcp`. It has no Bitwarden credentials and does not read the MCP secret files.

Important items and optional notes are stored by the MCP in its SQLite database. `/important` and `/forget` remain ordinary messages handled by the model; provide item ids, or identify items by name so the agent can look them up. The model marks or removes items one id at a time. Existing CSV marks are not imported: mark the items you want again after upgrading. Notes are optional, non-secret context. Supplying a note replaces the saved note; omitting it clears the note. Strength below Strong on an important item is a critical issue. Age is shown as context and is not an issue by itself. Other items are ignored.

A report looks like this when an important item has a critical issue:

```
🔐 Vault Guardian — Report

Total items: 247
Important: 8

⚠️ Critical issues in important items (1):

1. GitHub (login@example.test)
   • Strength: Weak
   • Age: 640 days
   • Recommendation: change
```

If all important items are fine, the report says `✅ Important — all good` instead. The bot never asks for a password.

The daily check runs at 08:00 local time and the weekly check runs every Monday at 08:00. Both refresh the vault, then always generate and send reports. They share report memory with `/report`; the current set of vulnerable important-item IDs is used only to describe changes, never to suppress a report. Age alone does not count. The agent replaces the current memory only after a valid report has been sent successfully. Set `DAILY_CRON` and `WEEKLY_CRON` to valid node-cron expressions to change the schedules. An invalid value stops the process.

## Langfuse prompts

For managed prompts, set `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`, and `LANGFUSE_BASE_URL` for your Langfuse instance in `agent/.env` (local) or the root `.env` (Compose). Create these text prompts in the same Langfuse project that receives the traces, and label each active version `production`:

| Prompt name | Starting text |
| --- | --- |
| `vault-guardian-system` | [`agent/src/prompts/system-prompt.md`](agent/src/prompts/system-prompt.md) |
| `vault-guardian-report` | [`agent/src/prompts/report-prompt.md`](agent/src/prompts/report-prompt.md) |

The agent caches each fetched version for 60 seconds. It uses the bundled text when configuration is missing or a fetch fails, including after a five-second timeout. The bundled system prompt includes master-password metrics guidance; this prompt guidance is not strict enforcement. Langfuse system prompts are used unchanged, so if you use Langfuse-managed prompts, publish the updated system prompt as `production` to include this guidance. A generation using the managed system prompt links to its version. Structured reports load the report prompt into system instructions with trusted report-memory JSON; they do not expose `get_report_prompt`. For free-form report requests, the model can call `get_report_prompt` to load the format template, which does not include report memory or vault data. Prompt fetching is independent of the OTLP collector.

When upgrading, publish the updated system and report prompts as `production` if you use Langfuse-managed prompts.

## MCP server

The MCP server uses Streamable HTTP at `http://localhost:8080/mcp` by default. For local development, use Node.js 22.18 or newer and run `npm ci` in `mcp/`. Copy `mcp/.env.example` to `mcp/.env`, then run `just run-mcp` from the repo root. It sources `mcp/.env` before starting the server. The example sets `BW_MCP_DIR` to `./data`, and the database file is `bw-mcp.db` in that directory. Set `MCP_ADDR` to change the listen address. `BW_DATA_DIR`, `BW_SECRETS_DIR`, and `BW_MCP_DIR` override the defaults `/var/lib/bw`, `/run/secrets`, and `/var/lib/bw-mcp`. The MCP needs write access to the Bitwarden data directory and the SQLite database directory. To inspect a running server, use `just inspect-mcp`. The endpoint has no authentication, so keep it on a trusted network and do not expose it publicly.

The MCP owns the important-item SQLite database at `/var/lib/bw-mcp/bw-mcp.db` on its own volume, separate from Bitwarden CLI data at `/var/lib/bw` and from the agent. It starts empty; existing important-item CSV data is not imported. If an older volume still has `important.db`, rename that file to `bw-mcp.db` before starting. Its `list_important` tool lists marked items with their notes. `list_important_vulnerabilities` returns current vulnerable important items in an `{ "items": [...] }` result with the same item shape, honoring requested filters. `add_important` marks one existing vault item by id; an optional supplied note replaces the current note, and omitting it clears the note. `forget_important` removes one id and its note. The agent uses these tools for `/important` and `/forget`.

### Master-password history (optional)

Master-password history is opt-in and is separate from Bitwarden items' password history. The MCP observes the configured master-password secret, stores derived metrics and keyed HMAC snapshots in its existing `bw-mcp.db`, and never stores the password itself. History begins when enabled and belongs to this MCP database/deployment, not to a Bitwarden account. Reusing the same database after switching accounts shares that history.

For a Compose deployment, generate a separate random Base64 key of at least 32 bytes and keep it private. Generate it once per deployment and preserve the exact file across restarts:

```sh
umask 077
mkdir -p secrets/master-password
chmod 700 secrets/master-password
openssl rand -base64 32 | tr -d '\n' > secrets/master-password/bw_master_password_hmac_key
chmod 600 secrets/master-password/bw_master_password_hmac_key
```

Keep this key file separate from both `bw_master_password` and the MCP database. The MCP runs as `node` (typically UID 1000). The key file must be readable and its parent directories traversable by that container user; arrange host ownership, group mapping, or a narrowly scoped ACL as appropriate for your host. Keep the directory and file private—do not make them world-readable to work around a UID mismatch. Start with the opt-in override (include both files on every Compose command for this deployment):

```sh
docker compose -f compose.yml -f compose.master-password.yml up -d --build
docker compose -f compose.yml -f compose.master-password.yml logs -f mcp
```

Without the override, the base deployment does not mount or require the history key and continues to run with the feature unconfigured. With it, the MCP performs an initial check before accepting requests, then checks daily on a schedule anchored to startup. A failed check is retried hourly up to four times; `/sync` does not trigger a check. If a check fails after a snapshot exists, the metrics tool can return that snapshot marked `error` with its last successful check time. Without a snapshot—or when the feature is unconfigured—the tool is unavailable. A failure on startup does not prevent the MCP from starting. Adding the key to a running, previously unconfigured MCP requires recreating that service.

The agent uses `get_master_password_metrics` only when explicitly asked; it does not include these metrics in routine reports. `age_days` is time since the password was first observed in the current snapshot, not proof of how long the password has been in use. It resets on each newly observed value. Length, entropy, and strength are the existing heuristics, not proof of unpredictability. Daily polling can miss a password change that is reverted between checks, and `previously_used` means previously observed in this deployment's history only.

The currently supplied key is authoritative. Replacing it causes a new observation at the next successful check; comparisons to snapshots made with the prior key, including `previously_used`, may be inaccurate. For local runs, put the file in `BW_SECRETS_DIR` (default `/run/secrets`); restart MCP after adding a previously missing key, or to check a replacement immediately. Compose file-backed secrets can remain attached to the old inode after an atomic file replacement, so recreate MCP after replacing the source file:

```sh
docker compose -f compose.yml -f compose.master-password.yml up -d --force-recreate mcp
```

Keep a secure backup of the key if preserving meaningful comparisons matters. There is no key recovery mechanism: losing the key and replacing it has the same comparison limitation, while the stored snapshots remain in the database. Never commit or share the key file.

## Upgrading an existing database

Older versions stored `vault-guardian.db` next to `IMPORTANT_PATH`. The example used `IMPORTANT_PATH=important.csv`, a relative path, so a local run kept the database in the working directory. The agent no longer reads that path.

`AGENT_DATA_DIR` is the database directory. The file is always `vault-guardian.db` inside it. Local `agent/.env` sets the directory to `./data`. If unset, it defaults to `/var/lib/vault-guardian`. On upgrade, copy the existing `vault-guardian.db` into that same directory before starting. Do not point the variable at the old CSV directory. Compose already mounts `important-data` at `/var/lib/vault-guardian`; copy the file into that volume if it is not already there. `docker compose down -v` deletes the volume.

## Docker Compose deployment

The Compose deployment builds both application images locally. The MCP service owns separate volumes for Bitwarden CLI data (`bw-data` at `/var/lib/bw`) and its SQLite important-item database (`mcp-important-data` at `/var/lib/bw-mcp`, file `bw-mcp.db`). It reads the three Bitwarden credentials from Docker secret files. The agent has its own volume at `/var/lib/vault-guardian` for its conversation database and report memory (`AGENT_DATA_DIR`). Neither service publishes a port on the host.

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
