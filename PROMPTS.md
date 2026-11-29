# Prompts

I built this with AI-assisted coding, using **Claude Code** (Anthropic, model Claude Opus 5.5) as a pair programmer. This file has:

1. the prompts I gave the coding assistant, in order
2. how the work went (what the AI did and what I decided)
3. the runtime prompts the app sends to Llama 3.3

## 1. Development prompts (Claude Code session)

**Prompt 1**
> I am applying for Cloudflare Sr Director [Engineering, Billing Platform], they are asking me to build a solution using their tool:
>
> *[pasted the full job description, plus the assignment text:]*
> "We plan to fast track candidates who complete an assignment to build a type of AI-powered application on Cloudflare. An AI-powered application should include the following components: LLM (recommend using Llama 3.3 on Workers AI), or an external LLM of your choice; Workflow / coordination (recommend using Workflows, Workers or Durable Objects); User input via chat or voice (recommend using Pages or Realtime); Memory or state. Note: AI-assisted coding is encouraged, but you have to submit prompt history."

**Prompt 2** (mid-build)
> push the code https://github.com/subhasdey/cloudflareprototype

**Prompt 3** (mid-build)
> they are asking me [assignment text again] and do https://agents.cloudflare.com/

## 2. How the build went

- **Picking the problem.** From the job description, the assistant suggested building something in the role's own domain, billing explainability and dispute resolution, rather than a generic chatbot. The posting stresses correctness, auditability, reconciliation, "billing explainability" and spotting "normalized" problems. "Why did my bill go up?" is exactly that kind of normalized problem.
- **Key design decision.** *The LLM explains; deterministic code computes money.* The billing engine (`src/billing.ts`) was written first, as pure functions with unit tests. The LLM only gets precomputed `FACTS`.
- **Seeded failure mode.** A replayed metering batch billed twice is a realistic idempotency bug. It makes the demo show both a legitimate cost spike and a real billing error that the workflow catches.
- **Prompt 3 → Agents SDK.** After I pointed to agents.cloudflare.com, the per-account Durable Object was refactored to extend the Agents SDK `Agent` class (`agents@0.33.0`). It now uses `getAgentByName`/`routeAgentRequest` and syncs live state to the browser over WebSocket (`setState`), which replaced polling.
- **Verification.** The assistant ran the unit tests (7 passing) and `tsc`. It then smoke-tested the whole flow locally with a mock LLM behind a service binding: chat, dispute creation, duplicate-dispute guard, reconciliation ($73.82 overcharge), `waitForEvent` pause, finance approval, credit issuance, double-approval rejection (409) and WebSocket state pushes. That testing found a bug, where a duplicate memory note was audit-logged twice, and it was fixed.

**Prompt 4**
> go ahead *(log in to Cloudflare, test with the real model, deploy)*

After that, the assistant tested against the live Llama 3.3 and found two prompt issues: it echoed the literal word "ACTION TAKEN", and it ignored a user's self-introduction and repeated the bill. The answer prompt was tightened for both. The app was then deployed and checked end to end on workers.dev, including the WebSocket over `wss`.

