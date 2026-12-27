# Baynex Unified Error & Silent Anomaly Monitoring Guide

Baynex provides a unified runtime error and silent anomaly monitoring pipeline across native mobile apps (iOS / Android / Flutter), web clients, and server runtimes (Cloudflare Workers / Node.js / batch jobs).

It captures **both** hard crashes and **silent anomalies** (e.g., microphone capture stalling with 0 buffers, stuck state machines, permission deadlocks, watchdog timeouts, consecutive upstream failures), deduplicates them by deterministic fingerprint, protects PII/secrets automatically, and automatically opens AI-ready `work_items` in Baynex.

---

## 1. Endpoint & Authentication

- **Ingest Endpoint**: `POST https://api.baynex.jp/api/v2/projects/<projectId>/runtime-errors`
- **Authorization**: `Authorization: Bearer <token>`
  - Accepts a project-scoped runtime error token (`bxem_...`, created via `manage_runtime_error` / `POST /api/v2/projects/:projectId/runtime-errors/tokens`)
  - Or an existing project-scoped app feedback intake token (`bxfb_...`).
- **Token Scope**: Optional `sourceScope` (`any` | `native` | `server`) restricts a token to native clients or server runtimes.
- **Payload**: Single JSON event object or batch `{ "events": [ ... ] }` (max 10 events per request, 64 KiB max).

---

## 2. Auto-Ticketing & Deduplication Policy

| Condition | Action |
| --- | --- |
| `status == "muted"` | Record count/event only; never open `work_items` or alert |
| `severity == "low"` | Aggregate only; never auto-open `work_items` |
| `severity == "critical"` | Open `work_items` immediately on 1st occurrence |
| `severity == "high"` & `selfRecovered == false` | Open `work_items` immediately on 1st occurrence |
| `severity == "medium"` or (`high` & `selfRecovered == true`) | Open `work_items` once >= 3 occurrences in 10 minutes OR >= 2 distinct devices/sessions |
| `disposition == "transient"` (short network or dependency interruption) | Aggregate; open one `work_item` at >= 10 occurrences in 10 minutes |
| `disposition == "user_action"` (declined card, wrong password, rejected input) | Aggregate; open one `work_item` at >= 30 occurrences in 10 minutes |
| Unhandled crash | Always a bug, even when a bad network triggered it |
| Same fingerprint while group is `open` & `work_item` is active | **Deduplicate**: increment counters and refresh summary on existing `work_item` (no duplicate tickets, no comment spam) |
| Same fingerprint after group is `resolved` or `work_item` is completed | **Regression reopen**: reopen group and create a new `[再発]` `work_item` |
| The linked `work_item` was released | The group is resolved automatically within an hour. Reports from the unfixed release are counted but do not reopen it for 24 hours |

Development and staging errors are grouped apart from production, so a developer's machine never raises a production ticket.

Every ticket starts with a first diagnosis: error class, disposition, likely cause, what to check first, and the `traceId` that finds the matching server log line. Nobody has to start from a raw alert.

---

## 3. Quick Setup (5–10 Minutes)

### A. Flutter + iOS / Android Native Apps
1. Copy the three files of [`templates/error-monitor/flutter/`](templates/error-monitor/flutter/) (`baynex_error_monitor.dart`, `baynex_telemetry.dart`, `baynex_telemetry_privacy.dart`) into one folder of your app, e.g. `lib/core/monitoring/`. They need Dart 3.8 or later and no package.
2. Initialize in `main.dart` with `--dart-define=BAYNEX_PROJECT_ID=...` and `--dart-define=BAYNEX_ERROR_TOKEN=...` (never commit tokens).
3. Add `BaynexNavigatorObserver(monitor.recordBreadcrumb)` to the app's navigator, and call `recordUiAction`, `recordHttp`, `recordRpc`, `recordConnectivity` and `recordLifecycle` where these happen. The last 30 are sent with an error. Pass codes and route names, never what the user typed.
   - Send `monitor.startTrace().headers()` with each request to your own backend. The app error and the server log then share one `traceId`.
   - Pass `readPending` / `writePending` (any local string store) so that a report made offline is sent on the next launch. Only masked text is stored.
4. For silent failures (e.g. audio stall watchdog, stuck state), call `monitor.reportAnomaly(...)` or forward from Swift/Kotlin via [`templates/error-monitor/flutter/NATIVE_BRIDGE_CONTRACT.md`](templates/error-monitor/flutter/NATIVE_BRIDGE_CONTRACT.md).

### B. Cloudflare Workers / Node.js / Generic HTTP Servers
1. Copy [`templates/error-monitor/server/`](templates/error-monitor/server/) (`baynex-error-monitor.mjs` and the `telemetry/` folder) into your server repo.
2. Store `BAYNEX_ERROR_TOKEN` as a runtime secret (e.g. `wrangler secret put BAYNEX_ERROR_TOKEN` or platform secret store).
3. Wrap your Worker entrypoint with `withBaynexErrorMonitor(worker, (env) => ({ projectId: env.BAYNEX_PROJECT_ID, token: env.BAYNEX_ERROR_TOKEN }))`.
   - Uses `ctx.waitUntil(...)` so HTTP response latency is unaffected.
   - Reports unhandled exceptions, HTTP 5xx, scheduled/cron failures, queue failures, and consecutive upstream API failures.
   - The answer carries `x-request-id`; show it to the user on an error screen instead of a technical message.
4. For Node.js / Express / Fastify, register `createNodeErrorMonitorMiddleware({ projectId, token })` or call `monitor.reportError(...)` / `monitor.reportAnomaly(...)`.

