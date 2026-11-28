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
  dedupeUsage,
  findUsageSpikes,
  formatCents,
  PRICE_BOOK,
  type Invoice,
  type Reconciliation,
  type UsageRecord,
} from "./billing";
import { generateJson, generateText, type ChatMessage } from "./llm";
import { buildSeed } from "./seed";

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

interface RouterDecision {
  intent: "explain_bill" | "open_dispute" | "dispute_status" | "other";
  invoice_id?: string;
  dispute_reason?: string;
  remember?: string[];
}

const ROUTER_SCHEMA = {
  type: "object",
  properties: {
    intent: { type: "string", enum: ["explain_bill", "open_dispute", "dispute_status", "other"] },
    invoice_id: { type: "string" },
    dispute_reason: { type: "string" },
    remember: { type: "array", items: { type: "string" } },
  },
  required: ["intent"],
};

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
  async onConnect(connection: Connection) {
    if (/^acct_[a-z0-9]{6,24}$/.test(this.name)) this.publish(this.name);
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
    `);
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
    this.audit("system", "account.seeded", `Demo account ${accountId} created with ${invoices.length} invoices and ${usage.length} usage records`);
  }

  async reset(accountId: string) {
    for (const t of ["meta", "messages", "memory", "usage", "invoices", "disputes", "credits", "audit"]) this.db.exec(`DELETE FROM ${t}`);
    this.publish(accountId);
    return this.snapshot();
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
    return this.snapshot();
  }

  snapshot(): AccountSnapshot {
    return {
      accountId: this.accountId,
      invoices: this.invoices(),
      disputes: this.disputes(),
      credits: this.db.exec("SELECT * FROM credits ORDER BY created_at DESC").toArray(),
      memory: this.memoryNotes(),
      messages: this.db.exec("SELECT role, content, ts FROM messages ORDER BY id DESC LIMIT 60").toArray().reverse(),
      audit: this.db.exec("SELECT ts, actor, event, detail FROM audit ORDER BY id DESC LIMIT 40").toArray(),
      autoApproveLimitCents: Number(this.env.AUTO_APPROVE_LIMIT_CENTS ?? 5000),
    };
  }

  // ---------------------------------------------------------------- writes

  private audit(actor: string, event: string, detail: string) {
    this.db.exec("INSERT INTO audit (ts, actor, event, detail) VALUES (?, ?, ?, ?)", now(), actor, event, detail);
  }

  private addMessage(role: "user" | "assistant", content: string) {
    this.db.exec("INSERT INTO messages (role, content, ts) VALUES (?, ?, ?)", role, content, now());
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

    // Step 1: route. The model picks an intent; code decides what that intent is allowed to do.
    const decision = await generateJson<RouterDecision>(
      this.env.AI,
      [
        {
          role: "system",
          content: `You route messages for a cloud billing support assistant. Classify the user's latest message.
- explain_bill: questions about charges, totals, usage, why a bill changed, pricing.
- open_dispute: the user disputes a charge, asks for a refund/credit, says they were overcharged or double-billed, or agrees to open a dispute you offered.
- dispute_status: asks about an existing dispute, credit, or refund.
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
    this.remember(decision.remember);

    // Step 2: act (deterministic, idempotent).
    let actionNote = "";
    let openedDispute: Dispute | undefined;
    if (decision.intent === "open_dispute") {
      const invoice = invoices.find((i) => i.id === decision.invoice_id) ?? invoices[invoices.length - 1];
      const existing = this.disputes().find((d) => d.invoiceId === invoice.id && !TERMINAL.includes(d.status));
      if (existing) {
        actionNote = `No new dispute opened: dispute ${existing.id} for ${invoice.id} is already open with status "${existing.status}".`;
      } else {
        openedDispute = await this.openDispute(invoice.id, decision.dispute_reason || userText);
        actionNote = `ACTION TAKEN: opened dispute ${openedDispute.id} for invoice ${invoice.id}. An automated investigation is now re-rating the invoice from raw metering data. Results appear in the Disputes panel, usually within seconds. Do not promise any credit amount; the investigation decides that.`;
      }
    }

    // Step 3: answer, grounded only in computed facts.
    const reply = await generateText(this.env.AI, [
      {
        role: "system",
        content: `You are Billing Copilot, a concise, friendly assistant that explains a Cloudflare customer's bill.
Rules:
- Use ONLY numbers that appear in FACTS. Never calculate, estimate or invent amounts, dates, or quantities.
- Explain in plain language: what changed, which product, which day, and why.
- If FACTS show a data-quality warning about duplicate usage, mention it and offer to open a dispute. Never say a refund is guaranteed.
- If an ACTION line is present, confirm it in natural language. Never print the words "ACTION" or "FACTS".
- Answer the user's latest message. If they share something about themselves or a preference, acknowledge it briefly and do not repeat earlier explanations unless asked.
- Keep answers under 150 words. Use short paragraphs or bullets. Use **bold** for key amounts.

${facts}
${actionNote ? `\n${actionNote}` : ""}
${this.memoryNotes().length ? `\nWHAT YOU REMEMBER ABOUT THIS USER:\n- ${this.memoryNotes().join("\n- ")}` : ""}`,
      },
      ...history,
      { role: "user", content: userText },
    ]);

    this.addMessage("assistant", reply);
    this.publish(accountId);
    return { reply, intent: decision.intent, disputeId: openedDispute?.id ?? null };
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
    this.addMessage("assistant", content);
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
