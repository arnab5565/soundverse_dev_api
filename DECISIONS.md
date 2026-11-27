# Architecture & Engineering Decisions (DECISIONS.md)

This document records the core architectural decisions, trade-offs, clarified assumptions, acceptance scenario behaviors, and explicit scope cuts for the **Soundverse AI Enterprise API Platform**.

---

## 1. Key Architectural Decisions

### Decision 1: Per-Account Async Mutex (`AccountLock`) + SQLite WAL for Concurrency Control
- **Options Considered:**
  1. Optimistic concurrency with version columns and retry loops.
  2. PostgreSQL row-level locking (`SELECT ... FOR UPDATE`).
  3. An in-process per-account async mutex (`src/utils/lock.js`) serializing limit checks, ledger inserts, and job creation over SQLite in WAL mode.
- **Choice:** `AccountLock` wrapping synchronous `node:sqlite` (`DatabaseSync`) operations.
- **Trade-off:** Different accounts execute concurrently without blocking each other, while requests for the *same* account are strictly serialized through the check-and-reserve critical section (parallel count + allowance check + `usage_ledger` insert + `generations` insert). This eliminates TOCTOU race conditions in a single-node deployment without requiring external Redis/Postgres infrastructure.
- **What Would Change Our Mind:** Scaling horizontally across multiple API instances/containers would require moving the lock and rate-limit state to Redis (e.g., Redlock / Lua scripts) or PostgreSQL `SELECT ... FOR UPDATE`.

### Decision 2: Node.js Native `node:sqlite` (`DatabaseSync`) Instead of External Postgres/Redis
- **Options Considered:**
  1. PostgreSQL + Redis + MinIO (via `docker-compose.yml`).
  2. Native C++ SQLite addon (`better-sqlite3`).
  3. Node.js built-in `node:sqlite` (`DatabaseSync`) with `PRAGMA journal_mode = WAL` and `PRAGMA busy_timeout = 5000`.
- **Choice:** Built-in `node:sqlite` (`src/db/connection.js`).
- **Trade-off:** Zero native compilation and zero external database containers required to boot or run `npm test`. The trade-off is single-node persistence and local disk audio storage (`./data/audio`) instead of S3/MinIO.
- **What Would Change Our Mind:** Multi-instance production deployment or high write-concurrency across independent worker pods.

### Decision 3: SHA-256 Hashing for API Keys (vs. bcrypt)
- **Options Considered:**
  1. Plaintext storage (rejected immediately).
  2. `bcrypt` / `argon2` per-key hashing.
  3. `SHA-256` digest of 160-bit random keys (`crypto.randomBytes(20)`), stored alongside a non-secret `key_prefix`.
- **Choice:** `SHA-256` (`src/utils/crypto.js`) for API keys; `bcrypt` (`bcryptjs`, cost 10) for user passwords.
- **Trade-off:** `bcrypt` on every API request would add ~50–100ms of CPU latency and bottleneck polling/high-throughput clients. Because API keys have 160 bits of cryptographic entropy, `SHA-256` lookup is both fast (<1ms) and resistant to brute-force/rainbow attacks.
- **What Would Change Our Mind:** If keys were ever user-chosen or low-entropy.

### Decision 4: Append-Only `usage_ledger` with Compensating Refunds
- **Options Considered:**
  1. Mutable `credits_remaining` counter on the `accounts` table.
  2. Immutable, append-only `usage_ledger` summing debits and negative compensating refunds for the active billing period.
- **Choice:** Append-only `usage_ledger` (`src/services/metering.js`).
- **Trade-off:** Computing usage requires a `SUM(credits)` query scoped by `(account_id, period_start, period_end)` rather than reading a single column, but every credit movement is auditable and reconcilable. Failed or canceled jobs never `DELETE` or `UPDATE` historical rows; they insert a negative `credits` row (`refundCredits`).
- **What Would Change Our Mind:** Millions of ledger rows per account per month, at which point we would add periodic balance snapshots while keeping the ledger append-only.

