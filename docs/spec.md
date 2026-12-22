# Vault Guardian — Specification v1

## 1. Goal

Vault Guardian is a personal agent that regularly analyzes a Bitwarden vault and provides practical password-hygiene recommendations.

**Core principle:** The system never sees or returns actual passwords. It works exclusively with metadata and derived metrics.

### v1 Scope

- MCP server (TypeScript on Node.js) that returns password metrics
- Agent (Node.js) with persistent memory for important items
- Telegram bot as the sole user interface (grammY, long polling)
- Daily check + weekly report
- Two-container deployment for isolation

## 2. Architecture

```
Telegram (long polling)
        ↓
Agent (Node.js) — long-running process
        ↓ HTTP (internal docker network only)
MCP Server (TypeScript on Node.js) — metrics + cache
        ↓
Bitwarden CLI
```

- **Two containers** on the same host (Raspberry Pi or similar).
- MCP container holds Bitwarden secrets (API key + master password) via Docker secrets.
- Agent container has no access to Bitwarden credentials or the MCP filesystem.
- Communication between containers is HTTP only, on an internal Docker network. Nothing is published to the host.
- The agent uses grammY for Telegram and the Vercel AI SDK with the OpenAI provider for model calls (§4.6).
- Both containers emit OpenTelemetry traces (§4.6). Export, when configured, is not published to the host.

## 3. MCP Server (TypeScript on Node.js)

### 3.1 Responsibilities

- Authenticate and unlock Bitwarden CLI using secrets
- Sync vault on demand
- Compute metrics for every login
- Maintain an in-memory cache
- Expose a small set of HTTP tools
- Never return passwords, TOTP, or other sensitive fields

### 3.2 Bitwarden Interaction Flow

On every cache miss or `force_sync`:

1. `bw status`
2. If `unauthenticated` → `bw login --apikey`
3. If `locked` → `bw unlock` (master password from secret)
4. `bw sync`
5. Read logins, compute metrics, update cache
6. Immediately `bw lock`
7. On error → retry once, then return error to the caller

Session is never kept open longer than necessary.

### 3.3 Caching

- Full metrics are kept in memory after a successful sync.
- Cache is refreshed on `force_sync`. A cold cache is refreshed on its first read.
- There is no scheduled nightly sync in the MCP process.
- `cache_status` reports age and health of the cache.

### 3.4 Tools

#### `ping`

**Parameters:** none

**Returns:** `{ "status": "ok" }` when the MCP server is running.

#### `list_items`

**Parameters:**
- `filter` (optional): `"all"` | `"weak"` | `"duplicate"`
- `min_age_days` (optional): integer. When set, keep items with `age_days >= min_age_days`. ANDs with `filter`. Omitted means no age constraint. There is no `old` filter and no default.

**Returns:** An object containing an array of item summaries:

```json
{
  "items": [
    {
      "id": "string",
      "name": "string",
      "masked_username": "string",
      "folder": "string | null",
      "age_days": "number",
      "length": "number",
      "entropy": "number",
      "strength": "VeryWeak | Weak | Moderate | Strong | VeryStrong",
      "hash": "string"
    }
  ]
}
```

#### `get_item`

**Parameters:** `{ "id": "string" }`

**Returns:** Full metrics for a single item (same fields as above).

#### `get_duplicates`

**Parameters:** none (or optional `min_count`)

**Returns:** Groups of logins sharing the same hash:

```json
[
  {
    "hash": "string",
    "count": "number",
    "logins": [
      { "id": "string", "name": "string", "masked_username": "string", "folder": "string | null" }
    ]
  }
]
```

#### `force_sync`

**Parameters:** none

**Returns:**
```json
{
  "synced_at": "ISO8601 timestamp",
  "items_count": "number"
}
```

#### `cache_status`

**Parameters:** none

**Returns:**
```json
{
  "last_sync": "ISO8601 timestamp | null",
  "cache_age_minutes": "integer",
  "items_in_cache": "integer",
  "bw_status": "unlocked | locked | unauthenticated"
}
```

### 3.5 Password Metrics

#### Entropy
Classical Shannon entropy in bits, calculated from the password and its character set.

#### Strength
Categorical strength based on length + character class presence. Logic follows the rules below (adapted from the reference implementation):

