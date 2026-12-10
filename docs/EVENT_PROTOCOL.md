# Mattie Universal Event Protocol

Send `POST /api/intake/event` to `http://127.0.0.1:4190`. Use the configured Local Bridge port if different. Every request needs `Content-Type: application/json` and `Authorization: Bearer <ingest-token>`. Copy the token from **System → Intake & Brain** or read `ingest-token` in `MATTIE_DATA_DIR` (defaults to `~/.mattie`). Keep the token in your local environment.

| Field | Accepted values |
| --- | --- |
| `source`, `sessionId` | Producer and session identifiers using letters, numbers, and simple separators. Keep these and `provider` stable across events for the same session. The limits are 48 and 128 characters. |
| `project`, `provider`, `summary` | Required single-line labels. The limits are 128, 64, and 512 characters. |
| `type` | `started`, `progress`, `approval_requested`, `completed`, `failed`, or `context_updated`. |
| `paths` | Optional list of up to 32 paths, each up to 240 characters. Use paths relative to the project. |
| `command` | Command text up to 2,048 characters. Required for `approval_requested`. Mattie treats it as review evidence and does not execute it. |
| `intentScope` | Optional initial scope with `summary`, `allowedPaths`, `forbiddenPaths`, `allowSchemaChange`, `allowExternalSend`, and `allowGitPush`. The desk's existing Intent Contract takes precedence. |

Set `MATTIE_INGEST_TOKEN` in your shell, then send a progress update from Claude Code, Codex, an Orca script, or a Python agent using the same HTTP schema.

```bash
curl --fail-with-body http://127.0.0.1:4190/api/intake/event \
  -H "Authorization: Bearer $MATTIE_INGEST_TOKEN" -H 'Content-Type: application/json' \
  --data '{"source":"custom","sessionId":"tickets-1","project":"Sample Tickets API","provider":"codex","type":"progress","summary":"Updating ticket deduplication"}'
```

Request human review before touching a protected path.

```bash
curl --fail-with-body http://127.0.0.1:4190/api/intake/event \
  -H "Authorization: Bearer $MATTIE_INGEST_TOKEN" -H 'Content-Type: application/json' \
  --data '{"source":"custom","sessionId":"tickets-1","project":"Sample Tickets API","provider":"codex","type":"approval_requested","summary":"Change the ticket schema","paths":["prisma/schema.prisma"],"command":"Edit prisma/schema.prisma","intentScope":{"summary":"Business logic only","forbiddenPaths":["prisma/schema.prisma"]}}'
```

The receipt contains `eventId`, `sessionId`, `slotId`, `slotIndex`, and `queued`. HTTP `200` acknowledges an event and `202` acknowledges a queued event or pending approval. A pending approval includes `approvalId` and a `decisionCard`. Match the ID against the local `GET /api/attention/ledger?cursor=0` response and advance the cursor to follow the human decision. Approvals expire after two minutes. Connected WeChat accounts follow the same approval delivery preferences as other Bridge sessions.

Invalid payloads return `400`, invalid tokens return `401`, and a session awaiting approval returns `409` for further updates until the approval is resolved. The Setup card's local `POST /api/connect/test-ping` sends a transient verification event without exposing the intake token.

## Causal delivery records

For `completed`, keep `sessionId` and the producer identity consistent with earlier events. Set `workspaceKey`, a stable `stepId`, `touchedPaths`, and any `preconditionPaths` read or assumed by the step. `paths` can supply `touchedPaths` when the two are the same. Specify `operation` when the step changes schema, sends externally, or pushes Git. Supply the observed `contractVersion` and `contextVersion` when delivery was based on older versions. Omit them only when delivery used the latest recorded versions.

Send `context_updated` with the same `workspaceKey` and `fileFingerprints`, a map of changed relative paths to hashes or revision tags. The Bridge merges these values into the workspace snapshot. A supplied `contextVersion` must advance the recorded version. An omitted version uses the next number. A changed file can invalidate another session's recorded assumptions.

Git rollback requires a trusted workspace already configured when the step is recorded and the commit that preceded the step in `baseCommit`. Report completion after committing the delivered changes. The Bridge records the workspace HEAD at intake as `completedHead`. Rollback requires each target to retain its recorded Git object and mode, with a clean index and working tree on those paths. Later commits that change unrelated paths may remain in place. `workspaceKey: "default"` uses the Workbench default workspace. Deployments can bind additional keys to server-local absolute roots via `MATTIE_GOVERNANCE_WORKSPACES`. The rollback request accepts the step identifier only. Review the exact paths before approving on the Orange Key or through a paired WeChat confirmation when the complete plan fits its message.
