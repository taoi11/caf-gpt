# CAF-GPT

AI-powered email agent for the Canadian Armed Forces, crafted with TypeScript and deployed on Cloudflare Workers.

> **Disclaimer:** CAF-GPT is an **unofficial** hobby project. It is **not** an official Government of Canada / DND / CAF application and is **not** affiliated with or endorsed by the Government of Canada, DND, or the CAF.

## Quick Start

```bash
npm install
npm run dev
npm run deploy
```

## Features

- **Email Processing**: Receives emails via Cloudflare Email Workers
- **AI Agent Coordination**: Multi-agent system for policy research and feedback generation
- **Outlook-Style Reply-All**: Replies to valid Reply-To/From mailboxes and filtered original To/Cc recipients, including external participants
- **Document Retrieval**: Access to CAF policies stored in Cloudflare R2
- **Memory Management**: Per-user context stored in Cloudflare Agents Durable Object state

## Architecture

```text
Email → Cloudflare Email Routing → sender-based Agent resolver
                                      ↓
                         UserAgent Durable Object
                         (per normalized sender email)
                                      ↓
                              AgentCoordinator
                                      ↓
                         Prime Foo Agent (orchestrator)
                         /        |         \
           LeaveFoo  PaceFoo  DoadFoo  QroFoo (sub-agents)
                                      ↓
                Agents SDK sendEmail through Email Service
                                      ↓
                      Reply-all participants
```

Authorized inbound messages route directly to the `UserAgent` keyed by the normalized SMTP envelope sender; unsigned or stale agent-routing headers do not change that identity. Successful responses use the official Agents SDK `Agent.sendEmail()` helper. Reply-all sends to every valid, unique `Reply-To` mailbox, or RFC `From` when no valid `Reply-To` mailbox remains, then preserves original `To` followed by `Cc` as filtered CC recipients. It excludes `Bcc`, malformed or duplicate addresses, sender and primary identities, and CAF-GPT/self addresses, while retaining valid external participants.

Processing failures before the normal send attempt receive one generic sender-only reply through `Agent.replyToEmail()`. Once `sendEmail()` is invoked, a failure is logged and processing stops without a second fallback message. The application keeps basic operational logs and disables Agents SDK email event emission; it does not maintain a delivery ledger or detailed tracing pipeline.

## Setup

### 1. Install Dependencies

```bash
npm install
```

### 2. Configure Cloudflare AI Binding

The committed `wrangler.jsonc` configures the `AI` Worker binding. `src/config.ts` has four model selections. The main agent (Prime Foo) and memory use native Workers AI `@cf/zai-org/glm-5.3`. Feedback notes use Google `gemini-4-neon`, configured as `google/gemini-4-neon`, temperature 1 and native `thinkingLevel: "high"`. `@ai-sdk/google` builds and parses native Generate Content requests; a scoped transport sends that JSON through the catalog `AI.run` path with `returnRawResponse: true` and per-request `cf-aig-allowed-providers: google-vertex-ai`, rather than the Google AI Studio passthrough. This keeps Gemini semantics and the gateway's ZDR setting without a provider key or broader gateway-setting change. Other Google overrides retain the existing passthrough. Leave, DOAD and QR&O research uses native Workers AI `@cf/deepseek-ai/deepseek-v4.1-flash-1017`. All routes go through the existing `caf-gpt` AI Gateway via the `AI` binding. Gemini calls carry no provider key, so AI Gateway bills them to the account's Unified Billing credits. All agents request high reasoning effort. No Cloudflare REST API token is required. OpenAI Responses routing remains available for explicit OpenAI model overrides.

GLM-5.3 and DeepSeek V4.1 Flash require a Workers Paid plan or prepaid AI Gateway credits. Account eligibility and the billing path must be confirmed before production use; local tests do not make paid inference calls. Cloudflare supports `low`, `high`, and `max` for GLM-5.3, where the compatibility alias `medium` maps to `max`, not a separate medium setting. DeepSeek V4.1 Flash also accepts `none`, and maps `medium` to `high`.

Workers Logs and Traces are enabled via `observability` in `wrangler.jsonc` (takes effect on the next deploy).

### 3. Deploy

```bash
npm run deploy
```

### 4. Configure Cloudflare Email Routing

1. In Cloudflare Email Routing, route `agent@caf-gpt.com` and `pacenote@caf-gpt.com` to this Worker.
2. Ensure the Worker has the Email event handler enabled (already exported in `src/index.ts`).
3. Enable Email Sending for `caf-gpt.com`; the committed `EMAIL` binding allows only `agent@caf-gpt.com` and `pacenote@caf-gpt.com` as sender addresses and intentionally has no destination restriction.

[For generating/synchronizing types based on your Worker configuration run](https://developers.cloudflare.com/workers/wrangler/commands/#types):

```txt
npm run cf-typegen
```

Commit `worker-configuration.d.ts` to git so editor tooling and CI use the same bindings. In CI, use:

```txt
npm run types:check
```

## Development Setup

### Enable Pre-commit Hook

```bash
git config core.hooksPath .githooks
```

This enables a pre-commit hook that blocks commits if linting fails.

### Linting & Formatting

```bash
npm run lint        # Check for issues
npm run lint:fix    # Auto-fix issues
npm run format      # Format all files
```
