# Soundverse AI — Enterprise API Platform

Self-serve developer API and dashboard for AI music generation. Built to enforce multi-dimensional enterprise contracts—monthly credit allowances, parallel generation limits, hourly/daily rate limits, license tiers, idempotency, signed webhooks with SSRF protection, and an append-only usage ledger.

---

## Setup & One-Command Run

### Prerequisites
- **Node.js v22+** (uses built-in `node:sqlite` `DatabaseSync`; verified on `v24.14.0`)
- **npm**

### Environment Variables
Create a `.env` file in the project root (see `.env` for the current local configuration; never commit real provider keys):

```env
PORT=5000
NODE_ENV=development
BASE_URL=http://localhost:5000
JWT_SECRET=change-me
API_KEY_SIGNING_SECRET=change-me
SQLITE_PATH=./data/soundverse.db
STORAGE_DIR=./data/audio
MUSIC_PROVIDER=elevenlabs        # 'elevenlabs' or 'mock'
ELEVENLABS_API_KEY=              # Required when MUSIC_PROVIDER=elevenlabs
MOCK_LATENCY_MS=1500
```

### Start the Server & Background Worker
```bash
npm install && npm start
```

For development with file-watch auto-reload:
```bash
npm run dev
```

Once running:
- **Developer Dashboard:** [http://localhost:5000](http://localhost:5000)
- **Interactive API Docs (Swagger UI):** [http://localhost:5000/docs](http://localhost:5000/docs)
- **OpenAPI Spec:** [http://localhost:5000/openapi.yaml](http://localhost:5000/openapi.yaml) ([`openapi.yaml`](openapi.yaml))
- **Quickstart Guide:** [http://localhost:5000/quickstart](http://localhost:5000/quickstart) ([`QUICKSTART.md`](QUICKSTART.md))
- **Health Check:** [http://localhost:5000/health](http://localhost:5000/health)

### Run the Test Suite
```bash
npm test
```
This runs `node tests/run-all.js` against an in-memory SQLite database (`:memory:`) and an ephemeral Express server on port `3099`, executing all **14 acceptance scenarios** plus **3 should-have checks** (**30/30 assertions passing**).

---

## Architecture Overview

The application runs as a single Node.js process (`src/index.js`) hosting both the Express HTTP API (`src/app.js`) and the polling background worker (`src/services/worker.js`):

```
Client / Developer
  │  Authorization: Bearer sk_live_... / sk_test_...
  │  Idempotency-Key: <key>
  ▼
Express API (:5000) — src/app.js
  ├─ /auth/*        ──► Email/Password (bcrypt + JWT) & Google Sign-In (src/routes/auth.js)
  ├─ /dashboard/*   ──► Account, Plan, Keys, Usage, Audit, Team RBAC (src/routes/dashboard.js)
  └─ /v1/*          ──► Public API (src/routes/v1.js)
                         │
                         ├─ apiKeyAuth (SHA-256 lookup, revocation, scope check)
                         ├─ rateLimiter (in-memory sliding window: req/hr & req/day)
                         ├─ idempotencyMiddleware (body hash, 409 in-flight, 422 mismatch)
                         └─ accountLock (per-account mutex) ──► checkAndReserveCredits()
                                                                 + INSERT generation ('queued')
                                                                        │
                                                                        ▼
SQLite (node:sqlite, WAL mode) ◄──────────────────────────────── Background Worker (400ms poll)
  • plans, users, accounts, memberships                           • Claims 'queued' -> 'running'
  • api_keys (SHA-256 hash + prefix)                              • Calls Mock or Resilient ElevenLabs
  • generations (queued -> running -> succeeded|failed|canceled)  • Writes audio to STORAGE_DIR
  • usage_ledger (append-only debits & negative refunds)          • Signs expiring /v1/audio URL
  • idempotency_keys, webhook_endpoints, webhook_deliveries       • Queues & delivers HMAC webhooks
  • audit_log
```

### Key Directories & Modules
- [`src/config.js`](src/config.js) — Environment configuration, credit costs (`royalty_free: 1`, `sync: 6`, `full_ownership: 14`), and 60s duration billing unit.
- [`src/db/connection.js`](src/db/connection.js) — `node:sqlite` (`DatabaseSync`) initialization, WAL mode, schema migrations, and plan seeding (`sandbox`, `starter`, `growth`).
- [`src/services/accounts.js`](src/services/accounts.js) — Multi-tenant `users` + `memberships` identity model, invite-aware login/signup, and plan updates.
- [`src/services/apiKeys.js`](src/services/apiKeys.js) — Key creation (secret returned once), listing, immediate revocation, and rotation.
- [`src/services/generations.js`](src/services/generations.js) & [`src/services/metering.js`](src/services/metering.js) — `AccountLock`-serialized parallel limit checks, license enforcement, and append-only `usage_ledger` debits/refunds.
- [`src/services/provider.js`](src/services/provider.js) — `ElevenLabsMusicProvider`, `MockMusicProvider`, `BackupMusicProvider`, and `ResilientMusicProvider` failover wrapper.
- [`src/services/webhooks.js`](src/services/webhooks.js) & [`src/utils/ssrf.js`](src/utils/ssrf.js) — SSRF validation, HMAC-SHA256 payload signing (`X-Webhook-Signature`), and exponential backoff retries.
- [`src/services/worker.js`](src/services/worker.js) — Background job execution, credit refund on failure, and webhook delivery polling.
- [`public/index.html`](public/index.html) — Minimalist developer dashboard UI.

---

## Honest Status Table

| Category | Requirement | Status | Implementation Notes & Known Gaps |
|---|---|---|---|
| **Must: Accounts** | Sign up, verify email, log in, dashboard | **Partial / Works** | Sign-up, login, JWT sessions, and minimalist dashboard work. Note: `POST /auth/signup` auto-verifies email immediately rather than requiring the user to click the logged verification link (though `GET /auth/verify?token=...` is implemented). |
| **Must: API Keys** | Secret shown once, list, revoke, rotate, test/live modes, scopes | **Complete** | SHA-256 hashed in `api_keys`; `sk_test_` never hits paid provider or deducts credits; `generations:write` & `generations:read` enforced. Rotation immediately revokes the old key (no overlap window). |
| **Must: Async Generation** | Create (202), status, list, cancel, real model, expiring URL | **Partial / Works** | Full state machine (`queued -> running -> succeeded \| failed \| canceled`), ElevenLabs primary provider, HMAC-signed expiring `/v1/audio/:filename` URLs. **Gaps:** Audio is stored on local disk (`./data/audio`) rather than S3/MinIO; canceling a `running` job refunds credits and updates DB status, but does not abort an in-flight ElevenLabs HTTP call; jobs stuck in `running` during a process crash are not auto-requeued on startup. |
| **Must: Limits & Metering** | Plans table limits under concurrency, error shape, rate-limit headers, append-only ledger | **Partial / Works** | `AccountLock` + SQLite WAL enforces parallel limits and monthly allowance atomically; `usage_ledger` is append-only; `X-RateLimit-Limit`, `X-RateLimit-Remaining`, and `Retry-After` headers are set. **Gap:** Hourly/daily rate limiter (`src/middleware/rateLimiter.js`) is in-memory (`Map`), so counts reset on server restart. |
| **Must: Idempotency** | `Idempotency-Key` prevents duplicate creation/billing | **Complete** | Body SHA-256 checked; in-flight returns `409 Conflict`, identical retry returns cached `202` with `Idempotent-Replay: true`, body mismatch returns `422`. |
| **Must: Webhooks** | Register endpoint, signed completion/failure events, retries | **Partial / Works** | HMAC-SHA256 signed via `X-Webhook-Signature: t=...,v1=...`, SSRF check on IPv4 private/metadata ranges, exponential backoff on network errors. **Gaps:** HTTP 4xx/5xx responses from a receiver are currently marked delivered instead of retried; SSRF check inspects literal IPs/hostnames without DNS resolution (vulnerable to DNS rebinding / IPv6). |
| **Must: Docs** | OpenAPI spec & 5-minute quickstart | **Complete** | `openapi.yaml` (OpenAPI 3.0.3) served at `/docs` (Swagger UI) and `/openapi.yaml`; `QUICKSTART.md` served at `/quickstart`. |
| **Must: Tests** | Concurrency & acceptance scenarios 1–14 | **Complete** | `npm test` (`tests/run-all.js`) passes **30/30** assertions covering all 14 scenarios + 3 should-haves. Note: `tests/concurrency.test.ts` and `tests/scenarios.test.ts` are unused TypeScript scaffolds from an earlier setup. |
| **Should: Usage View** | Credits used/remaining, per key & per day | **Complete** | Dashboard and `GET /v1/usage` read directly from `usage_ledger`. |
| **Should: Audit Log** | Key creation, rotation, revocation log | **Complete** | Persisted in `audit_log` and displayed in the dashboard. |
| **Should: Provider Failover** | Fallback when primary model is down/slow | **Partial / Works** | `ResilientMusicProvider` fails over from ElevenLabs to `BackupMusicProvider` (synthetic WAV audio) after timeout/error. **Trade-off:** Synthetic backup audio does not match ElevenLabs quality/licensing semantics for live paid tiers. |
| **Should: Team Members** | At least two roles | **Complete** | `owner`, `developer`, and `viewer` roles with `memberships` table and workspace switcher. |
| **Could Haves** | TS/Python SDK, Stripe overage, Admin view, MCP server | **Cut** | Explicitly omitted to focus on core concurrency, metering, and security (see `DECISIONS.md`). |

> **Repo Housekeeping Note:** `docker-compose.yml`, `Dockerfile`, `knexfile.ts`, `jest.config.js`, and `Makefile` remain from an earlier PostgreSQL/Redis/MinIO/TypeScript scaffold and are not wired to the active `node:sqlite` JavaScript runtime (`npm start` / `npm test`).