### Decision 5: Reject at Parallel Limit (`429`) Instead of Server-Side Queueing
- **Options Considered:**
  1. Accepting and queueing excess jobs beyond the plan's `parallel_generations` limit.
  2. Rejecting excess requests immediately with `429 Too Many Requests` (`parallel_limit_reached`) and `Retry-After`.
- **Choice:** Immediate rejection (`429 parallel_limit_reached`) in `src/services/generations.js`.
- **Trade-off:** Prevents unbounded queue growth and gives enterprise integrators deterministic backpressure signals (`Retry-After: 5`) so their own job orchestrators can pace submissions.
- **What Would Change Our Mind:** If customers explicitly contracted for burst-queueing with guaranteed SLA drain times.

### Decision 6: Immediate Revocation on Key Rotation vs. Grace Period
- **Options Considered:**
  1. Keeping the old key valid for an overlap grace period (e.g., 24h) after rotation.
  2. Atomically creating the new key and immediately revoking the old key in `rotateApiKey()` (`src/services/apiKeys.js`).
- **Choice:** Immediate creation of the replacement key followed by immediate revocation of the old key.
- **Trade-off:** Eliminates the window where a compromised key remains valid after rotation, at the cost of requiring clients to switch to the new secret returned by the rotate call without overlap. (Scenario 3 in `tests/run-all.js` verifies the new key succeeds immediately and the old key returns `401`).
- **What Would Change Our Mind:** Enterprise customers requiring zero-coordination rolling deploys across fleets would benefit from an optional `grace_period_sec` parameter on rotation.

### Decision 7: Primary Model (`ElevenLabs`) with `Mock` & `Backup` Failover
- **Options Considered:**
  1. Single hardcoded external provider (fails jobs on any timeout/5xx).
  2. `ResilientMusicProvider` (`src/services/provider.js`) calling ElevenLabs (`/v1/sound-generation`) with a 65s timeout and failing over to `BackupMusicProvider` (synthetic harmonic chord audio) on error/timeout, plus `MockMusicProvider` for `sk_test_` keys.
- **Choice:** `ResilientMusicProvider` for `sk_live_` keys (unless `MUSIC_PROVIDER=mock`), `MockMusicProvider` for `sk_test_` keys.
- **Trade-off:** Keeps total model spend well under $10 and prevents job failures during transient ElevenLabs outages. **Honest caveat:** Failing over to synthetic audio changes the actual output model (`mock/backup-v1`), which in a real commercial product would need explicit customer opt-in or a licensed secondary model (e.g., MiniMax/Lyria) so rights/quality expectations aren't silently altered.
- **What Would Change Our Mind:** Production launch with paying sync/full-ownership customers—where we would restrict failover to models with equivalent commercial licensing or fail + refund instead of substituting synthetic audio.

### Decision 8: Multi-Tenant `users` + `memberships` Separation
- **Options Considered:**
  1. 1:1 coupling of user login to a single `accounts` row.
  2. Separating user identity (`users`) from workspaces (`accounts`) via `memberships` (`owner`, `developer`, `viewer`).
- **Choice:** Separate `users` and `memberships` tables (`src/db/connection.js`, `src/services/accounts.js`).
- **Trade-off:** Slightly more complex login resolution (`resolveUserWorkspaces`), but prevents invited team members from accidentally spawning isolated personal accounts instead of joining their organization's workspace.

---

## 2. Clarified Assumptions Where the Brief Was Unclear

1. **Monthly Reset Semantics:** Allowance resets on the 1st of each calendar month (`getCurrentPeriod()` in `src/services/metering.js`). Unused credits do not roll over.
2. **Duration Billing:** `Math.ceil(duration_sec / 60) * base_cost`. A 30s `royalty_free` track costs 1 credit; a 65s track costs 2 credits. Note: ElevenLabs `/v1/sound-generation` caps `duration_seconds` at 22s, so live requests >22s are clamped to 22s at the provider call while billed according to requested `duration_sec`.
3. **Sandbox Plan with Live Keys:** Because Sandbox has `monthly_allowance = 0` and `beyond_allowance = 'none'`, `sk_live_` keys on Sandbox are rejected with `429 allowance_exceeded`; Sandbox accounts must use `sk_test_` keys.
4. **Cross-Tenant Reads:** Accessing another account's generation or API key returns `404 Not Found` (not `403`) to prevent resource ID enumeration.
5. **Expiring Audio URLs:** Stored locally in `STORAGE_DIR` and served via `/v1/audio/:filename?expires=<unix>&signature=<hmac>` with a 1-hour (`3600s`) TTL instead of S3/MinIO presigned URLs.

