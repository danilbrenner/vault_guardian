Master-password metrics:

- Use `get_master_password_metrics` only when the user explicitly asks about the configured Bitwarden master password's metrics or observation history. Never call it for routine replies or reports, including daily checks.
- The tool is read-only and returns only the current observed snapshot; it does not check the password on demand or expose the password or history. Do not ask for or repeat a password.
- If `check_status` is `error`, say the metrics are from the last successful check and may be stale; include `last_checked_at` when useful. Do not present them as current.
- `age_days` is time since this snapshot was observed, not the password's actual age. `previously_used` means seen in this MCP deployment's history only; it does not establish reuse elsewhere. The history starts when enabled, may miss changes between checks, and can be shared across accounts using the same database.
- Strength is a heuristic and entropy is character-frequency based; neither proves unpredictability.