| Condition                                      | Strength     |
|------------------------------------------------|--------------|
| len > 15 + digit + lower + upper + symbol      | VeryStrong   |
| len > 12 + digit + lower + upper + symbol      | Strong       |
| len > 10 + digit + lower + upper + symbol      | Moderate     |
| len > 6  + digit + lower + upper + symbol      | Weak         |
| len > 16 + digit + lower + upper (no symbol)   | VeryStrong   |
| len > 13 + digit + lower + upper               | Strong       |
| len > 10 + digit + lower + upper               | Moderate     |
| len > 6  + digit + lower + upper               | Weak         |
| len > 17 + lower + upper (no digit, no symbol) | VeryStrong   |
| len > 14 + lower + upper                       | Strong       |
| len > 11 + lower + upper                       | Moderate     |
| len > 6  + lower + upper                       | Weak         |
| len > 17 + upper only                          | Strong       |
| len > 13 + upper only                          | Moderate     |
| len > 8  + upper only                          | Weak         |
| len > 17 + lower only                          | Strong       |
| len > 13 + lower only                          | Moderate     |
| len > 8  + lower only                          | Weak         |
| len > 11 + digit only                          | Weak         |
| otherwise                                      | VeryWeak     |

Symbol set: `!@#$%^&*`

#### Duplicate Hash
`SHA-256(password + user_id)`  
`user_id` is a stable identifier for the Bitwarden account (prevents cross-user collisions without storing an extra pepper).

#### Username Masking
Usernames are masked before leaving the MCP (e.g. `d***l@gmail.com`).

## 4. Agent (Node.js)

### 4.1 Responsibilities

- Telegram bot via grammY (long polling)
- Model calls through the Vercel AI SDK and the OpenAI provider (§4.6)
- Persistent memory of important items
- Scheduling (daily check + weekly report) via in-process cron
- Interpreting MCP metrics and generating recommendations
- Answering free-form user questions

### 4.2 Memory

Simple persistent CSV store containing important item ids:

```csv
id,note
string,optional string
```

- Important items are explicitly marked by the user.
- The model reads and saves the complete list; saving replaces the prior list in one write, and an empty list clears it.
- Notes are optional, non-secret context and are exposed to the model with important items and findings.
- When saving, the model preserves notes for entries it keeps.
- Password strength below Strong is a finding; there is no per-item override.
- The agent always reports problems for important items (no “already told you” suppression).
- User can remove an item from the important list.
- Reply context follows the Telegram reply path, not the calendar day. A bare message has no prior context. A reply sees the whole path. A rich-message parent with no text or caption still contributes its rich text. A parent Telegram included but we did not store is saved, so the next reply still sees it. Replying to an earlier message forks; the other branch is not included. The path is the visible transcript only: no tool results and no item ids. A login is named by vault name and masked username, and a later turn looks that name up again.
- The path is stored in `vault-guardian.db` in the directory of `IMPORTANT_PATH`. That file and directory are readable only by this user. One row is one message. Message ids are unique per chat, so the stored key is the chat id and the message id. Changing `ALLOWED_CHAT_ID` does not reuse or reveal the previous chat. The chain is the walk of `reply_to_id`. A user row is stored before the model call. The reply text is stored before send. An assistant row is stored only after Telegram accepts the send. A redelivered update resumes from the stored turn and does not repeat a completed reply. A sent daily or weekly report is an assistant row with no parent; the prompt that produced it is not stored. A silent daily check stores nothing. This chat runs one generation at a time, including scheduled reports.

### 4.3 Telegram Commands

| Command          | Description                                      |
|------------------|--------------------------------------------------|
| `/report`        | Full report focused on important items            |
| `/sync`          | Force MCP cache refresh                          |
| `/status`        | Show MCP cache status                            |
| `/important`     | Mark one or more items as important              |
| `/forget`        | Remove one or more items from important          |
| Free-form text   | Natural language questions about the vault       |

`/help`, `/start`, `/sync`, and `/status` are answered without a model call, and those turns are stored so a reply to one sees that path. `/start` is the same text as `/help`. `/sync` is one `force_sync`. `/status` is one `cache_status` and does not sync. There is still no grammY command handler. `/report`, `/important`, `/forget`, and free-form text still go to the model. The weekly run still sends `/report` through that path.

### 4.4 Report Format

The report prompt is the contract for this format; if the model skips `get_report_prompt`, its reply may deviate.

```
🔐 Vault Guardian — Report

Total items: 247
Important: 8

✅ Important — all good
```

or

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

- Only important items with critical issues are listed.
- Other items are ignored in v1.
- No automatic suggestions to add new items to important in v1.

### 4.5 Scheduling

- Daily: lightweight check (can be silent if no new critical problems)
- Weekly: full `/report` pushed to Telegram
- Shutdown stops new runs and waits for an active scheduled run before closing the database and the vault

### 4.6 Stack

