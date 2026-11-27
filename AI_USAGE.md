# AI Assistance Disclosure (AI_USAGE.md)

This document details how AI coding assistants were used while building the **Soundverse AI Enterprise API Platform**, what was delegated, what was reviewed line-by-line, and concrete cases where AI-generated code or documentation was wrong or subtly flawed and had to be corrected.

---

## 1. AI Tools Used
- **Antigravity / LLM coding assistants** (used for scaffolding, refactoring UI/docs, and drafting test cases).

---

## 2. What Was Delegated
- Initial Express router boilerplate (`src/routes/v1.js`, `src/routes/dashboard.js`, `src/routes/auth.js`) and error class definitions (`src/utils/errors.js`).
- Drafting `openapi.yaml` and `QUICKSTART.md`.
- Drafting the HTML/CSS/JS developer dashboard (`public/index.html`) and simplifying it to a minimalist dark UI.
- Scaffolding the 14-scenario test runner (`tests/run-all.js`).

---

## 3. What Was Reviewed Line-by-Line
- **Concurrency & Metering (`src/services/generations.js`, `src/services/metering.js`, `src/utils/lock.js`):** Verified that `AccountLock` wraps the parallel job count check, license validation, `usage_ledger` debit, and `generations` insert in a single serialized critical section.
- **Idempotency Middleware (`src/middleware/idempotency.js`):** Verified request body hashing, in-flight locking (`409 Conflict`), cached replay (`202`), and body-mismatch rejection (`422`).
- **SSRF & Crypto Utilities (`src/utils/ssrf.js`, `src/utils/crypto.js`):** Checked bitwise IPv4 CIDR calculations (`>>> 0`), HMAC-SHA256 signing/verification (`crypto.timingSafeEqual`), and key prefix/hash handling.
- **Multi-Tenant Auth & RBAC (`src/services/accounts.js`, `src/middleware/authenticate.js`):** Audited workspace resolution and role checks (`owner`, `developer`, `viewer`).

---

## 4. Concrete Cases Where AI Was Wrong or Subtly Off

### Case 1: In-Flight Idempotency Race Condition
- **AI Initial Output:** The first version of `idempotencyMiddleware` only inserted into `idempotency_keys` *after* the route handler finished and sent a response.
- **Why It Was Wrong:** If two identical `POST /v1/generations` requests with the same `Idempotency-Key` arrived concurrently (Scenario 6), both passed the initial `SELECT` check before either wrote to the DB, creating and billing two jobs.
- **Fix:** Inserted an in-flight stub row with `locked = 1` *before* calling `next()`, so concurrent duplicates hit the lock check (`existing.locked && !existing.response_status`) or `UNIQUE` error and return `409 Conflict` (`idempotency_key_in_progress`).

### Case 2: Sub-Minute Duration Pricing (`Math.floor` vs `Math.ceil`)
- **AI Initial Output:** Duration units were initially calculated with `Math.floor(durationSec / 60)`.
- **Why It Was Wrong:** Any generation under 60 seconds (such as the default `30` seconds) evaluated to `0` units, charging `0` credits on live keys.
- **Fix:** Changed `calculateCredits()` in `src/services/metering.js` to `Math.ceil(durationSec / config.maxDurationPerCredit)` so 1–60s bills 1 unit, 61–120s bills 2 units, etc.

### Case 3: Mutating Ledger Rows on Job Failure Instead of Compensating Refunds
- **AI Initial Output:** On provider failure, the AI initially suggested `DELETE FROM usage_ledger WHERE generation_id = ?` (or updating `credits = 0`).
- **Why It Was Wrong:** Mutating or deleting rows breaks the append-only financial ledger requirement and makes historical reconciliation impossible.
- **Fix:** Implemented `refundCredits()` in `src/services/metering.js` to append a compensating negative row (`credits: -credits`, `description: "Refund for failed generation ..."`), keeping the ledger strictly append-only.

### Case 4: Invited Team Members Spawning Isolated Personal Accounts
- **AI Initial Output:** `createAccount` and `loginWithGoogle` coupled user identity 1:1 with `accounts`. When an invited team member logged in for the first time, the code checked only `accounts.email`, didn't find one, and auto-created a brand-new empty `starter` account for them instead of attaching them to the inviter's workspace.
- **Fix:** Separated `users` and `memberships` in `src/db/connection.js` and added `activatePendingMemberships()` + `resolveUserWorkspaces()` in `src/services/accounts.js` so a personal workspace is only created when a user has zero active memberships and zero pending invites.

### Case 5: Leftover Mismatched Documentation & Scaffold Files
- **AI Initial Output:** Earlier generated docs (`DECISIONS.md`, `AI_USAGE.md`, `README.md`) referenced `.ts` source files (`src/services/generations.ts`), PostgreSQL/MinIO, an "overlap grace period" on key rotation, and `X-Soundverse-Signature`—none of which matched the actual `.js` codebase (`node:sqlite`, immediate revocation in `rotateApiKey`, `X-Webhook-Signature` header).
- **Fix:** Audited every file in `src/` and `tests/run-all.js` and rewrote all four markdown deliverables to reflect exact implemented symbols, headers, and known gaps.
