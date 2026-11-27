# Security Threat Model (SECURITY.md)

This one-page threat model covers the primary assets, attack vectors, implemented controls, and known unmitigated gaps in the **Soundverse AI Enterprise API Platform**.

---

## 1. Protected Assets
1. **Billing & Plan Capacity:** Monthly credit allowance, parallel generation slots, and license tier restrictions.
2. **API Key Secrets:** Live and test bearer tokens (`sk_live_...`, `sk_test_...`) that authorize spend and job access.
3. **Internal Network & Cloud Metadata:** Host/VPC endpoints reachable from outbound webhook requests.
4. **Generated Audio & Tenant Data:** Private generation metadata, usage ledgers, and audio files.

---

## 2. Threat Vectors & Mitigations

| Threat | Mitigation Implemented | Code Location |
|---|---|---|
| **API Key Leakage / DB Compromise** | Keys have 160-bit entropy (`crypto.randomBytes(20)`). Raw secrets are returned once at creation; only `SHA-256` hashes and non-secret `key_prefix` values are stored. | `src/utils/crypto.js`, `src/services/apiKeys.js` |
| **Revoked Key Reuse** | `apiKeyAuth` checks `is_revoked` in SQLite on every request; revoked or rotated keys fail immediately with `401 Unauthorized`. | `src/middleware/apiKeyAuth.js` |
| **Privilege Escalation (Scopes & RBAC)** | API routes enforce `generations:write` / `generations:read` scopes (`403 insufficient_scope`). Dashboard routes enforce `owner` / `developer` / `viewer` roles (`requireRole`). | `src/middleware/apiKeyAuth.js`, `src/middleware/authenticate.js` |
| **Concurrency Double-Spend & Parallel Bypass** | `AccountLock` serializes per-account parallel job counts, license checks, and append-only `usage_ledger` inserts. | `src/utils/lock.js`, `src/services/generations.js` |
| **Duplicate Billing on Retries** | `idempotencyMiddleware` locks `Idempotency-Key` in-flight (`409`), replays identical retries (`202`), and rejects body changes (`422`). | `src/middleware/idempotency.js` |
| **Cross-Tenant ID Enumeration** | All `/v1/generations` and `/v1/webhook_endpoints` queries filter by `account_id`. Foreign IDs return `404 Not Found` rather than `403`. | `src/services/generations.js`, `src/services/webhooks.js` |
| **SSRF via Webhook URLs** | `validateWebhookUrl` requires `http:`/`https:`, blocks `localhost`, `0.0.0.0`, `169.254.169.254`, and IPv4 private/loopback/link-local CIDRs (`127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`) with `400 invalid_webhook_url`. | `src/utils/ssrf.js` |
| **Webhook Tampering & Replay** | Deliveries include `X-Webhook-Signature: t=<unix>,v1=<hmac-sha256>` signed with the endpoint's `whsec_...` secret so receivers can verify integrity and reject stale timestamps (e.g., >300s). | `src/services/webhooks.js`, `src/utils/crypto.js` |
| **Unauthorized Audio Hotlinking** | `/v1/audio/:filename` requires `expires` and `signature` query params verified with `crypto.timingSafeEqual` (default 1h TTL). | `src/routes/v1.js`, `src/utils/crypto.js` |

---

## 3. What We Did NOT Protect Against (Known Gaps & Why)

1. **DNS Rebinding & IPv6 SSRF:** `validateWebhookUrl()` inspects literal IPv4 strings and static hostnames (`localhost`, `169.254.169.254`), but does **not** resolve DNS at registration/delivery time or parse IPv6 (`::1`, `fc00::/7`, `fe80::/10`). A domain resolving to `127.0.0.1` or `169.254.169.254` would bypass the check. *Why:* Deferred for a 2-day prototype; production requires a custom DNS-pinning HTTP agent (`dns.lookup` validation before socket connect).
2. **Distributed / Multi-Instance Rate Limiting & Locking:** `AccountLock` and `rateLimiter` (`hourlyBuckets`, `dailyBuckets` `Map`s) live in Node.js process memory. Rate-limit counters reset on restart and would not synchronize across multiple replicas. *Why:* Single-process SQLite architecture was chosen for zero-dependency portability.
3. **Default Dev Fallback Secrets:** `src/config.js` provides fallback values for `jwtSecret` and `apiKeySigningSecret` if env vars are unset so local demos work out-of-the-box. In production, startup should fail closed if these secrets are missing.
4. **Input Validation & CSP Hardening:** `express.json()` has no strict schema validator beyond basic field checks, and Helmet/CSP headers are not configured for the dashboard UI.
5. **Webhook Receiver Error Retries:** `deliverWebhook()` retries on network/timeout errors, but treats any HTTP response (including `500`) as `delivered_at` set. Production should retry on `res.status >= 500` or `429`.
