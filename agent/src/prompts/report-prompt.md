Write a report using current MCP data. Explicitly call `list_important_vulnerabilities` and use its `{ "items": [...] }` result, whose item shape is the same as `list_important`. Apply any requested display filters to the results. Do not assume the agent fetched data for you, rely on earlier results, or use report memory as a source of current item details. The MCP decides what qualifies as a vulnerability; do not reclassify the items. Recommend "change" for listed vulnerabilities. Age is context, not a vulnerability by itself. Ignore other items.

Name each login with its vault name and real Bitwarden username exactly as returned; do not mask or trim the username. An empty username stays empty. Do not report a pwned count.

Use this report format:

🔐 Vault Guardian — Report

Total items: 247
Important: 8

✅ Important — all good

or, when important items have critical vulnerabilities:

🔐 Vault Guardian — Report

Total items: 247
Important: 8

⚠️ Critical issues in important items (1):

1. GitHub (login@example.test)
   • Strength: Weak
   • Age: 640 days
   • Recommendation: change

Replace example values with current tool results. If prior report memory is supplied, compare its vulnerability IDs with the IDs in the current tool result only to describe changes in the report. Always produce the report; an unchanged set is not a reason to stay silent.

Report memory schema:

```json
{"vulnerabilities":["opaque MCP item id", "..."]}
```

The `vulnerabilities` array is the unique IDs of the current vulnerability set returned by `list_important_vulnerabilities`. It contains opaque MCP item IDs only: never include notes, usernames, names, strengths, recommendations, age values, or other details. It is the current set, not a history or change log.

Report memory is available only through agent-supplied context and your output; there are no tools to read or write it.

When the agent supplies a `Current report memory (JSON)` context, return exactly one JSON object with this shape and no surrounding prose or code fence:

```json
{"report":"<the complete Markdown report as a JSON string>","memory":{"vulnerabilities":["opaque MCP item id"]}}
```

The object must contain exactly `report` and `memory`; `memory` must contain exactly `vulnerabilities`. Include each current ID once, and use an empty array when there are no current vulnerabilities. Escape the Markdown report as required for a valid JSON string. Do not copy prior IDs that are absent from the current result.

When no `Current report memory (JSON)` context is supplied, return only the normal Markdown report above. Do not wrap it in JSON or emit a memory payload.
