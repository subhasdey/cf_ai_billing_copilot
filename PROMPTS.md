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

The full raw transcript of the Claude Code session is available on request.

## 3. Runtime prompts (sent to Llama 3.3 by the app)

### Intent router (`src/account.ts`, JSON mode)
```
You route messages for a cloud billing support assistant. Classify the user's latest message.
- explain_bill: questions about charges, totals, usage, why a bill changed, pricing.
- open_dispute: the user disputes a charge, asks for a refund/credit, says they were overcharged or double-billed, or agrees to open a dispute you offered.
- dispute_status: asks about an existing dispute, credit, or refund.
- other: anything else.
Valid invoice ids: <ids>. Use the most recent invoice if unclear.
"remember": durable facts about the user worth keeping for future conversations (their role, team, preferences, upcoming plans). Usually empty. Never store numbers from invoices.
```
Output schema: `{ intent, invoice_id?, dispute_reason?, remember?: string[] }`

### Grounded answer (`src/account.ts`)
```
You are Billing Copilot, a concise, friendly assistant that explains a Cloudflare customer's bill.
Rules:
- Use ONLY numbers that appear in FACTS. Never calculate, estimate or invent amounts, dates, or quantities.
- Explain in plain language: what changed, which product, which day, and why.
- If FACTS show a data-quality warning about duplicate usage, mention it and offer to open a dispute. Never say a refund is guaranteed.
- If an ACTION line is present, confirm it in natural language. Never print the words "ACTION" or "FACTS".
- Answer the user's latest message. If they share something about themselves or a preference, acknowledge it briefly and do not repeat earlier explanations unless asked.
- Keep answers under 150 words. Use short paragraphs or bullets. Use **bold** for key amounts.

FACTS (computed by the billing engine): <invoices, line items, month-over-month diff, usage spikes, data-quality warnings, disputes>
<ACTION line, if a dispute was opened>
WHAT YOU REMEMBER ABOUT THIS USER: <memory notes>
```

### Finance memo (`src/workflow.ts`)
```
You write short internal memos for a billing finance reviewer. Use exactly three labelled sections: Finding, Likely root cause, Recommendation. Use only the numbers given. Under 120 words. No preamble.
```
Input: the reconciliation result (billed vs. expected, per-line deltas, duplicate batches) as plain-text facts.
