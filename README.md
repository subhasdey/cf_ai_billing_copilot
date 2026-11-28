# Billing Copilot: AI billing explainability and dispute resolution on Cloudflare

**Live demo:** https://cf-ai-billing-copilot.kanosei.workers.dev

A customer-facing assistant that explains a Cloudflare bill in plain language and resolves billing disputes through a durable workflow you can audit. It runs entirely on Cloudflare: Workers AI (Llama 3.3), the Agents SDK (Durable Objects), Workflows and Workers Static Assets.

> **The problem it targets.** "Why did my bill go up?" is one of the most common billing support tickets, and most teams have just learned to live with it. The usual fix is a support engineer pulling usage exports by hand, and real billing errors, like a metering batch ingested twice, get found late or never. Billing Copilot answers the question instantly from the customer's own data. When something looks wrong, it opens a dispute that re-rates the invoice from raw metering, writes a memo for finance, follows the credit policy (auto-approve small credits, require human approval for large ones) and issues one idempotent credit note.

**Design principle: the LLM explains, deterministic code computes money.** Llama 3.3 never does arithmetic on a bill. Every amount it says comes from a tested billing engine (`src/billing.ts`) that keeps money in integer millicents. The model gets those numbers as `FACTS` and is told to use no others.

## Assignment components

| Requirement | Implementation |
|---|---|
| **LLM** | `@cf/meta/llama-3.3-70b-instruct-fp8-fast` on Workers AI, used three ways: intent routing (JSON mode), grounded answers in chat, and the finance-review memo inside the workflow (`src/llm.ts`) |
| **Workflow / coordination** | `DisputeWorkflow` on Cloudflare Workflows (`src/workflow.ts`): checkpointed steps with retries, and `step.waitForEvent` for human-in-the-loop finance approval |
| **User input (chat or voice)** | Chat UI served as Workers Static Assets (`public/`), plus voice input through the browser Web Speech API |
| **Memory / state** | `BillingAccount`, an **Agents SDK `Agent`** with one instance per customer, backed by Durable Object SQLite. It stores chat history, long-term memory notes, usage, invoices, disputes, credits and an append-only audit log. It pushes live state to the browser over WebSocket with `setState()` (`src/account.ts`) |

## Architecture

```
 Browser (chat + voice, live panel)
   │  POST /api/chat                    ▲  WebSocket /agents/billing-account/:id
   ▼                                    │  (cf_agent_state pushes on every change)
 Worker (src/index.ts) ──getAgentByName──► BillingAccount Agent (Durable Object, SQLite)
                                          │  1. route intent     ── Llama 3.3 (JSON mode)
                                          │  2. act in code      ── open dispute (idempotent)
                                          │  3. answer from FACTS ── Llama 3.3
                                          │
                                          └─create()─► DisputeWorkflow (Workflows)
                                                         1. load invoice + raw usage
                                                         2. reconcile: re-rate from deduped metering
                                                         3. AI analyst memo (Llama 3.3, retries)
                                                         4. policy: ≤ $50 auto-approve
                                                                    > $50 waitForEvent("finance-decision", 7d)
                                                         5. issue credit note (idempotent on dispute id)
                                                         6. notify the customer in chat
```

### Billing-correctness details

- **Idempotent metering.** Usage records carry a `batchId`. `dedupeUsage()` drops replayed batches, which is the exact failure mode seeded into the demo.
- **Integer money.** Millicents throughout, rounded half up per line, with tax in basis points. Covered by unit tests.
- **Credits can't be issued twice.** `credits.dispute_id` is `UNIQUE`, so a retried workflow step can't double-credit.
- **No duplicate disputes.** Only one open dispute per invoice is allowed.
- **Separation of duties.** The LLM can *request* a dispute but cannot issue a credit. Only the workflow can, after a deterministic reconciliation and either the policy limit or a human approval.
- **Auditability.** Every state change goes to an append-only audit log with its actor (`customer`, `copilot`, `workflow`, `finance:<name>`, `system`), shown live in the UI.
- **Single writer per account.** Durable Objects serialize writes, so the chat and the workflow never race.

## Demo scenario (seeded for every new browser session)

- **September 2026:** a normal month, **$19.05**.
- **October 2026:** **$168.93**. There are two causes:
  1. A real spike: a batch inference job on Oct 17 used 6.2M Workers AI neurons.
  2. A billing error: the metering pipeline replayed that day's batch (`mtr_20261017`) and the legacy invoicer billed it twice.

Try these:
1. *"Why did my October bill jump so much?"* The copilot names Workers AI and Oct 17, and flags the duplicate batch.
2. *"I'm the finance admin, keep answers short."* The copilot saves this to long-term memory (see the panel).
3. *"I think I was double-charged on Oct 17. Please open a dispute."* The workflow starts. Watch each step complete live.
4. Reconciliation finds a **$73.82** overcharge (incl. tax). That is above the $50 auto-approve limit, so the workflow pauses on `waitForEvent`.
5. Click **Approve credit** (acting as the finance reviewer). The credit note is issued and the copilot tells the customer in chat.
6. *"What's the status of my dispute?"*

Use **Reset demo** to start over. Each browser gets its own account ID and therefore its own Agent instance.

## Running it

Prerequisites: Node 20+ and a Cloudflare account (the free plan works). Workers AI always runs remotely, even in local dev, so you need to log in.

```bash
git clone <this repo> && cd <repo>
npm install
npx wrangler login
npm run dev          # http://localhost:8787
```

Deploy:

```bash
npm run deploy       # prints your *.workers.dev URL
```

Other scripts:

```bash
npm test             # billing engine unit tests (node --test)
npm run typecheck    # wrangler types + tsc
```

Config: `AUTO_APPROVE_LIMIT_CENTS` in `wrangler.jsonc` (default `5000` = $50).

## Project layout

```
src/
  index.ts      Worker: API routes + Agents SDK routing
  account.ts    BillingAccount Agent: state, memory, chat orchestration, audit log
  workflow.ts   DisputeWorkflow: reconcile → memo → policy/approval → credit → notify
  billing.ts    Deterministic rating, dedupe, reconciliation, month-over-month diff
  llm.ts        Workers AI wrappers (text + JSON mode)
  seed.ts       Deterministic demo data
public/         Chat UI (no build step): live WebSocket state, voice input
test/           Unit tests for the billing engine
PROMPTS.md      AI prompts used to build this, plus the runtime prompts
```

## Known limits and next steps

This is a prototype. In production I would add:
- **AuthN/Z.** Right now the account ID is a random per-browser ID and anyone on the page can act as the finance reviewer. Production needs Cloudflare Access for reviewers and real customer sessions.
- **Real integrations.** Swap the seeded data for the metering pipeline, the invoicing system, the payment processor (credit notes / refunds) and ERP, with outbox-based events.
- **Evals for the LLM.** A golden set of billing questions, with checks that every number in a reply appears in `FACTS`. That check could also run at runtime as a guardrail.
- **Streaming responses** and Workers AI Gateway for caching, rate limits and observability.
- **Multi-currency and tax engine** integration. Tax is one flat rate here.

Prices in the demo come from an illustrative price book and are not Cloudflare's actual pricing.