- **Telegram:** grammY. Long polling only. No webhook, and no direct calls to `api.telegram.org`. Outgoing text, including scheduled pushes and the failure sentence, is `sendRichMessage` with the text in `rich_message.markdown` and `skip_entity_detection: true`. A formatting 400 is resent once as plain `sendMessage` with the same text and reply parameters. The report template is unchanged; numbered lines may render as lists.
- **Model:** Vercel AI SDK (`ai`) with the OpenAI provider (`@ai-sdk/openai`). No other provider in v1. `OPENAI_API_KEY` and `OPENAI_MODEL` are required; a missing value fails closed. Do not call the OpenAI HTTP API directly.
- **Telemetry:** OpenTelemetry traces in both containers. The agent also registers the AI SDK OpenTelemetry integration (`@ai-sdk/otel`). Export OTLP when `OTEL_EXPORTER_OTLP_ENDPOINT` is set. No endpoint means no exporter, and the process still starts. `generateText` enables AI SDK input and output recording: its `agent.generate` and `chat` spans include instructions, messages, and model output; `execute_tool` spans include tool arguments and successful results. When the general prompt was fetched remotely, only the `agent.generate` operation span links it with `langfuse.observation.type=generation`, `langfuse.observation.prompt.name`, and integer `langfuse.observation.prompt.version`. The report prompt is not linked to a generation: it appears as the `get_report_prompt` tool result and in the next chat input. At the OTLP export boundary, only spans with the AI SDK's `gen_ai` instrumentation scope have exception events removed and status messages omitted; error status codes, `http.response.status_code`, and normal attributes are preserved. This covers provider and tool exceptions without changing application errors or other spans. AI SDK inputs and outputs can still contain arbitrary text supplied by a user, model, or tool. The app's configured credentials and Bitwarden passwords are not included in its model inputs or tool results, but full transcript recording cannot guarantee that a user will not type a secret into free-form text or a note; such text may be exported. Do not send passwords, session tokens, API keys, or other secrets in messages or notes. Direct commands do not call `generateText`, fetch prompts, or have AI SDK content spans. The custom agent spans and MCP spans do not copy content; the dedicated MCP communication diagnostic log records only allowlisted error fields. Other error logs are outside these content-recording controls.
- **Prompt management:** Optional `LANGFUSE_BASE_URL`, `LANGFUSE_PUBLIC_KEY`, and `LANGFUSE_SECRET_KEY` configure prompt fetching independently from OTLP. The client requests `GET /api/public/v2/prompts/{promptName}?label=production` for `vault-guardian-system` and `vault-guardian-report` using bounded native HTTP requests. The base URL must be HTTP(S) without credentials, query, or fragment; an optional deployment path prefix is preserved. Redirects are rejected. Successful results are cached for 60 seconds; local fallback results are retried after 5 seconds. Missing credentials or service failures use the local prompt text and do not prevent startup. Each model generation loads the general prompt; report instructions are fetched only when the model executes `get_report_prompt`. `/report`, report requests, and the daily-check sentence ask the model to call that tool. `/report` and the weekly schedule continue through the model path.

## 5. Future

Breach checks against the HIBP range API are not part of v1.

- Send the password prefix to `https://api.pwnedpasswords.com/range/{prefix}` with `Add-Padding: true`.
- `pwned_count` is the matching count, or `0`. Never store or return the SHA-1.
- `list_items` gains a `pwned` filter (`pwned_count > 0`).
- A pwned important item is `change immediately`. Weak remains `change`.

A sliding window, summarization, and dropping old reply chains by age are later optimizations. Important items and findings move into `vault-guardian.db` later; this version keeps the CSV and the findings sidecar.

## 6. Out of Scope for v1

- Generating new passwords
- Writing anything back to Bitwarden
- Automatic detection / suggestion of newly added passwords
- Proposing items to add to the critical list
- Multi-user support
- Web UI
- Exposing any port to the host

## 7. Deployment Notes

- Two containers, internal Docker network only
- Bitwarden API key + master password supplied to the MCP container via Docker secrets
- Agent container has no Bitwarden secrets and no filesystem access to the MCP container. Its Telegram token, `OPENAI_API_KEY`, and `OPENAI_MODEL` are runtime environment only. Optional Langfuse prompt configuration uses `LANGFUSE_BASE_URL`, `LANGFUSE_PUBLIC_KEY`, and `LANGFUSE_SECRET_KEY`; it is separate from `OTEL_EXPORTER_OTLP_ENDPOINT`.
- `OTEL_EXPORTER_OTLP_ENDPOINT` is optional. When set, both containers export traces to it. Do not publish that port.
- Docker Compose builds and runs both containers, each from its own application Dockerfile. No application ports are published to the host.

## 8. Resolved Implementation Details

- The MCP uses Streamable HTTP at `/mcp`; it is not a REST/OpenAPI service.
- Agent memory is stored in a CSV file.
- A failed vault refresh retries the entire open-sync-read-lock operation once, without backoff or reusing a session between attempts. After the retry, the error is returned.
- The MCP has no nightly sync schedule. An empty cache is refreshed on first read, and scheduled agent checks force a sync.

---
*End of v1 specification*
