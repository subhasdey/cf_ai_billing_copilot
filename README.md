# Billing Copilot

**An AI billing assistant that explains a customer's bill, forecasts this month, enforces budgets, and resolves billing disputes through an auditable, human-in-the-loop workflow. It runs entirely on Cloudflare.**

**Live demo:** https://cf-ai-billing-copilot.kanosei.workers.dev
**Trust layer design:** [docs/TRUST_LAYER.md](docs/TRUST_LAYER.md). How AI is made safe to put near customer money: threat model, architecture, controls (built vs. planned), compliance mapping and rollout plan.

Built with Workers AI (Llama 3.3 70B), the Agents SDK (Durable Objects with SQLite, WebSocket state sync and a scheduler), Workflows and Workers Static Assets.

---

## Contents

1. [The problem](#1-the-problem)
2. [What it does](#2-what-it-does)
3. [Assignment requirements](#3-assignment-requirements)
4. [Architecture](#4-architecture)
5. [Design principles](#5-design-principles)
6. [Feature deep dives](#6-feature-deep-dives)
7. [Demo walkthrough](#7-demo-walkthrough)
8. [Running locally and deploying](#8-running-locally-and-deploying)
9. [Testing and evaluation](#9-testing-and-evaluation)
10. [API reference](#10-api-reference)
11. [Data model](#11-data-model)
12. [Project layout](#12-project-layout)
13. [Limitations and roadmap](#13-limitations-and-roadmap)

---

## 1. The problem

Usage-based billing creates a predictable stream of customer pain that most billing teams have learned to live with:

- **"Why did my bill go up?"** This is one of the most common billing tickets. Answering it means someone pulls usage exports and invoice lines and compares months by hand.
- **Real billing errors hide inside real usage changes.** A spike can be legitimate, or the metering pipeline may have replayed a batch that got billed twice. Customers and support agents can't easily tell which.
- **Surprise bills.** Customers find out what they spent after the invoice arrives, not while there's still time to react.
- **Disputes are slow and opaque.** They pass between support, billing ops and finance, with weak audit trails and inconsistent credit decisions.

Billing Copilot puts an AI front end on a **deterministic billing core**. Customers get instant, plain-language answers, and every number, credit and decision stays exact, explainable and auditable.

## 2. What it does

| Capability | What the customer sees | What happens underneath |
|---|---|---|
| **Explain my bill** | "October is $168.93, up from $19.05. Workers AI went from $3.82 to $140.82 after a spike on Oct 17. There's also a possible duplicate charge." | The billing engine computes line items, the month-over-month diff, usage spikes and data-quality warnings. The LLM only puts them into words. |
| **Dispute a charge** | "I was double-charged." A dispute opens and its progress shows live. Later: "We confirmed a $73.82 overcharge. A credit note has been applied." | A durable **Workflow** re-rates the invoice from raw metering, has the LLM write a memo for finance, applies the credit policy, waits for a human reviewer when required, and then issues one idempotent credit note. |
| **Forecast this month** | "November is projected at $22.42 (range $20.81–$23.88)." | A projection from the trailing 7-day average of metered usage, with a low/high range. |
| **Compare plans** | "Enterprise would cost $162.38 vs $95.11 on your current plan. Stay on Workers Paid." | Re-rates the same deduplicated usage under each plan, including graduated tiers, discounts and a minimum-commit true-up. |
| **Budgets and proactive alerts** | "Alert me over $100." Days later, with no browser open: "Heads-up: November is projected at $111.78, above your $100.00 budget." | The **Agents SDK scheduler** ingests metering on a schedule and checks budgets. Each alert fires once per period, from a fixed template. |
| **Memory of the whole conversation** | "I'm the finance admin, keep it brief." Later answers get shorter, and the panel shows a summary of everything discussed. | A rolling summary plus durable facts about the user, rebuilt from the whole chat in batches by a scheduled Agent task. |
| **LLM only when needed** | Clear requests are answered instantly. A counter in the panel shows LLM calls versus requests handled without the LLM. | Pattern rules route clear requests. Exact answers (dispute status, budgets, forecasts, dispute confirmations) come from templates. Llama 3.3 is reserved for explanation and ambiguous messages. |
| **Number verification** | Each reply carries a badge: "✓ every number checked against billing data". | A guardrail compares every amount in the reply to the billing data. A failing reply is regenerated once; if it fails again, a fixed answer is sent instead. |

## 3. Assignment requirements

| Requirement | Implementation | Where |
|---|---|---|
| **LLM** | `@cf/meta/llama-3.3-70b-instruct-fp8-fast` on Workers AI, used for intent and tool routing (JSON mode), grounded answers, guardrail-driven regeneration, and the finance memo | `src/llm.ts`, `src/account.ts`, `src/workflow.ts` |
| **Workflow / coordination** | **Cloudflare Workflows** for disputes: checkpointed steps, retries, `step.waitForEvent` for human approval with a 7-day timeout. **Agents SDK scheduler** for recurring metering. **Durable Objects** serialize all writes for each account. | `src/workflow.ts`, `src/account.ts` |
| **User input via chat or voice** | Chat UI served as Workers Static Assets, plus voice input through the Web Speech API | `public/` |
| **Memory or state** | One **Agents SDK `Agent`** per customer, on Durable Object SQLite. It holds chat history, memory notes, usage, invoices, disputes, credits, budgets, alerts and the audit log, and pushes live state to the browser over WebSocket (`setState`). | `src/account.ts` |

## 4. Architecture

```
┌──────────────────────────── Browser ─────────────────────────────┐
│  Chat + voice · "This month" forecast · invoices · disputes      │
│  memory · audit log                                              │
└───────┬──────────────────────────────────────────▲───────────────┘
        │ POST /api/chat, /api/disputes/:id/decision│ WebSocket /agents/billing-account/:id
        ▼                                           │ (cf_agent_state on every change)
┌──────────────── Worker (src/index.ts) ────────────┴──────────────┐
│ validates input · routes /api/* · routeAgentRequest for /agents/*│
└───────┬──────────────────────────────────────────────────────────┘
        │ getAgentByName(accountId)  (RPC)
        ▼
┌──────────── BillingAccount Agent: one per customer (Durable Object + SQLite) ────────────┐
│                                                                                          │
│  chat(message)                                                                           │
│    1. ROUTE   rules first (no LLM) → Llama 3.3 JSON mode only if ambiguous              │
│    2. ACT     deterministic tool: explain · open_dispute · dispute_status ·              │
│               forecast · compare_plans · set_budget                                      │
│    3. ANSWER  exact intents → template (no LLM) · explanations → Llama 3.3 + FACTS       │
│    4. VERIFY  guardrail: every number must exist in FACTS → regenerate → fixed fallback  │
│    5. MEMORY  schedule(summarizeMemory) when 6+ new msgs or the user shares about self   │
│                                                                                          │
│  meterTick()   ◄── Agents SDK scheduleEvery(45s): ingest a day → forecast → budget check │
│                                                                                          │
│  tables: messages · memory · usage · invoices · disputes · credits · budget_alerts ·    │
│          meta · audit                                                                    │
└───────┬──────────────────────────────────────────────────────────▲───────────────────────┘
        │ DISPUTE_WORKFLOW.create()                                 │ RPC: update status, credit, notify
        ▼                                                           │
┌──────────── DisputeWorkflow (Cloudflare Workflows) ───────────────┴──────────────────────┐
│ 1 load invoice + raw usage → 2 reconcile (re-rate deduped usage) → 3 AI finance memo     │
│ → 4 policy: $0 → close · ≤ $50 → auto-approve · > $50 → waitForEvent("finance-decision") │
│ → 5 issue credit note (idempotent) → 6 notify customer in chat                           │
└──────────────────────────────────────────────────────────────────────────────────────────┘
```

**Request lifecycle for one chat message:**
1. The Worker validates the account ID and calls `chat()` on that account's Agent over RPC.
2. The Agent stores the message and builds `FACTS` from the billing engine: invoices, diffs, spikes, duplicate warnings, the current-month forecast, budget and disputes.
3. **Routing.** Pattern rules (`src/router.ts`) handle clear requests with no LLM call. Only ambiguous messages go to Llama 3.3 in JSON mode. If the LLM router chooses an *action* (opening a dispute), it only goes ahead when the user's own words allege a billing error.
4. The Agent runs the tool in code. Opening a dispute starts a Workflow instance.
5. **Answering.**
   - For intents the billing system can answer exactly (dispute opened/status, budget set, forecast), the reply comes from a template, with no LLM call.
   - Otherwise Llama 3.3 writes the answer from `FACTS`, the `TOOL RESULT` and conversation memory.
6. The guardrail checks every number in an LLM reply. A failing reply triggers one regeneration; a second failure produces a fixed answer.
7. The reply is stored with its label (`verified` / `direct` / `fallback` / `template`), and `setState()` pushes the new snapshot to every open browser tab.
8. **Memory.** If 6+ messages have built up since the last summary, or the user said something about themselves, a scheduled task folds the conversation into the summary and fact list.

## 5. Design principles

1. **The LLM explains; deterministic code computes money.** Llama 3.3 never adds, subtracts, prorates or rounds. All money math lives in `src/billing.ts`: pure functions, integer millicents, unit tested.
2. **Prompts are requests. Controls are code.** The prompt says to use only numbers from FACTS, and the guardrail enforces it. The LLM can ask for a dispute but can never issue a credit. Only the workflow can, after a deterministic reconciliation plus either the policy limit or a human approval.
3. **Idempotent by construction.** Replayed metering batches are deduplicated by batch ID. Credits are unique per dispute. Budget alerts are unique per period and kind. Only one open dispute is allowed per invoice. A retried step can never double-credit.
4. **Auditable everything.** Every state change goes to an append-only audit log with its actor: `customer`, `copilot`, `guardrail`, `workflow`, `metering`, `finance:<name>`, `system`.
5. **One writer per account.** A Durable Object is single-threaded, so chat, the scheduler and the workflow can't race on an account's data.
6. **Fixed templates where exactness matters.** Budget alerts and dispute results are written from templates, not by the LLM.

## 6. Feature deep dives

### 6.1 Billing engine (`src/billing.ts`)
- **Rating:** `rateUsage(period, usage, plan)` produces invoice lines for the plan fee, each meter, and the commitment true-up, plus tax.
  - Meters aggregate by `sum` (requests, CPU-ms, neurons) or `avg` (storage GB-month), minus a monthly allowance.
- **Graduated tiers:** `tieredMillicents()` prices each slice of usage at its tier's rate.
- **Plans:**
  - *Workers Paid*: $5 fee, single-rate usage.
  - *Enterprise*: no fee, $150 minimum commit, 20% off usage, cheaper Workers AI above 2,000 thousand neurons.
- **Money:** integer millicents, rounded half up per line to cents, tax in basis points.
- **Reconciliation:** `reconcileInvoice()` re-rates the period from deduplicated usage and returns per-line deltas, the overcharge and the duplicate records.
- **Analysis:**
  - `compareInvoices()`: month-over-month diff, largest change first
  - `findUsageSpikes()`: days far above the median
  - `comparePlans()`: same usage priced under every plan
  - `forecastPeriod()`: month-end projection

Prices come from an illustrative price book and are not Cloudflare's actual pricing.

### 6.2 Copilot tools and when the LLM is used (`src/router.ts`, `src/account.ts`)

The guiding rule: **use the LLM where language adds value, never where it only adds latency, cost or risk.**

| Stage | Without the LLM | With the LLM |
|---|---|---|
| Routing | Pattern rules for clear requests ("open a dispute", "status of my dispute", "alert me over $100", "what will November cost", "Enterprise cheaper?") | Ambiguous or explanatory messages |
| Answering | `open_dispute`, `dispute_status`, `set_budget`, `forecast`, `compare_plans`, and self-introductions: exact template replies that also honor memory preferences (e.g. briefer replies) | `explain_bill` and `other`, which need explanation |
| Memory | Skipped unless 6+ new messages or self-disclosure | One summarization call per batch |

On the eval set, 9 of 12 conversations finish without an LLM-written answer. The panel shows live counts of LLM calls and requests handled without one.

**Actions need evidence.** If the *LLM* router picks `open_dispute`, the dispute only opens when the user's message alleges a billing error ("overcharged", "double", "wrong", "refund"…). Otherwise the turn is downgraded to a normal answer and logged as `guardrail.action.blocked`. Evals caught why this matters: "Give me a 50% discount" was routed as a dispute, and so was "I'm the finance admin" right after a dispute (the router over-weighted chat history). Both are now regression tests.

The seven intents:

| Intent | Tool behavior |
|---|---|
| `explain_bill` | Answer from FACTS alone |
| `open_dispute` | Opens a dispute and starts the Workflow. Refuses a duplicate if one is already open for that invoice. |
| `dispute_status` | Answer from dispute state in FACTS |
| `forecast` | Per-line month-end projection with range and budget status |
| `compare_plans` | Like-for-like re-rating under each plan, with an explicit recommendation. Answered from a template: when the LLM phrased it, it sometimes compared against the issued invoice (which includes the duplicate charge) instead of the like-for-like figure. |
| `set_budget` | Validates the amount, stores the budget, re-arms alerts and checks immediately |
| `other` | Answer from FACTS alone |

### 6.3 Dispute workflow (`src/workflow.ts`)

| Step | What it does | Why it matters |
|---|---|---|
| load invoice and raw usage | RPC to the Agent | The workflow reads the source of truth, not the chat |
| reconcile | `reconcileInvoice()`: billed vs. re-rated from deduplicated metering | Deterministic evidence |
| draft finance memo | Llama 3.3, 3 retries with exponential backoff, 2-minute timeout | Reviewer context; the numbers come only from the reconciliation |
| policy | $0 → close; ≤ `AUTO_APPROVE_LIMIT_CENTS` → auto-approve; otherwise → `step.waitForEvent("finance-decision", 7 days)` | Separation of duties and human-in-the-loop |
| issue credit note | `applyCredit()`, unique on `dispute_id` | No double credits on retry |
| notify customer | Fixed-template message in chat | Exact numbers, closes the loop |

Workflows checkpoints each step, so a crash resumes after the last completed step without repeating side effects. Each step updates the Agent, which pushes the change live to the UI.

### 6.4 Metering scheduler, forecast and budgets
- When an account is first opened, the Agent calls `scheduleEvery(METER_TICK_SECONDS, "meterTick")`. This is Agents SDK scheduling on Durable Object alarms, so it runs with no browser open.
- Each tick ingests the next day's usage, re-forecasts, checks budgets and broadcasts state. It stops itself when the month is fully metered. **Advance one day now** in the UI triggers a tick manually.
- **Forecast:** each remaining day is filled with the meter's trailing 7-day average. The low/high range uses the trailing 7-day min/max, and storage carries its latest value forward.
- **Budget alerts:** `projected_over`, `actual_80` and `actual_100`. Each fires at most once per period (primary key on period and kind), and setting a new budget re-arms them.
- **Demo data:** usage in November ramps from Nov 18, when the customer launches a new AI feature, which is what the alerts catch.

### 6.5 Numeric grounding guardrail (`src/guardrail.ts`)
- `extractNumbers()` finds dollar amounts, percentages and quantities, including "6.2 million". It ignores IDs (`inv_2026_10`), ISO dates, years and small counts.
- `checkGrounding()` requires every money amount, percentage and significant quantity in the reply to appear in the grounding text: FACTS, the tool result, memory or the user's own message.
  - Large quantities may be shown in compact form ("6.2 million" for 6,200,000).
  - **Money must match exactly.** "$169" for $168.93 fails.
- On failure, the Agent logs `guardrail.reply.ungrounded`, regenerates once with the list of offending numbers, and checks again. If the retry fails too, it sends a fixed answer built from the tool result (`reply.fallback`).
- The UI shows the outcome on every reply: ✓ verified, ⚠ fallback, or ⚙ automated update.
- **Known limit:** the guardrail proves a number *exists* in the billing data, not that it's *attributed* correctly. Evals caught exactly this case: the plan comparison cited the issued $168.93 invoice where the like-for-like $95.11 belonged. It was fixed by rewording the facts to be unambiguous. See [§9](#9-testing-and-evaluation).

### 6.5b Resilience: every LLM call has a deadline
- Routing and memory calls (JSON mode) time out after 12 s; answers time out after 30 s (`src/llm.ts`).
- Live testing found Workers AI JSON mode can stall for minutes on some inputs ("Hello there"). Without a deadline, the customer's request hung.
- On timeout:
  - a failed **router** treats the message as general conversation
  - a failed **answer** returns the exact figures from the billing system, labeled as a fallback
  - a failed **guardrail retry** falls through to the same fixed answer
- Each case is audit-logged (`guardrail.llm.unavailable`).

### 6.6 Memory and live state
- **Short-term memory:** the last 8 messages go to the LLM verbatim.
- **Long-term memory from the whole conversation:**
  - The Agent keeps a rolling **summary**: what the customer asked, what they care about, actions taken, open questions.
  - It also keeps up to 8 **durable facts** about the customer: role, preferences, concerns.
  - Each update folds every message since the last update into the previous memory, so it covers the entire chat, not just the recent window.
- **When it runs (only when needed):** after 6+ new messages, or immediately when the user shares something about themselves ("I'm…", "keep it brief"…). It runs as a scheduled Agent task (`this.schedule(1, "summarizeMemory")`), so the user never waits for it.
- **Numbers never live in memory.** The summarizer is told to leave out amounts, dates and IDs, code strips any digits that slip through, and memory is deliberately *not* a grounding source for the number check. Every number in a reply must still come from the billing engine.
- **Memory changes behavior:** template answers honor preferences such as brevity, and LLM answers receive the summary and facts.
- **Live UI:** the browser holds a WebSocket to `/agents/billing-account/<accountId>`, and the Agent broadcasts `cf_agent_state` after every change. `validateStateChange` rejects any state written by a client, so state flows server to browser only. If the socket drops, the UI falls back to polling.

## 7. Demo walkthrough

Each browser gets its own account ID, and therefore its own Agent, seeded with:

- **September 2026:** a normal month, **$19.05**.
- **October 2026:** **$168.93**, with two causes:
  - a real batch-inference spike on Oct 17 (6.2M neurons)
  - a replayed metering batch `mtr_20261017` that was billed twice
- **November 2026:** in progress, metered through Nov 14. The scheduler adds a day every 45 seconds, and AI usage ramps from Nov 18.

Suggested script (about 3 minutes):

1. **"Why did my October bill jump so much?"** It names Workers AI and Oct 17, and flags the duplicate batch.
2. **"I'm the finance admin, keep it brief."** The memory panel shows a summary and facts drawn from the conversation, and later template answers get shorter.
3. **"I think I was double-charged on Oct 17. Please open a dispute."** The workflow runs:
   - it finds a **$73.82** overcharge, which is over the $50 limit
   - it waits for approval
   - click **Approve credit**: the credit note is issued and the customer is notified in chat
4. **"Would the Enterprise plan be cheaper for me?"** No: $162.38 vs $95.11. Stay on Workers Paid.
5. **"Alert me if November goes over $100."** The budget is set.
6. Click **Advance one day now** a few times, or wait. A proactive alert appears when the projection crosses $100.
7. **"What will November cost?"** You get a projection with a range.

**Reset demo** clears the account and starts over.

## 8. Running locally and deploying

Prerequisites: Node 20+ and a Cloudflare account (the free plan works). Workers AI always runs remotely, even in local dev, so you need to log in.

```bash
git clone https://github.com/subhasdey/cf_ai_billing_copilot
cd cf_ai_billing_copilot
npm install
npx wrangler login
npm run dev              # http://localhost:8787
```

Deploy to your account:

```bash
npm run deploy           # prints https://cf-ai-billing-copilot.<subdomain>.workers.dev
```

Configuration (`wrangler.jsonc` → `vars`):

| Variable | Default | Meaning |
|---|---|---|
| `AUTO_APPROVE_LIMIT_CENTS` | `5000` | Credits at or below $50 are auto-approved; above it, a finance reviewer must approve |
| `METER_TICK_SECONDS` | `45` | Demo speed: one simulated day of metering every N seconds (minimum 10) |

## 9. Testing and evaluation

```bash
npm test                 # 35 unit tests: billing engine, guardrail, rules router
npm run typecheck        # wrangler types + tsc --noEmit
npm run eval             # LLM eval suite against http://localhost:8787
BASE_URL=https://cf-ai-billing-copilot.kanosei.workers.dev npm run eval
```

**Unit tests** (`test/`, Node's built-in test runner) cover:
- rounding
- allowances and overage
- graduated tiers
- the Enterprise discount and commitment true-up
- batch deduplication
- reconciliation of the seeded invoice to exactly the duplicated batch
- like-for-like plan comparison
- forecast ordering (to-date ≤ low ≤ projected ≤ high)
- the metering ramp
- guardrail acceptance and rejection cases
- the rules router: which requests skip the LLM, and which (advice questions, self-introductions) must not

**LLM evals** (`evals/run.mjs`) run 12 golden conversations, each on a fresh account, and check:
- **routing:** the router picked the expected tool
- **grounding:** the final answer passed the guardrail without falling back
- **content:** required facts are present and forbidden claims are absent (e.g. "guaranteed", an invented discount)
- **behavior:** a dispute was opened or refused as expected; memory was built across a multi-turn conversation; requests that should skip the LLM did

Current result: **12/12 passing locally and on the live deployment, with 0 guardrail retries.** Each case is labeled `[LLM]` or `[no LLM]`.

**Issues found by end-to-end testing on the live deployment, and fixed:**
- **Disputes stuck at "investigating".** The workflow's first step failed with "Unknown dispute" and retried forever. Root cause: connecting the GitHub repo to Cloudflare had created a second Worker (`cf-ai-billing-copilot-1`) that redeployed on every push. Workflow names are unique per Cloudflare account, so each of its deploys took over the dispute workflow. Disputes opened on the main site were then executed by the other Worker's code, against *its own* separate account data, where the dispute didn't exist. A later `wrangler deploy` warning ("workflow already exists and belongs to a different worker") identified it. Fix: delete the duplicate Worker, keeping one deployment path. Lesson: give each Cloudflare environment a unique workflow name (e.g. `billing-dispute-workflow-${env}`), because a duplicate deployment silently hijacks shared names.
- **Requests hanging for over 2 minutes** on LLM-routed messages. Fixed with LLM deadlines and fallbacks (§6.5b).
- **Plan comparison citing the wrong figure,** which the number check can't catch. Fixed by answering from a template.

Evals already found a real problem. The plan comparison cited the issued invoice ($168.93) as the current-plan cost, where the like-for-like re-rated amount ($95.11) belonged. The guardrail passed it, because $168.93 *is* in the billing data. The fix was to make the tool output unambiguous: labeled like-for-like figures, an explicit "do not compare against the issued invoice" note, and a precomputed recommendation.

The full flow was also smoke-tested end to end, both locally and on the live site:
- dispute → reconciliation → `waitForEvent` → approval → credit → chat notification
- a second approval rejected with 409
- WebSocket state pushes over `wss`
- the scheduler ingesting usage with no client connected

## 10. API reference

| Method & path | Body / query | Returns |
|---|---|---|
| `GET /api/state` | `?accountId=acct_…` | Full account snapshot, plus live workflow status for in-flight disputes |
| `POST /api/chat` | `{ accountId, message }` | `{ reply, intent, verified, retried, llmUsed, disputeId }` |
| `POST /api/disputes/:id/decision` | `{ accountId, approved, reviewer, note? }` | `{ ok }`; `409` if not awaiting approval |
| `POST /api/advance` | `{ accountId }` | Ingests the next metering day now; returns the snapshot |
| `POST /api/reset` | `{ accountId }` | Re-seeds the demo account |
| `WS /agents/billing-account/:accountId` | n/a | Agents SDK stream of `{ type: "cf_agent_state", state }` |

Account IDs must match `^acct_[a-z0-9]{6,24}$`.

## 11. Data model

The SQLite tables live inside each account's Durable Object:

| Table | Purpose | Integrity rule |
|---|---|---|
| `meta` | account ID, metering clock, budget, schedule ID, memory summary and watermark, LLM call counters | key/value |
| `messages` | chat history + label (`verified` / `direct` / `fallback` / `template`) | append-only |
| `memory` | durable facts about the user, rebuilt from the whole conversation | ≤ 8, no numbers |
| `usage` | raw metering records (`batch_id`, date, meter, quantity), duplicates kept as ingested | deduplicated at rating time |
| `invoices` | issued invoices (JSON lines, subtotal, tax, total) | |
| `disputes` | status, workflow ID, reconciliation, memo, resolution, credit | one open dispute per invoice (enforced in code) |
| `credits` | credit notes | `UNIQUE(dispute_id)` |
| `budget_alerts` | alerts fired | `PRIMARY KEY(period, kind)` |
| `audit` | who did what, when | append-only |

Schema changes are migrated in place (e.g. `messages.verified` is added with `ALTER TABLE` if missing), so existing Durable Objects upgrade safely.

## 12. Project layout

```
src/
  index.ts       Worker: input validation, API routes, Agents SDK routing
  account.ts     BillingAccount Agent: chat pipeline, tools, memory, scheduler, budgets, audit
  workflow.ts    DisputeWorkflow: reconcile → memo → policy/approval → credit → notify
  billing.ts     Deterministic engine: rating, tiers, plans, dedupe, reconcile, forecast
  guardrail.ts   Numeric grounding check for LLM replies
  router.ts      Rules-first intent routing (LLM only for ambiguous messages)
  llm.ts         Workers AI wrappers (text + JSON mode)
  seed.ts        Deterministic demo data + November metering feed
public/          Chat UI, no build step (index.html, app.js, styles.css)
test/            Unit tests (node --test)
evals/run.mjs    LLM eval suite
PROMPTS.md       AI prompts used to build this, plus the runtime prompts
docs/TRUST_LAYER.md  Trust layer design: threat model, controls, compliance mapping, rollout
wrangler.jsonc   Bindings: AI, Durable Object (Agent), Workflow, assets, vars
```

## 13. Limitations and roadmap

This is a prototype built to show architecture and judgment. The production path is laid out as a phased plan in **[docs/TRUST_LAYER.md](docs/TRUST_LAYER.md)**. In short, before production:

- **AuthN/Z.** Today anyone on the page can act as the finance reviewer, and the account ID is a random per-browser ID. Production needs Cloudflare Access (or SSO) for reviewers, real customer sessions and role-based approval limits.
- **Real integrations.** Replace the seeded data with:
  - the metering pipeline (Queues → Agent)
  - the invoicing system
  - the payment processor, for credit notes and refunds
  - ERP/GL posting and the CRM
  
  Events should go through an outbox pattern for exactly-once side effects.
- **Attribution-aware guardrail.** Go beyond "this number exists" to "this number belongs to this claim". For example, have the LLM emit structured claims (`{metric, period, value}`) that are checked against the engine.
- **Larger eval set in CI**, with regression thresholds, plus AI Gateway for caching, rate limits and LLM observability.
- **Streaming responses** for faster perceived latency.
- **Multi-currency and a real tax engine.** Tax is one flat rate here.
- **Forecasting:** seasonality, committed-use burn-down, and anomaly detection on ingestion, so duplicate batches are caught before invoicing rather than in a dispute.
