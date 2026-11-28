/**
 * BillingAccount Agent (Cloudflare Agents SDK): one instance per customer account.
 *
 * An Agent is a Durable Object with built-in WebSocket state sync. Every change
 * here is pushed to connected browsers via setState(), so the UI updates live
 * while the dispute workflow runs, with no polling.
 *
 * It owns all state for that account in its embedded SQLite database:
 * chat history, long-term memory notes, metered usage, invoices, disputes,
 * credit notes and an append-only audit log. Because a Durable Object is
 * single-threaded, every write for an account is serialized, so there are
 * no races between the chat and the dispute workflow.
 */
import { Agent, type Connection } from "agents";
import {
  compareInvoices,
  comparePlans,
  daysInPeriod,
  dedupeUsage,
  findUsageSpikes,
  forecastPeriod,
  formatCents,
  PLANS,
  PRICE_BOOK,
  rateUsage,
  type Forecast,
  type Invoice,
  type Reconciliation,
  type UsageRecord,
} from "./billing";
import { checkGrounding } from "./guardrail";
import { generateJson, generateText, type ChatMessage } from "./llm";
import { buildSeed, CURRENT_PERIOD, meteringFeed, SEEDED_THROUGH } from "./seed";

export type DisputeStatus = "investigating" | "pending_approval" | "credited" | "no_error_found" | "rejected" | "expired" | "failed";

export interface Dispute {
  id: string;
  invoiceId: string;
  reason: string;
  status: DisputeStatus;
  workflowId: string;
  reconciliation: Reconciliation | null;
  memo: string | null;
  resolution: string | null;
  creditCents: number | null;
  createdAt: string;
  updatedAt: string;
}

const TERMINAL: DisputeStatus[] = ["credited", "no_error_found", "rejected", "expired", "failed"];

const INTENTS = ["explain_bill", "open_dispute", "dispute_status", "forecast", "compare_plans", "set_budget", "other"] as const;
type Intent = (typeof INTENTS)[number];

interface RouterDecision {
  intent: Intent;
  invoice_id?: string;
  dispute_reason?: string;
  amount_dollars?: number;
  remember?: string[];
}

const ROUTER_SCHEMA = {
  type: "object",
  properties: {
    intent: { type: "string", enum: INTENTS },
    invoice_id: { type: "string" },
    dispute_reason: { type: "string" },
    amount_dollars: { type: "number" },
    remember: { type: "array", items: { type: "string" } },
  },
  required: ["intent"],
};

/** Message provenance shown in the UI: did the guardrail verify it, fall back, or is it a fixed template? */
export type Verification = "verified" | "fallback" | "template" | null;

export interface CurrentPeriodView {
  period: string;
  throughDate: string;
  daysRemaining: number;
  toDateCents: number;
  projectedCents: number;
  lowCents: number;
  highCents: number;
  budgetCents: number | null;
  meteringActive: boolean;
  alerts: { kind: string; ts: string }[];
}

const now = () => new Date().toISOString();

/** The snapshot synced to the browser. */
export interface AccountSnapshot {
  accountId: string;
  invoices: Invoice[];
  disputes: Dispute[];
  credits: Record<string, SqlStorageValue>[];
  memory: string[];
  messages: Record<string, SqlStorageValue>[];
  audit: Record<string, SqlStorageValue>[];
  autoApproveLimitCents: number;
  current: CurrentPeriodView;
}
export type AccountView = AccountSnapshot | null;