---

## 4. Correlation & Structured Logs

| Field | Meaning |
| --- | --- |
| `traceId` | One user action, from the tap through the server to the queue job (W3C `traceparent`) |
| `requestId` | One HTTP request (`x-request-id`) |
| `sessionId` | One run of the app. Random, not a login session and not a user ID |
| `appEnv` / `releaseSha` / `appVersion` / `platform` / `route` | Where it happened. A route is a pattern such as `/lessons/:id` |

- Log with `createBaynexLogger` (server) or `BaynexLogger` (Flutter): `logger.error('lesson.load_failed', { error, count: 3 })`. It writes one JSON line with an event name, allowlisted fields and the IDs above. The exception's message is left out; its type, code and frames stay.
- Queue producers wrap the body with `withQueueCorrelation(body, correlation)`; the consumer reads it with `correlationFromQueueMessage(message)`.
- Volume: `warn` and above are always kept. In production `info` is sampled at 10% per trace, so a kept trace is complete, and `debug` is off. A line is at most 4 KB and one request writes at most 60 lines (120 for failures).

### Error classes and first response

| `errorClass` | Default decision | Check first |
| --- | --- | --- |
| `crash`, `silent_anomaly` | Bug | Top frame, last breadcrumbs, first release that shows it |
| `network`, `timeout` | Network failure on a device: noise until it piles up | Server log with the same `traceId`; retry and message shown to the user |
| `auth`, `permission` | Depends | Session refresh, OS permission text, recent authorization change |
| `external_api` | Depends | Provider status, consecutive failures, changed answer format |
| `payment` | Declined card: user action. Anything else: bug | Webhook delivery, idempotency, amount in the provider's console |
| `database`, `storage` | Depends | Pending migration, constraint, lock or size limit |
| `background_job` | Depends | Last successful run, retries, dead-letter queue |
| `validation` | Rejected input: user action | Whether app and server agree on the rule |
| `configuration` | Operator | Missing secret or binding, last deployment |

---

## 5. Privacy & Security Guarantees

Personal data is stopped at four places. Each one works without the others.

1. **Before sending** — the SDK keeps allowlisted context keys only (`studentName` or `query` is dropped), masks free text, reduces paths to route patterns and keeps stack frames without the message.
2. **In the logger** — the same allowlist and masks.
3. **On arrival** — Baynex applies them again, then asks a decision model (`gemini-decision-2`, a fixed-choice API that writes no text) whether anything personal, secret or user-written is left. Free text is stored only after a confident "clean".
4. **In tickets and notifications** — these are built from the stored fields, never from the received ones. A chat notification shows the diagnosis, not the message.

- The check fails closed. If the model is unavailable, unsure or over its daily limit, the text is withheld. Counting, grouping and ticketing continue with the error code, location and stack.
- **Never send** raw audio/PCM, screenshots, passwords, tokens, cookies, emails, phone numbers, names or user transcripts. Masking is a safety net, not a reason to send them.
- Allowed context keys: `ALLOWED_FIELD_KEYS` in `telemetry/privacy.mjs`. Project-specific numbers go under `metrics`, e.g. `{ metrics: { bufferUnderruns: 4 } }`.
- Both SDKs enforce client-side cooldowns and swallow all network/timeout failures so monitoring can **never** crash the host app or block server responses.

---

## 6. Pull Request Gate

`quality-gate.mjs --base <ref>` judges the lines a pull request adds. Turn it on in `.baynex/ops-automation.json`:

```json
"observabilityGuard": {
  "enabled": true,
  "includePaths": ["src/**", "lib/**"],
  "ignorePaths": [],
  "requiredHooks": [{ "path": "src/index.js", "contains": ["withBaynexErrorMonitor("] }]
}
```

| Rule | Stops |
| --- | --- |
| `OBS-PII-LOG` | Personal data, a secret or a whole request/user object in a log |
| `OBS-RAW-ERROR-LOG` / `OBS-RAW-LOG` | An exception or free text printed with `console.*`, `print`, `debugPrint` |
| `OBS-UNMASKED-SEND` | An exception message or stack sent outside without the SDK |
| `OBS-EMPTY-CATCH` | A swallowed failure without a reason written in the block |
| `OBS-MISSING-HOOK` | An entry point that lost its monitoring or correlation |
| `OBS-GUARD-WEAKENED` | A pull request that turns the guard off, removes a hook or ignores a path |

A deliberate exception is written next to the code: `// observability-gate:allow <reason>`. The decision AI review then judges what a pattern cannot see, such as a contact detail under a harmless field name (`observability-privacy`).

---

## 7. Management API & MCP Tools

- **MCP Tools** (available on full & `work-exec` profiles):
  - `list_runtime_errors` — list groups with filters (`status`, `severity`, `category`, `source`, `errorClass`, `disposition`, `traceId`)
  - `get_runtime_error` — inspect group detail, stack trace, breadcrumbs timeline, and linked `work_item`
  - `manage_runtime_error` — `resolve` / `mute` / `reopen` / `delete_group` / `create_token` / `list_tokens` / `revoke_token`
- **REST API v2** (member-authenticated):
  - `GET /api/v2/projects/:projectId/runtime-errors/groups`
  - `GET /api/v2/projects/:projectId/runtime-errors/groups/:groupId`
  - `PATCH /api/v2/projects/:projectId/runtime-errors/groups/:groupId`
  - `GET/POST /api/v2/projects/:projectId/runtime-errors/tokens`
  - `POST /api/v2/projects/:projectId/runtime-errors/tokens/:tokenId/revoke`
