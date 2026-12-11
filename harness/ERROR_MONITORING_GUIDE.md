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
| Same fingerprint while group is `open` & `work_item` is active | **Deduplicate**: increment counters and refresh summary on existing `work_item` (no duplicate tickets, no comment spam) |
| Same fingerprint after group is `resolved` or `work_item` is completed | **Regression reopen**: reopen group and create a new `[再発]` `work_item` |

---

## 3. Quick Setup (5–10 Minutes)

### A. Flutter + iOS / Android Native Apps
1. Copy [`templates/error-monitor/flutter/baynex_error_monitor.dart`](templates/error-monitor/flutter/baynex_error_monitor.dart) into your app (e.g. `lib/core/monitoring/baynex_error_monitor.dart`).
2. Initialize in `main.dart` with `--dart-define=BAYNEX_PROJECT_ID=...` and `--dart-define=BAYNEX_ERROR_TOKEN=...` (never commit tokens).
3. Record key user/lifecycle transitions with `monitor.recordBreadcrumb('audio', 'session_started')`.
4. For silent failures (e.g. audio stall watchdog, stuck state), call `monitor.reportAnomaly(...)` or forward from Swift/Kotlin via [`templates/error-monitor/flutter/NATIVE_BRIDGE_CONTRACT.md`](templates/error-monitor/flutter/NATIVE_BRIDGE_CONTRACT.md).

### B. Cloudflare Workers / Node.js / Generic HTTP Servers
1. Copy [`templates/error-monitor/server/baynex-error-monitor.mjs`](templates/error-monitor/server/baynex-error-monitor.mjs) into your server repo.
2. Store `BAYNEX_ERROR_TOKEN` as a runtime secret (e.g. `wrangler secret put BAYNEX_ERROR_TOKEN` or platform secret store).
3. Wrap your Worker entrypoint with `withBaynexErrorMonitor(worker, (env) => ({ projectId: env.BAYNEX_PROJECT_ID, token: env.BAYNEX_ERROR_TOKEN }))`.
   - Uses `ctx.waitUntil(...)` so HTTP response latency is unaffected.
   - Reports unhandled exceptions, HTTP 5xx, scheduled/cron failures, and consecutive upstream API failures.
4. For Node.js / Express / Fastify, register `createNodeErrorMonitorMiddleware({ projectId, token })` or call `monitor.reportError(...)` / `monitor.reportAnomaly(...)`.

---

## 4. Privacy & Security Guarantees

- **Never send** raw audio/PCM, screenshots, passwords, Bearer/API tokens, cookies, emails, phone numbers, or user transcripts.
- Both the client SDKs and Baynex server automatically redact sensitive keys, JWTs, tokens, emails, phone numbers, base64 blobs, and query string secrets before persistence.
- Both SDKs enforce client-side cooldowns and swallow all network/timeout failures so monitoring can **never** crash the host app or block server responses.

---

## 5. Management API & MCP Tools

- **MCP Tools** (available on full & `work-exec` profiles):
  - `list_runtime_errors` — list groups with filters (`status`, `severity`, `category`, `source`)
  - `get_runtime_error` — inspect group detail, stack trace, breadcrumbs timeline, and linked `work_item`
  - `manage_runtime_error` — `resolve` / `mute` / `reopen` / `delete_group` / `create_token` / `list_tokens` / `revoke_token`
- **REST API v2** (member-authenticated):
  - `GET /api/v2/projects/:projectId/runtime-errors/groups`
  - `GET /api/v2/projects/:projectId/runtime-errors/groups/:groupId`
  - `PATCH /api/v2/projects/:projectId/runtime-errors/groups/:groupId`
  - `GET/POST /api/v2/projects/:projectId/runtime-errors/tokens`
  - `POST /api/v2/projects/:projectId/runtime-errors/tokens/:tokenId/revoke`