export class BillingAccount extends Agent<Env, AccountView> {
  initialState: AccountView = null;
  private db: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => this.migrate());
  }

  /** State flows server -> browser only. Clients cannot write billing state. */
  validateStateChange(_next: AccountView, source: Connection | "server") {
    if (source !== "server") throw new Error("Account state is read-only for clients");
  }

  /** On WebSocket connect, make sure the account exists and push a fresh snapshot. */
  async onConnect(_connection: Connection) {
    if (!/^acct_[a-z0-9]{6,24}$/.test(this.name)) return;
    this.publish(this.name);
    await this.ensureMetering();
  }

  /** Broadcast the latest snapshot to every connected browser. */
  private publish(accountId: string) {
    this.ensureSeeded(accountId);
    this.setState(this.snapshot());
  }

  private migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, role TEXT NOT NULL, content TEXT NOT NULL, ts TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS memory (id INTEGER PRIMARY KEY AUTOINCREMENT, note TEXT NOT NULL UNIQUE, ts TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS usage (seq INTEGER PRIMARY KEY AUTOINCREMENT, batch_id TEXT NOT NULL, date TEXT NOT NULL, meter TEXT NOT NULL, quantity REAL NOT NULL);
      CREATE TABLE IF NOT EXISTS invoices (id TEXT PRIMARY KEY, period TEXT NOT NULL, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS disputes (
        id TEXT PRIMARY KEY, invoice_id TEXT NOT NULL, reason TEXT NOT NULL, status TEXT NOT NULL,
        workflow_id TEXT NOT NULL, reconciliation TEXT, memo TEXT, resolution TEXT, credit_cents INTEGER,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS credits (
        id TEXT PRIMARY KEY, dispute_id TEXT NOT NULL UNIQUE, invoice_id TEXT NOT NULL,
        amount_cents INTEGER NOT NULL, approved_by TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, actor TEXT NOT NULL, event TEXT NOT NULL, detail TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS budget_alerts (period TEXT NOT NULL, kind TEXT NOT NULL, ts TEXT NOT NULL, PRIMARY KEY (period, kind));
    `);
    // v2: message provenance. SQLite has no ADD COLUMN IF NOT EXISTS.
    const cols = this.db.exec("PRAGMA table_info(messages)").toArray().map((c) => String(c.name));
    if (!cols.includes("verified")) this.db.exec("ALTER TABLE messages ADD COLUMN verified TEXT");
  }

  private meta(key: string): string | null {
    const row = this.db.exec("SELECT value FROM meta WHERE key = ?", key).toArray()[0];
    return row ? String(row.value) : null;
  }

  private setMeta(key: string, value: string) {
    this.db.exec("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value);
  }

  // ---------------------------------------------------------------- setup

  private ensureSeeded(accountId: string) {
    const seeded = this.db.exec("SELECT value FROM meta WHERE key = 'account_id'").toArray()[0];
    if (seeded) return;
    const { usage, invoices } = buildSeed();
    for (const u of usage) {
      this.db.exec("INSERT INTO usage (batch_id, date, meter, quantity) VALUES (?, ?, ?, ?)", u.batchId, u.date, u.meter, u.quantity);
    }
    for (const inv of invoices) this.db.exec("INSERT INTO invoices (id, period, json) VALUES (?, ?, ?)", inv.id, inv.period, JSON.stringify(inv));
    this.db.exec("INSERT INTO meta (key, value) VALUES ('account_id', ?)", accountId);
    this.setMeta("metered_through", SEEDED_THROUGH);
    this.audit("system", "account.seeded", `Demo account ${accountId} created with ${invoices.length} invoices and ${usage.length} usage records`);
  }

  async reset(accountId: string) {
    const scheduleId = this.meta("metering_schedule");
    if (scheduleId) await this.cancelSchedule(scheduleId).catch(() => false);
    for (const t of ["meta", "messages", "memory", "usage", "invoices", "disputes", "credits", "audit", "budget_alerts"]) this.db.exec(`DELETE FROM ${t}`);
    this.publish(accountId);
    await this.ensureMetering();
    return this.snapshot();
  }

  // ---------------------------------------------------------------- metering scheduler

  /**
   * Start the simulated metering clock: every METER_TICK_SECONDS the Agent
   * ingests the next day of usage, re-forecasts and checks budgets. Uses the
   * Agents SDK scheduler (Durable Object alarms), so it runs with no browser open.
   */
  private async ensureMetering() {
    if (this.meta("metering_schedule") || this.meteringDone()) return;
    const every = Math.max(10, Number(this.env.METER_TICK_SECONDS ?? "45"));
    const schedule = await this.scheduleEvery(every, "meterTick");
    this.setMeta("metering_schedule", schedule.id);
    this.audit("system", "metering.scheduled", `Metering ingests one day of usage every ${every}s until ${CURRENT_PERIOD} closes`);
  }

  private meteringDone(): boolean {
    const through = this.meta("metered_through") ?? SEEDED_THROUGH;
    return Number(through.slice(8)) >= daysInPeriod(CURRENT_PERIOD);
  }

  /** Scheduled callback (also callable on demand). Ingests the next day of metering. */
  async meterTick() {
    if (!this.meta("account_id")) return;
    const through = this.meta("metered_through") ?? SEEDED_THROUGH;
    if (this.meteringDone()) {
      const id = this.meta("metering_schedule");
      if (id) await this.cancelSchedule(id).catch(() => false);
      return;
    }
    const next = `${CURRENT_PERIOD}-${String(Number(through.slice(8)) + 1).padStart(2, "0")}`;
    const records = meteringFeed(next);
    for (const u of records) {
      this.db.exec("INSERT INTO usage (batch_id, date, meter, quantity) VALUES (?, ?, ?, ?)", u.batchId, u.date, u.meter, u.quantity);
    }
    this.setMeta("metered_through", next);
    this.audit("metering", "usage.ingested", `${records.length} records for ${next}`);
    this.checkBudget();
    this.publish(this.accountId);
    if (this.meteringDone()) {
      const id = this.meta("metering_schedule");
      if (id) await this.cancelSchedule(id).catch(() => false);
      this.audit("system", "metering.closed", `${CURRENT_PERIOD} fully metered`);
    }
  }

  async advanceDay(accountId: string) {
    this.ensureSeeded(accountId);
    await this.meterTick();
    return this.snapshot();
  }

  // ---------------------------------------------------------------- budgets

  private budgetCents(): number | null {
    const b = this.meta("budget_cents");
    return b === null ? null : Number(b);
  }

  private currentForecast(): Forecast {
    const through = this.meta("metered_through") ?? SEEDED_THROUGH;
    return forecastPeriod(CURRENT_PERIOD, this.usage(), through);
  }

  /**
   * Fire each budget alert at most once per period (PRIMARY KEY on period+kind).
   * Alert text is a fixed template, so the numbers are exact by construction.
   */
  private checkBudget() {
    const budget = this.budgetCents();
    if (budget === null) return;
    const f = this.currentForecast();
    const rules: { kind: string; hit: boolean; text: string }[] = [
      {
        kind: "projected_over",
        hit: f.projected.totalCents > budget,
        text: `Heads-up: based on the last 7 days of usage, ${CURRENT_PERIOD} is projected to close at **${formatCents(f.projected.totalCents)}**, above your **${formatCents(budget)}** budget (metered through ${f.throughDate}, charges so far ${formatCents(f.toDate.totalCents)}).`,
      },
      {
        kind: "actual_80",
        hit: f.toDate.totalCents >= Math.ceil(budget * 0.8),
        text: `You've used 80% of your **${formatCents(budget)}** budget: charges so far are **${formatCents(f.toDate.totalCents)}** as of ${f.throughDate}.`,
      },
      {
        kind: "actual_100",
        hit: f.toDate.totalCents >= budget,
        text: `You've exceeded your **${formatCents(budget)}** budget: charges so far are **${formatCents(f.toDate.totalCents)}** as of ${f.throughDate}.`,
      },
    ];
    for (const r of rules) {
      if (!r.hit) continue;
      if (this.db.exec("SELECT 1 FROM budget_alerts WHERE period = ? AND kind = ?", CURRENT_PERIOD, r.kind).toArray().length) continue;
      this.db.exec("INSERT INTO budget_alerts (period, kind, ts) VALUES (?, ?, ?)", CURRENT_PERIOD, r.kind, now());
      this.addMessage("assistant", r.text, "template");
      this.audit("copilot", `budget.${r.kind}`, r.text.replace(/\*\*/g, ""));
    }
  }

  private setBudget(cents: number) {
    this.setMeta("budget_cents", String(cents));
    this.db.exec("DELETE FROM budget_alerts WHERE period = ?", CURRENT_PERIOD); // re-arm alerts for the new amount
    this.audit("customer", "budget.set", `Monthly budget set to ${formatCents(cents)}`);
  }

  private get accountId(): string {
    return String(this.db.exec("SELECT value FROM meta WHERE key = 'account_id'").one().value);
  }

  // ---------------------------------------------------------------- reads

  private invoices(): Invoice[] {
    return this.db.exec("SELECT json FROM invoices ORDER BY period").toArray().map((r) => JSON.parse(String(r.json)));
  }

  private usage(): UsageRecord[] {
    return this.db
      .exec("SELECT batch_id, date, meter, quantity FROM usage ORDER BY seq")
      .toArray()
      .map((r) => ({ batchId: String(r.batch_id), date: String(r.date), meter: r.meter as UsageRecord["meter"], quantity: Number(r.quantity) }));
  }

  private disputes(): Dispute[] {
    return this.db.exec("SELECT * FROM disputes ORDER BY created_at DESC").toArray().map((r) => ({
      id: String(r.id),
      invoiceId: String(r.invoice_id),
      reason: String(r.reason),
      status: r.status as DisputeStatus,
      workflowId: String(r.workflow_id),
      reconciliation: r.reconciliation ? JSON.parse(String(r.reconciliation)) : null,
      memo: (r.memo as string) ?? null,
      resolution: (r.resolution as string) ?? null,
      creditCents: r.credit_cents === null ? null : Number(r.credit_cents),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  private dispute(id: string): Dispute | undefined {
    return this.disputes().find((d) => d.id === id);
  }

  private memoryNotes(): string[] {
    return this.db.exec("SELECT note FROM memory ORDER BY id").toArray().map((r) => String(r.note));
  }

  async getState(accountId: string) {
    this.ensureSeeded(accountId);
    await this.ensureMetering();
    return this.snapshot();
  }

  snapshot(): AccountSnapshot {
    return {
      accountId: this.accountId,
      invoices: this.invoices(),
      disputes: this.disputes(),
      credits: this.db.exec("SELECT * FROM credits ORDER BY created_at DESC").toArray(),
      memory: this.memoryNotes(),
      messages: this.db.exec("SELECT role, content, ts, verified FROM messages ORDER BY id DESC LIMIT 60").toArray().reverse(),
      audit: this.db.exec("SELECT ts, actor, event, detail FROM audit ORDER BY id DESC LIMIT 40").toArray(),
      autoApproveLimitCents: Number(this.env.AUTO_APPROVE_LIMIT_CENTS ?? 5000),
      current: this.currentView(),
    };
  }

  private currentView(): CurrentPeriodView {
    const f = this.currentForecast();
    return {
      period: f.period,
      throughDate: f.throughDate,
      daysRemaining: f.daysRemaining,
      toDateCents: f.toDate.totalCents,
      projectedCents: f.projected.totalCents,
      lowCents: f.low.totalCents,
      highCents: f.high.totalCents,
      budgetCents: this.budgetCents(),
      meteringActive: Boolean(this.meta("metering_schedule")) && f.daysRemaining > 0,
      alerts: this.db.exec("SELECT kind, ts FROM budget_alerts WHERE period = ? ORDER BY ts", CURRENT_PERIOD).toArray().map((r) => ({ kind: String(r.kind), ts: String(r.ts) })),
    };
  }

  // ---------------------------------------------------------------- writes

  private audit(actor: string, event: string, detail: string) {
    this.db.exec("INSERT INTO audit (ts, actor, event, detail) VALUES (?, ?, ?, ?)", now(), actor, event, detail);
  }

  private addMessage(role: "user" | "assistant", content: string, verified: Verification = null) {
    this.db.exec("INSERT INTO messages (role, content, ts, verified) VALUES (?, ?, ?, ?)", role, content, now(), verified);
  }

  private remember(notes: string[] | undefined) {
    for (const raw of notes ?? []) {
      const note = String(raw).trim().slice(0, 200);
      if (note.length < 4) continue;
      if (this.db.exec("SELECT 1 FROM memory WHERE note = ?", note).toArray().length) continue;
      this.db.exec("INSERT INTO memory (note, ts) VALUES (?, ?)", note, now());
      this.audit("copilot", "memory.saved", note);
    }
    // Keep memory bounded.
    this.db.exec("DELETE FROM memory WHERE id NOT IN (SELECT id FROM memory ORDER BY id DESC LIMIT 20)");
  }

  // ---------------------------------------------------------------- chat

  async chat(accountId: string, text: string) {
    this.ensureSeeded(accountId);
    const userText = text.trim().slice(0, 2000);
    const history = this.db
      .exec("SELECT role, content FROM messages ORDER BY id DESC LIMIT 12")
      .toArray()
      .reverse()
      .map((r) => ({ role: r.role as "user" | "assistant", content: String(r.content) }));
    this.addMessage("user", userText);

    const invoices = this.invoices();
    const facts = this.buildFacts(invoices);

    // Step 1: route. The model picks an intent (a "tool"); code decides what that tool is allowed to do.
    const decision = await generateJson<RouterDecision>(
      this.env.AI,
      [
        {
          role: "system",
          content: `You route messages for a cloud billing support assistant. Classify the user's latest message.
- explain_bill: questions about past invoices, charges, usage, why a bill changed, pricing.
- open_dispute: the user disputes a charge, asks for a refund/credit, says they were overcharged or double-billed, or agrees to open a dispute you offered.
- dispute_status: asks about an existing dispute, credit, or refund.
- forecast: asks what the current month (${CURRENT_PERIOD}) will cost, month-to-date spend, or a projection.
- compare_plans: asks whether another plan (e.g. Enterprise) would be cheaper, or what-if pricing.
- set_budget: asks to set a budget, spending limit or alert. Put the amount in dollars in amount_dollars.
- other: anything else.
Valid invoice ids: ${invoices.map((i) => `${i.id} (${i.period})`).join(", ")}. Use the most recent invoice if unclear.
"remember": durable facts about the user worth keeping for future conversations (their role, team, preferences, upcoming plans). Usually empty. Never store numbers from invoices.`,
        },
        ...history.slice(-4),
        { role: "user", content: userText },
      ],
      ROUTER_SCHEMA,
      { intent: "explain_bill" },
    );
    const intent: Intent = INTENTS.includes(decision.intent) ? decision.intent : "explain_bill";
    this.remember(decision.remember);

    // Step 2: run the tool (deterministic, idempotent). Its output is appended to FACTS.
    let toolResult = "";
    let openedDispute: Dispute | undefined;
    if (intent === "open_dispute") {
      const invoice = invoices.find((i) => i.id === decision.invoice_id) ?? invoices[invoices.length - 1];
      const existing = this.disputes().find((d) => d.invoiceId === invoice.id && !TERMINAL.includes(d.status));
      if (existing) {
        toolResult = `No new dispute opened: dispute ${existing.id} for ${invoice.id} is already open with status "${existing.status}".`;
      } else {
        openedDispute = await this.openDispute(invoice.id, decision.dispute_reason || userText);
        toolResult = `ACTION TAKEN: opened dispute ${openedDispute.id} for invoice ${invoice.id}. An automated investigation is now re-rating the invoice from raw metering data. Results appear in the Disputes panel, usually within seconds. Do not promise any credit amount; the investigation decides that.`;
      }
    } else if (intent === "forecast") {
      toolResult = this.forecastFacts();
    } else if (intent === "compare_plans") {
      toolResult = this.planFacts();
    } else if (intent === "set_budget") {
      const dollars = Number(decision.amount_dollars ?? (userText.match(/\$?\s?(\d[\d,]*(?:\.\d+)?)/)?.[1] ?? "").replace(/,/g, ""));
      if (Number.isFinite(dollars) && dollars >= 1 && dollars <= 1_000_000) {
        const cents = Math.round(dollars * 100);
        this.setBudget(cents);
        const f = this.currentForecast();
        toolResult = `ACTION TAKEN: monthly budget set to ${formatCents(cents)} for ${CURRENT_PERIOD} and later months. Alerts fire once each when the projected month-end total exceeds the budget, and when actual charges reach 80% and 100% of it. Right now: charges so far ${formatCents(f.toDate.totalCents)}, projected month-end ${formatCents(f.projected.totalCents)}.`;
        this.checkBudget();
      } else {
        toolResult = "No budget was set: the user did not give a valid dollar amount. Ask them for one.";
      }
    }

    // Step 3: answer, grounded only in computed facts, then verify the numbers.
    const memory = this.memoryNotes();
    const memoryText = memory.length ? `\nWHAT YOU REMEMBER ABOUT THIS USER:\n- ${memory.join("\n- ")}` : "";
    const system = `You are Billing Copilot, a concise, friendly assistant that explains a Cloudflare customer's bill.
Rules:
- Use ONLY numbers that appear in FACTS or TOOL RESULT, written exactly as they appear there. Never calculate, round, estimate or invent amounts, dates, percentages or quantities.
- Explain in plain language: what changed, which product, which day, and why.
- If FACTS show a data-quality warning about duplicate usage, mention it and offer to open a dispute. Never say a refund is guaranteed.
- If the TOOL RESULT starts with ACTION TAKEN, confirm it in natural language. Never print the words "ACTION", "FACTS" or "TOOL RESULT".
- Answer the user's latest message. If they share something about themselves or a preference, acknowledge it briefly and do not repeat earlier explanations unless asked.
- Keep answers under 150 words. Use short paragraphs or bullets. Use **bold** for key amounts.

${facts}
${toolResult ? `\nTOOL RESULT (${intent}):\n${toolResult}` : ""}${memoryText}`;
    const convo: ChatMessage[] = [{ role: "system", content: system }, ...history, { role: "user", content: userText }];

    const sources = [facts, toolResult, memoryText, userText];
    let reply = await generateText(this.env.AI, convo);
    let check = checkGrounding(reply, ...sources);
    let verified: Verification = "verified";
    let retried = false;
    if (!check.ok) {
      retried = true;
      this.audit("guardrail", "reply.ungrounded", `Numbers not in billing data: ${check.ungrounded.join(", ")}. Regenerating.`);
      reply = await generateText(this.env.AI, [
        ...convo,
        { role: "assistant", content: reply },
        { role: "user", content: `Your answer used numbers that are not in FACTS: ${check.ungrounded.join(", ")}. Rewrite the answer to my previous message using only numbers copied exactly from FACTS or TOOL RESULT. Do not mention this correction.` },
      ]);
      check = checkGrounding(reply, ...sources);
      if (!check.ok) {
        verified = "fallback";
        this.audit("guardrail", "reply.fallback", `Still ungrounded after retry (${check.ungrounded.join(", ")}). Sent deterministic answer.`);
        reply = this.fallbackReply(intent, toolResult, invoices);
      }
    }

    this.addMessage("assistant", reply, verified);
    this.publish(accountId);
    return { reply, intent, verified, retried, disputeId: openedDispute?.id ?? null };
  }

  /** Deterministic answer used when the model can't produce a verifiable one. */
  private fallbackReply(intent: Intent, toolResult: string, invoices: Invoice[]): string {
    const head = "I want to be exact with your numbers, so here are the figures straight from your billing records:";
    if (toolResult) return `${head}\n\n${toolResult.replace(/^ACTION TAKEN: /, "Done: ")}`;
    const latest = invoices[invoices.length - 1];
    const lines = latest.lines.filter((l) => l.amountCents).map((l) => `- ${l.description}: **${formatCents(l.amountCents)}**`);
    return `${head}\n\nInvoice ${latest.id} (${latest.period}) total **${formatCents(latest.totalCents)}**:\n${lines.join("\n")}`;
  }

  private forecastFacts(): string {
    const f = this.currentForecast();
    const lines = [
      `Forecast for ${f.period}, metered through ${f.throughDate} (${f.daysRemaining} days remaining). Method: remaining days use each product's trailing 7-day average; the range uses the trailing 7-day low and high.`,
      `Charges so far: ${formatCents(f.toDate.totalCents)}. Projected month-end total: ${formatCents(f.projected.totalCents)} (range ${formatCents(f.low.totalCents)} to ${formatCents(f.high.totalCents)}).`,
      "Projected by line:",
      ...f.projected.lines.map((l) => {
        const sofar = f.toDate.lines.find((t) => t.code === l.code)?.amountCents ?? 0;
        return `  - ${l.description}: ${formatCents(l.amountCents)} projected (${formatCents(sofar)} so far)`;
      }),
    ];
    const budget = this.budgetCents();
    lines.push(budget === null ? "No budget is set." : `Budget: ${formatCents(budget)}; projected total is ${f.projected.totalCents > budget ? "OVER" : "within"} budget.`);
    return lines.join("\n");
  }

  private planFacts(): string {
    const usage = this.usage();
    const latest = this.invoices().at(-1)!;
    const f = this.currentForecast();
    const ent = PLANS.enterprise;
    const describe = (id: keyof typeof PLANS, totalCents: number, lines: { code: string }[]) =>
      `${PLANS[id].name} ${formatCents(totalCents)}${lines.some((l) => l.code === "commit_trueup") ? ` (usage was below the ${formatCents(ent.commitCents)} minimum, so this is the commitment floor plus tax)` : ""}`;
    const past = comparePlans(latest.period, usage);
    const pastLines = (id: keyof typeof PLANS) => rateUsage(latest.period, dedupeUsage(usage.filter((u) => u.date.startsWith(latest.period))).kept, id).lines;
    const proj = (Object.keys(PLANS) as (keyof typeof PLANS)[]).map((id) => ({ id, p: forecastPeriod(CURRENT_PERIOD, usage, f.throughDate, id).projected }));
    proj.sort((a, b) => a.p.totalCents - b.p.totalCents);
    const cheapestNow = proj[0];
    return [
      `Plan comparison. Both plans are priced on the SAME usage with the duplicate metering batch removed, so these are like-for-like (illustrative prices). The customer is currently on the ${PLANS.workers_paid.name}.`,
      `${ent.name} terms: $0 platform fee, ${formatCents(ent.commitCents)} minimum monthly spend before tax, ${ent.usageDiscountBps / 100}% off all usage, cheaper Workers AI above 2,000 thousand billable neurons.`,
      `${latest.period} like-for-like: ${past.map((p) => describe(p.planId, p.totalCents, pastLines(p.planId))).join("; ")}. Cheaper: ${past[0].name}. (The issued ${latest.period} invoice of ${formatCents(latest.totalCents)} is higher only because it includes the duplicate batch; do not compare plans against it.)`,
      `${CURRENT_PERIOD} projected: ${proj.map((x) => describe(x.id, x.p.totalCents, x.p.lines)).join("; ")}. Cheaper: ${PLANS[cheapestNow.id].name}.`,
      `Recommendation: ${cheapestNow.id === "workers_paid" ? `stay on the ${PLANS.workers_paid.name}; at current usage the ${ent.name}'s ${formatCents(ent.commitCents)} minimum costs more than it saves.` : `the ${ent.name} is cheaper at projected usage; talk to sales about switching.`}`,
    ].join("\n");
  }

  /** Everything the LLM is allowed to say, computed by the billing engine. */
  private buildFacts(invoices: Invoice[]): string {
    const lines: string[] = ["FACTS (computed by the billing engine):"];
    for (const inv of [...invoices].reverse()) {
      lines.push(`Invoice ${inv.id}, period ${inv.period}, status ${inv.status}, total ${formatCents(inv.totalCents)} (subtotal ${formatCents(inv.subtotalCents)} + tax ${formatCents(inv.taxCents)}):`);
      for (const l of inv.lines) {
        const meter = PRICE_BOOK.meters.find((m) => m.id === l.code);
        const usage = meter ? ` (${l.quantity.toLocaleString("en-US")} ${meter.aggregation === "avg" ? "GB avg" : "units"} used, ${l.billableUnits.toLocaleString("en-US")} ${meter.unitLabel} billable above the free allowance)` : "";
        lines.push(`  - ${l.description}: ${formatCents(l.amountCents)}${usage}`);
      }
    }
    if (invoices.length >= 2) {
      const [prev, curr] = invoices.slice(-2);
      const cmp = compareInvoices(prev, curr);
      lines.push(`Change from ${prev.period} to ${curr.period}: total ${cmp.totalDeltaCents >= 0 ? "+" : ""}${formatCents(cmp.totalDeltaCents)}.`);
      for (const c of cmp.changes.filter((c) => c.deltaCents !== 0)) {
        lines.push(`  - ${c.description}: ${formatCents(c.previousCents)} -> ${formatCents(c.currentCents)} (${c.deltaCents >= 0 ? "+" : ""}${formatCents(c.deltaCents)})`);
      }
      const usage = this.usage();
      for (const s of findUsageSpikes(curr.period, usage)) {
        const label = PRICE_BOOK.meters.find((m) => m.id === s.meter)!.label;
        lines.push(`Usage spike: on ${s.date}, ${label} usage was ${s.quantity.toLocaleString("en-US")} vs a typical ${s.medianQuantity.toLocaleString("en-US")} per day.`);
      }
      const { duplicates } = dedupeUsage(usage.filter((u) => u.date.startsWith(curr.period)));
      if (duplicates.length) {
        const d = duplicates.map((u) => `${PRICE_BOOK.meters.find((m) => m.id === u.meter)!.label} on ${u.date} (batch ${u.batchId})`);
        lines.push(`DATA-QUALITY WARNING: ${duplicates.length} metering batch(es) for ${curr.period} were ingested more than once: ${d.join("; ")}. This may mean double billing. Only a dispute investigation can confirm it.`);
      }
    }
    const f = this.currentForecast();
    const budget = this.budgetCents();
    lines.push(`Current period ${f.period} (in progress, metered through ${f.throughDate}, ${f.daysRemaining} days remaining): charges so far ${formatCents(f.toDate.totalCents)}, projected month-end ${formatCents(f.projected.totalCents)}. Budget: ${budget === null ? "none set" : formatCents(budget)}.`);
    const disputes = this.disputes();
    for (const d of disputes) {
      lines.push(`Dispute ${d.id} on ${d.invoiceId}: status ${d.status}${d.creditCents ? `, credit ${formatCents(d.creditCents)}` : ""}${d.resolution ? `. ${d.resolution}` : ""}`);
    }
    if (!disputes.length) lines.push("No disputes on this account.");
    return lines.join("\n");
  }

  // ---------------------------------------------------------------- disputes

  private async openDispute(invoiceId: string, reason: string): Promise<Dispute> {
    const id = `dsp_${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`;
    const workflowId = `${this.accountId}-${id}`.slice(0, 64);
    const ts = now();
    this.db.exec(
      "INSERT INTO disputes (id, invoice_id, reason, status, workflow_id, created_at, updated_at) VALUES (?, ?, ?, 'investigating', ?, ?, ?)",
      id, invoiceId, reason.slice(0, 500), workflowId, ts, ts,
    );
    this.audit("customer", "dispute.opened", `${id} on ${invoiceId}: ${reason.slice(0, 200)}`);
    await this.env.DISPUTE_WORKFLOW.create({ id: workflowId, params: { accountId: this.accountId, disputeId: id } });
    this.audit("system", "workflow.started", `Investigation workflow ${workflowId}`);
    this.publish(this.accountId);
    return this.dispute(id)!;
  }

  /** Called by the workflow. */
  async getDisputeInputs(disputeId: string) {
    const d = this.dispute(disputeId);
    if (!d) throw new Error(`Unknown dispute ${disputeId}`);
    const invoice = this.invoices().find((i) => i.id === d.invoiceId)!;
    return { dispute: d, invoice, usage: this.usage().filter((u) => u.date.startsWith(invoice.period)) };
  }

  /** Called by the workflow. */
  async updateDispute(
    disputeId: string,
    patch: Partial<Pick<Dispute, "status" | "memo" | "resolution" | "reconciliation">>,
    audit: { actor: string; event: string; detail: string },
  ) {
    const d = this.dispute(disputeId);
    if (!d) throw new Error(`Unknown dispute ${disputeId}`);
    this.db.exec(
      "UPDATE disputes SET status = ?, memo = ?, resolution = ?, reconciliation = ?, updated_at = ? WHERE id = ?",
      patch.status ?? d.status,
      patch.memo ?? d.memo,
      patch.resolution ?? d.resolution,
      JSON.stringify(patch.reconciliation ?? d.reconciliation),
      now(),
      disputeId,
    );
    this.audit(audit.actor, audit.event, audit.detail);
    this.publish(this.accountId);
  }

  /**
   * Issue a credit note. Idempotent on disputeId (UNIQUE constraint), so a
   * workflow step retry can never credit the customer twice.
   */
  async applyCredit(disputeId: string, amountCents: number, approvedBy: string) {
    const d = this.dispute(disputeId);
    if (!d) throw new Error(`Unknown dispute ${disputeId}`);
    const creditId = `cn_${disputeId.slice(4)}`;
    const alreadyIssued = this.db.exec("SELECT 1 FROM credits WHERE dispute_id = ?", disputeId).toArray().length > 0;
    this.db.exec(
      "INSERT OR IGNORE INTO credits (id, dispute_id, invoice_id, amount_cents, approved_by, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      creditId, disputeId, d.invoiceId, amountCents, approvedBy, now(),
    );
    const credit = this.db.exec("SELECT * FROM credits WHERE dispute_id = ?", disputeId).one();
    if (!alreadyIssued) {
      const resolution = `Credit note ${creditId} for ${formatCents(Number(credit.amount_cents))} issued against ${d.invoiceId} (approved by ${approvedBy}).`;
      this.db.exec("UPDATE disputes SET status = 'credited', credit_cents = ?, resolution = ?, updated_at = ? WHERE id = ?", Number(credit.amount_cents), resolution, now(), disputeId);
      this.audit("system", "credit.issued", resolution);
    }
    this.publish(this.accountId);
    return { creditId, amountCents: Number(credit.amount_cents) };
  }

  /** Workflow posts outcome updates into the chat so the user sees them. */
  async postAssistantMessage(content: string) {
    this.addMessage("assistant", content, "template");
    this.publish(this.accountId);
  }

  /** Record a finance reviewer's decision before it is forwarded to the workflow. */
  async recordDecision(disputeId: string, approved: boolean, reviewer: string, note: string) {
    const d = this.dispute(disputeId);
    if (!d) return { ok: false as const, error: "Unknown dispute" };
    if (d.status !== "pending_approval") return { ok: false as const, error: `Dispute is ${d.status}, not awaiting approval` };
    this.audit(reviewer, approved ? "dispute.approved" : "dispute.rejected", `${disputeId}${note ? `: ${note}` : ""}`);
    this.publish(this.accountId);
    return { ok: true as const, workflowId: d.workflowId };
  }
}