---

## 3. Chosen Behavior for Each Acceptance Scenario (1–14)

| # | Scenario | Chosen Behavior | Verified Code / Status |
|---|---|---|---|
| **1** | Secret concealment & scopes | Secret returned once on creation; `listApiKeys` strips `key_hash`. Missing scope returns `403 insufficient_scope`. `last_used_at` updates on valid requests. | `201`, `403`, `200` |
| **2** | Revoked key immediate effect | `apiKeyAuth` queries `is_revoked` on every request; revoked key fails on next request. | `401 invalid_api_key` |
| **3** | Key rotation | `rotateApiKey` issues new secret and immediately retires the old key; new key works immediately. | `200` (new), `401` (old) |
| **4** | 20 instant requests at Starter parallel limit (3) | `AccountLock` serializes checks; exactly 3 queued (`202`), 17 rejected (`429 parallel_limit_reached`). | `202` x3, `429` x17 |
| **5** | 5 credits left, 10 instant `royalty_free` requests | `AccountLock` + `usage_ledger` allows exactly 5 (`202`) and hard-stops 5 (`429 allowance_exceeded`). | `202` x5, `429` x5 |
| **6** | Idempotency retries & body reuse | In-flight returns `409`; identical retry returns cached `202` (`Idempotent-Replay: true`); altered body returns `422`. | `409`, `202`, `422` |
| **7** | Mid-job model failure | Worker marks job `failed`, appends negative compensating row to `usage_ledger` (net = 0), queues `generation.failed` webhook. | Net `0` credits |
| **8** | Account B requests Account A's job | `WHERE id = ? AND account_id = ?` returns no row -> `404 Not Found`. | `404` |
| **9** | Quickstart with `sk_test_` key | Routes to `MockMusicProvider`, `credits_charged: 0`, polling returns `200`. | `202` (`0` credits), `200` |
| **10** | Webhook down/recovery & replay | Exponential backoff retries (`10 * 3^(attempt-1)`s, max 5) on network errors; `X-Webhook-Signature: t=...,v1=...` enables 300s replay window check. | HMAC-SHA256 + timestamp |
| **11** | Webhook SSRF (`169.254.169.254`) | `validateWebhookUrl` blocks private/link-local/loopback IPv4 ranges & metadata hostnames. | `400 invalid_webhook_url` |
| **12** | Growth (1,500 used) downgraded to Starter (200) | Immediate hard stop: `1500 > 200` rejects next live generation with `429 allowance_exceeded`. | `429 allowance_exceeded` |
| **13** | Starter requests `full_ownership` | Plan `licenses_available` check rejects with `403 license_not_available`. | `403 license_not_available` |
| **14** | Polling while at parallel limit | `GET /v1/generations` & `GET /v1/generations/:id` never consume parallel generation slots. | `200 OK` |

---

## 4. Scope Cuts ("Could Haves")

All **Could Haves** were intentionally omitted to keep the 2-day scope focused on concurrency correctness, metering integrity, and security:
1. **TypeScript / Python SDK:** `openapi.yaml` provides the full contract; callers can use `curl`, `fetch`, or generated clients.
2. **Stripe Test-Mode Overage Billing:** Growth plan tracks usage beyond 2,000 credits in `usage_ledger` (`beyond_allowance = 'overage'`), but no Stripe API integration was built.
3. **Dedicated Admin View:** Plan changes are supported directly via `POST /dashboard/plan` and the dashboard plan selector for account owners.
4. **MCP Server:** Not implemented; HTTP REST + OpenAPI is the primary interface.