**Prompt 5**
> yes *(asked the assistant to walk through the demo's suggested questions against the live site)*

**Prompt 6**
> can you see how to do this *[pasted the assignment requirements again]*

The assistant mapped each requirement to the implementation.

**Prompt 7**
> how do you rate ?

The assistant gave a candid assessment, about 8/10. Weaknesses: thin prompt history, no auth, seeded data, non-streaming replies, and the prompt-only control on numbers.

**Prompt 8**
> Can you increase the complexity ?

The assistant chose depth that fits a billing platform, not feature count:
- **Numeric grounding guardrail** (`src/guardrail.ts`): turns "use only numbers from FACTS" from a prompt request into an enforced control, with regenerate-then-fixed-fallback and audit logging.
- **Copilot tools**: forecast, plan comparison (what-if) and budgets, all computed by the engine.
- **Pricing complexity**: an Enterprise plan with graduated tiers, a usage discount and a minimum-commit true-up.
- **Agents SDK scheduler**: recurring metering ingestion, plus proactive budget alerts that are idempotent per period.
- **LLM eval suite** (`evals/run.mjs`): 10 golden conversations checking routing, grounding and content.

Evals and manual review caught an attribution error. The plan comparison cited the issued $168.93 invoice instead of the like-for-like $95.11, and it passed the guardrail because the number does exist in FACTS. The tool output was reworded to be unambiguous, and the limitation is documented in the README.

**Prompt 9** (mid-build)
> can you also add read.me with details

The README was rewritten as full documentation: problem, capabilities, architecture and request lifecycle, design principles, feature deep dives, demo script, testing and evals, API reference, data model and roadmap.

**Prompt 10**
> how do you rate now

**Prompt 11**
> how do i improve *[pasted the assistant's list of remaining weaknesses]*

The assistant took headless-Chrome screenshots of the live UI, which it had previously only tested through the API. They showed two bugs, both fixed: the metering status read "paused" on first load (state was pushed before the scheduler started), and the finance memo rendered raw markdown. A third apparent bug, mobile overflow, turned out to be a screenshot artifact: headless Chrome on Mac has a 500px minimum viewport, which the assistant measured to confirm.

**Prompt 12** (mid-task)
> can you change memory from all discussion in chat and use LLM only when needed

- **Memory** now comes from the whole conversation: a rolling summary plus durable facts, refreshed by a scheduled Agent task only when needed (6+ new messages, or the user shares something about themselves). Numbers are kept out of memory.
- **The LLM is used only when needed:** rules-first routing (`src/router.ts`, unit tested), template answers for intents the billing system can answer exactly, and Llama 3.3 reserved for explanation and ambiguous messages. On the eval set, 6 of 12 conversations finish without an LLM-written answer.
- **Evals caught a new risk this created.** With template answers, a router mistake takes a real action. "Give me a 50% discount" was routed as a dispute and opened one, and "I'm the finance admin" was routed as a dispute right after one. Fix: LLM-routed disputes now require the user's own words to allege a billing error (blocked cases are audit-logged); the router sees less history; both cases became regression evals.

Router prompt addition:
```
- other: anything else, including small talk, the user telling you about themselves, and requests for discounts or price changes (those are not disputes).
Classify ONLY the latest message; earlier messages are context, not the request.
```

Memory summarizer prompt (`src/account.ts`, JSON mode):
```
You maintain long-term memory for a billing support assistant across the whole conversation.
Merge the PREVIOUS MEMORY with the NEW MESSAGES and return:
- summary: at most 80 words covering what the customer asked about, what they care about, actions taken (disputes, budgets) and open questions.
- facts: up to 8 short durable facts about the customer (role, team, preferences such as brevity, concerns, plans). Drop facts that are contradicted.
Never include dollar amounts, quantities, dates or ids in either field; the billing system is the source of truth for numbers.
```

**Prompts 13–15**
> share the github · can you remove claude as contributor · force commit

The `Co-Authored-By` trailers were removed from history (force-pushed); AI use remains disclosed in this file.

**Prompt 16**
> test the app now

**Prompt 17**
> check now

A full end-to-end test against the live deployment found three issues the unit tests and earlier evals had not:
- **Disputes stuck.** The workflow's first step failed with "Unknown dispute" and retried forever. Diagnosis went by ruling things out: the instance input was correct; the SDK lookup is plain `idFromName`; and newly deployed diagnostics never appeared in the error. Together these pointed to stale code. The renamed workflow worked only until the next push; the real cause was later found to be a duplicate Worker (see Prompt 19).
- **Requests hanging for minutes.** Timing each request type isolated it to LLM-routed messages: Workers AI JSON mode stalled on "Hello there". Fixed with deadlines on every LLM call and fixed-answer fallbacks.
- **Plan comparison citing the issued invoice** instead of the like-for-like figure. This regressed despite the earlier rewording, so it is now answered from a template. Self-introductions also get a fixed acknowledgment.

Result: 12/12 evals passing live, 9 of 12 without an LLM-written answer. Full dispute → approval → credit flow verified on the live site.

**Prompt 18**
> can you design a trust layer ?

The result is `docs/TRUST_LAYER.md`, a design that consolidates the existing safeguards into one explicit, reusable layer. It covers:
- trust questions for Finance, Security, Audit and the customer
- a 13-risk threat model
- a six-stage architecture
- built/partial/proposed status per control
- policy-as-data, trust receipts and a hash-chained audit
- kill switch and SLOs
- SOX/SOC 2 mapping
- a three-phase rollout with owners

**Prompt 19**
> just ensure it works and hosted in cloudflare

Redeploying from the committed code and re-running every check surfaced a deploy warning: the dispute workflow "belongs to a different worker", `cf-ai-billing-copilot-1`. That was the **real root cause** of the earlier stuck disputes, which had been wrongly blamed on a stale registration. Connecting the GitHub repo to Cloudflare created a second Worker that redeployed on every push and took over the account-wide workflow name, so disputes ran against that Worker's separate data. With my approval, the duplicate Worker was deleted, leaving one deployment path. The dispute flow and all checks were re-verified on the live site.

The full raw transcript of the Claude Code session is available on request.

## 3. Runtime prompts (sent to Llama 3.3 by the app)

### Intent router (`src/account.ts`, JSON mode)
```
You route messages for a cloud billing support assistant. Classify the user's latest message.
- explain_bill: questions about past invoices, charges, usage, why a bill changed, pricing.
- open_dispute: the user disputes a charge, asks for a refund/credit, says they were overcharged or double-billed, or agrees to open a dispute you offered.
- dispute_status: asks about an existing dispute, credit, or refund.
- forecast: asks what the current month (2026-11) will cost, month-to-date spend, or a projection.
- compare_plans: asks whether another plan (e.g. Enterprise) would be cheaper, or what-if pricing.
- set_budget: asks to set a budget, spending limit or alert. Put the amount in dollars in amount_dollars.
- other: anything else.
Valid invoice ids: <ids>. Use the most recent invoice if unclear.
```
Output schema: `{ intent, invoice_id?, dispute_reason?, amount_dollars? }`. (Memory extraction moved out of the router into the whole-conversation summarizer below.) The router only runs when the rules in `src/router.ts` don't match.

### Grounded answer (`src/account.ts`)
```
You are Billing Copilot, a concise, friendly assistant that explains a Cloudflare customer's bill.
Rules:
- Use ONLY numbers that appear in FACTS or TOOL RESULT, written exactly as they appear there. Never calculate, round, estimate or invent amounts, dates, percentages or quantities.
- Explain in plain language: what changed, which product, which day, and why.
- If FACTS show a data-quality warning about duplicate usage, mention it and offer to open a dispute. Never say a refund is guaranteed.
- If the TOOL RESULT starts with ACTION TAKEN, confirm it in natural language. Never print the words "ACTION", "FACTS" or "TOOL RESULT".
- Answer the user's latest message. If they share something about themselves or a preference, acknowledge it briefly and do not repeat earlier explanations unless asked.
- Keep answers under 150 words. Use short paragraphs or bullets. Use **bold** for key amounts.

FACTS (computed by the billing engine): <invoices, line items, month-over-month diff, usage spikes,
  data-quality warnings, current-month to-date/projection/budget, disputes>
TOOL RESULT (<intent>): <forecast lines | like-for-like plan comparison | budget/dispute action>
WHAT YOU REMEMBER ABOUT THIS USER: <memory notes>
```

### Guardrail regeneration (`src/account.ts`, sent only when a reply fails the number check)
```
Your answer used numbers that are not in FACTS: <list>. Rewrite the answer to my previous message using only numbers copied exactly from FACTS or TOOL RESULT. Do not mention this correction.
```

### Finance memo (`src/workflow.ts`)
```
You write short internal memos for a billing finance reviewer. Use exactly three labelled sections: Finding, Likely root cause, Recommendation. Use only the numbers given. Under 120 words. No preamble.
```
Input: the reconciliation result (billed vs. expected, per-line deltas, duplicate batches) as plain-text facts.
