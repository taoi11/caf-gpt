# CAF-GPT TODO

This file tracks project-level work that should survive across coding sessions and agents. Keep it practical: items here should be specific enough for the next agent to pick up without reconstructing context from scratch.

## How to Use This File

- Put active work in `Active TODOs`.
- Move uncertain or lower-priority ideas to `Parking Lot`.
- Record completed work in `Log` with the date and a short outcome.

## Active TODOs

None.

## Parking Lot

None.

## Log

### 2026-09 → 2026-12

Outcome summary of merged work after the 2026-08-30 entry (PRs #62–#110):

- **Memory hardening (Sep):** oversize rejects and dual/same-step memory tool calls fail cleanly; snapshot retention hardened (`UserAgent`, `MemoryFooAgent`).
- **Observability (Oct):** Workers Traces enabled; one privacy-safe, correlated email-path log per fetch with an allowlisted `emailRef` and per-module redaction helpers (`LogRedaction.ts`).
- **Replies and threading (Oct–Nov):** replies quote the inbound thread in Outlook's layout with an allowlisted CSS sanitizer; the quoted `Sent:` offset is learned from the user's own quote into UserAgent DO SQLite; Exchange `Thread-Index`/`Thread-Topic` propagation; thread history kept in DO SQLite with retention and caps. See the `outlook-quoted-reply` skill.
- **Clef gates:** reply gate and DOAD/QR&O shortlist landed, then were removed and the LLM flow restored (#94). The Clef prompt-injection screen remains a spec only (`src/ClefInjectionScreen.spec.md`), unimplemented.
- **Model split and routing (Nov–Dec):** main/feedback-note/research/memory selections in `src/config.ts` (GLM-5.3 main+memory, Gemini 4 Neon feedback via AI Gateway, DeepSeek V4.1 Flash research); specialists moved off retired glm-5.3-flash; agent and storage duplication reduced without contract changes; indexed answers forced through `submit_answer` with read-citation checks; manifest validation, atomic thread history, and inbound error replies fixed (#100–#106).
- **Homepage (Dec):** meta description and restyle as an unofficial admin form with the UNOFFICIAL stamp (#107–#110).

### 2026-08-30

- Implemented 8k reject loop + last-10 DO SQLite snapshots. Plan: `plan-memory.md` (closed; both phases implemented and verified against the code).

### 2026-08-29

- Dropped the Neon pgvector parking-lot item. Retrieval stays R2 path-based.

### 2026-08-21

- Reworked the DOAD and QR&O indexes into one shared manifest table shape (`| Id | Title | File |`) with a common parser in `src/agents/utils/ManifestParser.ts`. `ToolReadingAgent` now builds the Id→File allowlist from the manifest for both domains; per-domain parsing (DOAD id regex, QR&O list/table path parser) was deleted, and the QR&O path-safety rules (no absolute, dot/empty segments, backslash, or traversal) moved to the shared validators. The DOAD table asset gained its File column; the QR&O index is R2-only and must be rewritten to the table shape and re-uploaded before deploying this branch. *(Resolved same day: `7f117a8` points QR&O at the `qro/index_v2.md` manifest on R2 and `6cdf0ca` points DOAD at `doad/index_v2.md`; both are on main.)*

### 2026-07-20

- Simplified email delivery for the hobby-project scope: authorized inbound mail now routes directly by normalized envelope sender, successful responses use the official Agents SDK `sendEmail()` helper, and generic pre-send error responses use `replyToEmail()`.
- Reworked reply-all to mirror normal email clients: valid `Reply-To` mailboxes are primary recipients, original `To` then `Cc` participants are preserved after safety filtering, and valid external recipients are allowed.
- Removed signed routing, the durable delivery ledger, fingerprint-bearing memory tasks, detailed tracing, and failover state machinery. Duplicate inbound delivery is now an accepted tradeoff.

### 2026-07-16

- Kept sender authorization as a code-reviewed non-overridable policy, added strict outbound header validation, and changed coordinator/specialist failures to reach the sender-only error boundary without degraded model content.
- Closed the no-degraded-mode boundary review by documenting and testing that core email processing fails cleanly while post-send scheduled memory updates remain independently retryable.

### 2026-06-15

- Replaced the DOAD/QR&O selector-loader-answer flow with a one-call tool-reading pattern: each specialist now receives its index up front, validates `read_file` requests against that index, caps reads at three successful documents and five total attempts, and fails cleanly after the correction budget is exhausted.

### 2026-06-03

- Migrated the email spine to Cloudflare Agents SDK: added `UserAgent` as a Durable Object-backed per-user agent keyed by normalized full sender email and routed inbound mail through `routeAgentEmail`.
- Moved user memory from Hyperdrive/Postgres to Agent state, replaced `ctx.waitUntil` memory writes with durable `this.schedule("runMemoryUpdate")`, removed Hyperdrive/Postgres code and bindings, and chose lazy memory rebuild with no Neon backfill.
- Removed unwired tool factories, legacy iteration middleware, stale email sender/threading handlers, and stale test mocks; added Workers-pool Durable Object tests for routing, reply sending, scheduling, and state updates.

### 2026-06-02

- Reworked outbound email for Cloudflare Email Service: added the `send_email` binding, preserved inbound CC parsing, added reply-all CC handling for normal replies, and kept error responses sender-only.
- Reviewed Cloudflare Workers platform configuration before deploy: moved the compatibility date forward, kept `nodejs_compat` and assets intentionally, cleaned up generated-versus-manual Env typing, and documented required secrets.
- Created the project TODO structure for cross-session task tracking.
