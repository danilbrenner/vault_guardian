# Vault Guardian — Specification v1

## 1. Goal

Vault Guardian is a personal agent that regularly analyzes a Bitwarden vault and provides practical password-hygiene recommendations.

**Core principle:** The Telegram agent never sees or returns actual passwords. The MCP reads Bitwarden secrets only for vault operations and optional master-password metrics; its tools return metadata and derived metrics, never passwords.

### v1 Scope

- MCP server (TypeScript on Node.js) that returns password metrics
- MCP-owned SQLite store for important items; agent-side current report memory
- Telegram bot as the sole user interface (grammY, long polling)
- Daily check + weekly report
- Two-container deployment for isolation

## 2. Architecture

```
Telegram (long polling)
        ↓
Agent (Node.js) — long-running process
        ↓ HTTP (internal docker network only)
MCP Server (TypeScript on Node.js) — metrics + cache + important-item SQLite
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
- `filter` (optional): `"all"` | `"weak"` | `"duplicate"` | `"important"` | `"not_important"`
- `min_age_days` (optional): integer. When set, keep items with `age_days >= min_age_days`. ANDs with `filter`. Omitted means no age constraint. There is no `old` filter and no default.

**Returns:** An object containing an array of item summaries. The importance filters select marked or unmarked items without adding an importance field.

```json
{
  "items": [
    {
      "id": "string",
      "name": "string",
      "username": "string",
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
      { "id": "string", "name": "string", "username": "string", "folder": "string | null" }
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

#### `list_important`

**Parameters:** The optional `filter` accepts `"all"`, `"weak"`, or `"duplicate"`. Optional `min_age_days` works as in `list_items`. With no arguments, returns every important item in the current cache.

**Returns:** An object with `items`, containing the public `list_items` fields plus `note`. Important rows missing from a successful cache snapshot are omitted from the result but kept in storage. A failed refresh is an error, not an empty list.

#### `add_important`

**Parameters:** `{ "id": "string", "note": "string (optional)" }`

Marks one existing vault item as important. A cold cache is refreshed once; an id still absent from the cache is rejected and not stored. Supplying `note` replaces the stored note. Omitting it clears the note; a new row without a note stores an empty string.

**Returns:** `{ "id": "string", "note": "string" }`

#### `forget_important`

**Parameters:** `{ "id": "string" }`

Removes one important row and its note. It does not need the id to be in the current vault cache. Forgetting an id that is not marked succeeds and changes nothing.

**Returns:** `{ "id": "string" }`

Important items are stored by the MCP in `bw-mcp.db` under `BW_MCP_DIR` on its own volume, separate from Bitwarden CLI data and the agent. When unset, that directory is `/var/lib/bw-mcp`. The important-items table contains only `id` and `note`, starts empty, and has no CSV import. Optional master-password snapshots and check status are stored separately in the same database. `list_important` joins the important-item rows to the existing in-memory item cache; it is not a second cache.

#### `get_master_password_metrics` (optional)

This no-argument, read-only tool returns only the latest configured master-password metrics and check status. It does not read the secret or trigger a check. Its result contains `age_days`, `length`, `entropy`, `strength`, `previously_used`, `observed_at`, `last_checked_at`, and `check_status`; it never includes the password, HMAC, key, or full history. `age_days` is elapsed whole days since the current snapshot was observed. `previously_used` means the same keyed HMAC occurred in an earlier snapshot in this deployment's history.

The feature is unconfigured when its separate HMAC key is absent. With a key configured, the MCP checks initially before accepting requests and then daily at a time anchored to that startup check; failures retry hourly up to four times. The MCP can still start if the initial check fails. A failed check with an existing snapshot returns that snapshot with `check_status: "error"` and its last successful check time; with no snapshot the tool is unavailable. `/sync` does not run this check. History is stored in `bw-mcp.db`, starts when enabled, and is scoped to that database/deployment rather than an account. Switching accounts while reusing the database shares the history. Changes made and reverted between checks can be missed.

The key is a separate Docker secret containing Base64 for a randomly generated key of at least 32 bytes. Replacing it makes the next successful check a new observation. Comparisons against snapshots made with another key—including `previously_used`—may be inaccurate. There is no key recovery mechanism; secure backup is necessary if preserving comparable history matters. Metrics reuse the existing length, entropy, and strength algorithms; these are heuristics, not proof of password unpredictability. The agent calls this tool only on explicit user request, never for routine reports.

#### `list_important_vulnerabilities`

**Parameters:** none.

**Returns:** `{ "items": [...] }` with the same public fields as `list_important`, limited to marked items that meet the MCP's vulnerability rule. Currently that means VeryWeak, Weak, or Moderate strength. A cold cache refreshes before reading.

### 3.5 Password Metrics

#### Entropy
Classical Shannon entropy in bits, calculated from the password and its character set.

#### Strength
Categorical strength based on length + character class presence. Length is the Unicode code-point count, matching the reference rune count, not the UTF-16 code-unit count. Logic follows the rules below (adapted from the reference implementation):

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

#### Username
The public `username` is the Bitwarden login username, returned as-is. Empty usernames remain empty and whitespace is not trimmed. Duplicate members use the same field. A login is named by vault name and username, not by id.

## 4. Agent (Node.js)

### 4.1 Responsibilities

- Telegram bot via grammY (long polling)
- Model calls through the Vercel AI SDK and the OpenAI provider (§4.6)
- Use MCP tools to manage and read important items
- Remember the last report sent
- Scheduling (daily check + weekly report) via in-process cron
- Interpreting MCP metrics and generating recommendations
- Answering free-form user questions

### 4.2 Memory

Important-item marks and their optional notes are stored in the MCP's SQLite database (§3.4). The agent has no local important-item store; the user marks items through the agent, which calls MCP tools. Existing marks are not imported from the former agent CSV, so users mark the desired items again after upgrading.

- Important items are explicitly marked by the user, one vault item id at a time through `add_important`; `forget_important` removes one mark.
- Notes are optional, non-secret context and are exposed to the model with important items and findings.
- Supplying a note replaces the stored note. Omitting a note clears it.
- Password strength below Strong is a finding; there is no per-item override.
- User can remove an item from the important list.
- Reply context follows the Telegram reply path, not the calendar day. A bare message has no prior context. A reply sees the whole path. A rich-message parent with no text or caption still contributes its rich text. A parent Telegram included but we did not store is saved, so the next reply still sees it. Replying to an earlier message forks; the other branch is not included. The path is the visible transcript only: no tool results and no item ids. A login is named by vault name and username, and a later turn looks that name up again.
- Agent data is stored in `AGENT_DATA_DIR`. A relative path is for local development. An absolute path must be a directory under `/var`. When unset, it is `/var/lib/vault-guardian`. The conversation file is `vault-guardian.db` in that directory. `IMPORTANT_PATH` is not read. To carry over an older database, copy `vault-guardian.db` into that same `/var` directory before starting. That file and directory are readable only by this user. One row is one message. Message ids are unique per chat, so the stored key is the chat id and the message id. Changing `ALLOWED_CHAT_ID` does not reuse or reveal the previous chat, including its report memory. The chain is the walk of `reply_to_id`. A user row is stored before the model call. Ordinary reply drafts are stored before send; `/report` rechecks findings on retry. An assistant row is stored only after Telegram accepts the send. A redelivered update does not repeat a completed reply. A sent daily or weekly report is an assistant row with no parent; the prompt that produced it is not stored. Every scheduled report is sent, even when its vulnerability set is unchanged. This chat runs one generation at a time, including scheduled reports.
- The `report_memory` table in `vault-guardian.db` stores the current report-memory payload for the allowed chat, with `updated_at`. Its payload is exactly `{"vulnerabilities":["opaque MCP item id", ...]}`: unique IDs for the current vulnerability set only, with no notes, usernames, strengths, or other values. A row with no chat is empty for a new chat. It is adopted only when the conversation rows show that this chat owns it. A valid exact `/report` or scheduled report send fully replaces the payload only after Telegram accepts the report; failed, invalid, or unsent reports leave the prior payload unchanged. A free-form report ignores report memory: it is not loaded, and sending that reply does not replace the payload. The model has no direct report-memory read or write tools.

### 4.3 Telegram Commands

| Command          | Description                                      |
|------------------|--------------------------------------------------|
| `/report`        | Full report focused on important items            |
| `/sync`          | Force MCP cache refresh                          |
| `/status`        | Show MCP cache status                            |
| Free-form text   | Natural language questions about the vault       |

`/help`, `/start`, `/sync`, and `/status` are answered without a model call, and those turns are stored so a reply to one sees that path. `/start` is the same text as `/help`. `/sync` is one `force_sync`. `/status` is one `cache_status` and does not sync. There is still no grammY command handler. Free-form text goes to the model as ordinary messages, including natural-language requests to mark or remove important items; the model resolves item names to ids and uses the one-id MCP tools. Exact `/report` and scheduled reports always generate and send a report. The model explicitly calls `list_important_vulnerabilities`, which returns `{ "items": [...] }` in the same shape as `list_important`; it honors filters requested by the user. The agent does not prefetch or override this current report data. The model compares current IDs with supplied report memory only to describe changes, never to gate or suppress a report.

### 4.4 Report Format

The report prompt is the contract for this format. Structured reports load it into the system instructions and append trusted `Current report memory (JSON)` context; that path does not provide `get_report_prompt`. For free-form report requests, `get_report_prompt` remains available and returns the template only, without actual memory or vault data. A free-form report ignores stored report memory. The model calls it only when report instructions were not already supplied.

When `Current report memory (JSON)` is supplied, the model returns exactly a JSON object with `report` (the complete Markdown report) and `memory` (`{"vulnerabilities":[...]}`). The vulnerability list contains unique opaque MCP item IDs for the complete set returned by `list_important_vulnerabilities`. It contains no names, usernames, notes, strengths, recommendations, or other details. Without that context, the prompt returns a normal Markdown report, not a JSON wrapper.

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

1. GitHub (login@example.test)
   • Strength: Weak
   • Age: 640 days
   • Recommendation: change
```

- Only important items with critical issues are listed.
- Other items are ignored in v1.
- No automatic suggestions to add new items to important in v1.

### 4.5 Scheduling

- Daily: generate and send a report using the exact request `Daily check. Review the current vulnerabilities in important items and write the report.`
- Weekly: generate and send a full report
- Daily and weekly call `force_sync` inside the queued job before generation. A warm cache is not refreshed by reading vulnerabilities.
- Daily, weekly, and exact `/report` always send a report; comparing the current vulnerability IDs with memory can describe changes but never gates delivery.
- Shutdown stops new runs and waits for an active scheduled run before closing the database and the vault

### 4.6 Stack

- **Telegram:** grammY. Long polling only. No webhook, and no direct calls to `api.telegram.org`. Outgoing text, including scheduled pushes and the failure sentence, is `sendRichMessage` with the text in `rich_message.markdown` and `skip_entity_detection: true`. A formatting 400 is resent once as plain `sendMessage` with the same text and reply parameters. The report template is unchanged; numbered lines may render as lists.
- **Model:** Vercel AI SDK (`ai`) with the OpenAI provider (`@ai-sdk/openai`). No other provider in v1. `OPENAI_API_KEY` and `OPENAI_MODEL` are required; a missing value fails closed. Do not call the OpenAI HTTP API directly.
- **Telemetry:** OpenTelemetry traces in both containers. The agent also registers the AI SDK OpenTelemetry integration (`@ai-sdk/otel`). Export OTLP when `OTEL_EXPORTER_OTLP_ENDPOINT` is set. No endpoint means no exporter, and the process still starts. `generateText` enables AI SDK input and output recording: its `agent.generate` and `chat` spans include instructions, messages, and model output; `execute_tool` spans include tool arguments and successful results. When the general prompt was fetched remotely, only the `agent.generate` operation span links it with `langfuse.observation.type=generation`, `langfuse.observation.prompt.name`, and integer `langfuse.observation.prompt.version`. Structured report instructions and trusted memory are appended to the system instructions; free-form reports may load the template through `get_report_prompt`, which appears as a tool result. At the OTLP export boundary, only spans with the AI SDK's `gen_ai` instrumentation scope have exception events removed and status messages omitted; error status codes, `http.response.status_code`, and normal attributes are preserved. This covers provider and tool exceptions without changing application errors or other spans. AI SDK inputs and outputs can still contain arbitrary text supplied by a user, model, or tool. The app's configured credentials and Bitwarden passwords are not included in its model inputs or tool results, but full transcript recording cannot guarantee that a user will not type a secret into free-form text or a note; such text may be exported. Do not send passwords, session tokens, API keys, or other secrets in messages or notes. Direct commands do not call `generateText`, fetch prompts, or have AI SDK content spans. The custom agent spans and MCP spans do not copy content; the dedicated MCP communication diagnostic log records only allowlisted error fields. Other error logs are outside these content-recording controls.
- **MCP spans:** The MCP records startup, HTTP request, `tools/list`/`tools/call` RPC, individual tool, vault-refresh, and master-password-check spans. Failures set error status with generic messages; spans do not record tool arguments/results or exception events/text. Tool names, RPC method, HTTP response status, and master-password check outcome/initial-vs-scheduled status are the only MCP-specific attributes.
- **Prompt management:** Optional `LANGFUSE_BASE_URL`, `LANGFUSE_PUBLIC_KEY`, and `LANGFUSE_SECRET_KEY` configure prompt fetching independently from OTLP. The client requests `GET /api/public/v2/prompts/{promptName}?label=production` for `vault-guardian-system` and `vault-guardian-report` using bounded native HTTP requests. The base URL must be HTTP(S) without credentials, query, or fragment; an optional deployment path prefix is preserved. Redirects are rejected. Successful results are cached for 60 seconds; local fallback results are retried after 5 seconds. Missing credentials or service failures use the local prompt text and do not prevent startup. Each model generation loads the general prompt. Structured reports load report instructions into system instructions and append trusted report-memory JSON; they do not provide `get_report_prompt`. Free-form report requests can call `get_report_prompt` when the instructions were not already supplied; it returns the template without actual memory.

## 5. Future

Breach checks against the HIBP range API are not part of v1.

- Send the password prefix to `https://api.pwnedpasswords.com/range/{prefix}` with `Add-Padding: true`.
- `pwned_count` is the matching count, or `0`. Never store or return the SHA-1.
- `list_items` gains a `pwned` filter (`pwned_count > 0`).
- A pwned important item is `change immediately`. Weak remains `change`.

A sliding window, summarization, and dropping old reply chains by age are later optimizations.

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
- Optional master-password history uses the opt-in `compose.master-password.yml` override and a separate Base64 HMAC-key Docker secret at `secrets/master-password/bw_master_password_hmac_key`; the base Compose startup does not require it. The file and parent directories must be accessible to the MCP's `node` user without broadening host access. A missing key requires MCP restart after it is added. After atomically replacing the source file, recreate MCP with both Compose files because the file-backed secret can remain attached to the old inode.
- Agent container has no Bitwarden secrets and no filesystem access to the MCP container. Its Telegram token, `OPENAI_API_KEY`, and `OPENAI_MODEL` are runtime environment only. Optional Langfuse prompt configuration uses `LANGFUSE_BASE_URL`, `LANGFUSE_PUBLIC_KEY`, and `LANGFUSE_SECRET_KEY`; it is separate from `OTEL_EXPORTER_OTLP_ENDPOINT`.
- `OTEL_EXPORTER_OTLP_ENDPOINT` is optional. When set, both containers export traces to it. Do not publish that port.
- Docker Compose builds and runs both containers, each from its own application Dockerfile. No application ports are published to the host.

## 8. Resolved Implementation Details

- The MCP uses Streamable HTTP at `/mcp`; it is not a REST/OpenAPI service.
- Important items are stored by the MCP in SQLite (`id` and `note` only); no CSV import is performed. `BW_MCP_DIR` is the directory and the file is always `bw-mcp.db`. When unset, the directory is `/var/lib/bw-mcp`. Bitwarden CLI data stays at `/var/lib/bw`. Local development sets `BW_MCP_DIR` to `mcp/data`. The agent stores conversation data and report memory in `vault-guardian.db` under `AGENT_DATA_DIR`. Local development sets that to `agent/data`. When unset, it defaults to `/var/lib/vault-guardian`. An upgrade copies the existing database into that same directory.
- A failed vault refresh retries the entire open-sync-read-lock operation once, without backoff or reusing a session between attempts. After the retry, the error is returned.
- The MCP has no nightly sync schedule. An empty cache is refreshed on first read, and scheduled agent checks force a sync.

---
*End of v1 specification*
