/**
 * Deterministic billing engine.
 *
 * Design rule for this whole app: the LLM never computes money.
 * Every number the assistant shows a customer comes from this file, which is
 * pure, side-effect free, and unit tested (see test/billing.test.ts).
 *
 * Money is kept as integer millicents (1 cent = 1,000 millicents) until the
 * final per-line rounding to cents, so there is no float drift on the totals.
 */

export type MeterId = "workers_requests" | "workers_cpu_ms" | "r2_storage_gb" | "ai_neurons";

export interface MeterPrice {
  id: MeterId;
  label: string;
  /** How daily records combine into a monthly quantity. */
  aggregation: "sum" | "avg";
  /** Monthly allowance before charges start, in base units. */
  included: number;
  /** Base units per priced unit (e.g. 1,000,000 requests). */
  unitSize: number;
  unitLabel: string;
  /** Price per priced unit, in millicents. */
  unitPriceMillicents: number;
}

/** Illustrative price book for the demo. Not Cloudflare's real prices. */
export const PRICE_BOOK = {
  currency: "USD",
  plan: { id: "workers_paid", name: "Workers Paid plan", monthlyFeeCents: 500 },
  taxRateBps: 825, // 8.25%, in basis points
  meters: [
    { id: "workers_requests", label: "Workers requests", aggregation: "sum", included: 10_000_000, unitSize: 1_000_000, unitLabel: "million requests", unitPriceMillicents: 30_000 },
    { id: "workers_cpu_ms", label: "Workers CPU time", aggregation: "sum", included: 30_000_000, unitSize: 1_000_000, unitLabel: "million CPU-ms", unitPriceMillicents: 2_000 },
    { id: "r2_storage_gb", label: "R2 storage", aggregation: "avg", included: 10, unitSize: 1, unitLabel: "GB-month", unitPriceMillicents: 1_500 },
    { id: "ai_neurons", label: "Workers AI", aggregation: "sum", included: 300_000, unitSize: 1_000, unitLabel: "thousand neurons", unitPriceMillicents: 1_100 },
  ] satisfies MeterPrice[],
} as const;

export interface UsageRecord {
  /** Ingestion batch id from the metering pipeline. Used for idempotency. */
  batchId: string;
  date: string; // YYYY-MM-DD
  meter: MeterId;
  quantity: number;
}

export interface InvoiceLine {
  code: string; // "plan" or a MeterId
  description: string;
  quantity: number; // aggregated base units (0 for plan)
  billableUnits: number; // priced units above the allowance
  amountCents: number;
}

export interface Invoice {
  id: string;
  period: string; // YYYY-MM
  status: "issued" | "paid" | "draft";
  issuedAt: string;
  lines: InvoiceLine[];
  subtotalCents: number;
  taxCents: number;
  totalCents: number;
}

/** Round half up from millicents to cents. */
export function millicentsToCents(m: number): number {
  return Math.floor((m + 500) / 1000);
}

export function daysInPeriod(period: string): number {
  const [y, m] = period.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/**
 * Drop records whose batchId was already seen. A batch replayed by the
 * metering pipeline must never be billed twice.
 */
export function dedupeUsage(records: UsageRecord[]): { kept: UsageRecord[]; duplicates: UsageRecord[] } {
  const seen = new Set<string>();
  const kept: UsageRecord[] = [];
  const duplicates: UsageRecord[] = [];
  for (const r of records) {
    const key = `${r.batchId}|${r.meter}|${r.date}`;
    if (seen.has(key)) duplicates.push(r);
    else {
      seen.add(key);
      kept.push(r);
    }
  }
  return { kept, duplicates };
}

/** Rate one period's usage into invoice lines. Does not dedupe; callers decide. */
export function rateUsage(period: string, records: UsageRecord[]): Omit<Invoice, "id" | "status" | "issuedAt"> {
  const inPeriod = records.filter((r) => r.date.startsWith(period));
  const lines: InvoiceLine[] = [
    { code: "plan", description: PRICE_BOOK.plan.name, quantity: 0, billableUnits: 0, amountCents: PRICE_BOOK.plan.monthlyFeeCents },
  ];

  for (const meter of PRICE_BOOK.meters) {
    const rows = inPeriod.filter((r) => r.meter === meter.id);
    const sum = rows.reduce((a, r) => a + r.quantity, 0);
    const quantity = meter.aggregation === "avg" ? sum / daysInPeriod(period) : sum;
    const billableBase = Math.max(0, quantity - meter.included);
    const millicents = (billableBase * meter.unitPriceMillicents) / meter.unitSize;
    lines.push({
      code: meter.id,
      description: meter.label,
      quantity: round(quantity, 3),
      billableUnits: round(billableBase / meter.unitSize, 3),
      amountCents: millicentsToCents(millicents),
    });
  }

  const subtotalCents = lines.reduce((a, l) => a + l.amountCents, 0);
  const taxCents = Math.floor((subtotalCents * PRICE_BOOK.taxRateBps + 5_000) / 10_000);
  return { period, lines, subtotalCents, taxCents, totalCents: subtotalCents + taxCents };
}

export interface LineDiscrepancy {
  code: string;
  description: string;
  billedCents: number;
  expectedCents: number;
  deltaCents: number; // billed - expected (positive = overcharge)
}

export interface Reconciliation {
  invoiceId: string;
  period: string;
  billedTotalCents: number;
  expectedTotalCents: number;
  /** billed - expected, tax included. Positive means the customer was overcharged. */
  overchargeCents: number;
  discrepancies: LineDiscrepancy[];
  duplicateRecords: UsageRecord[];
}

/**
 * Re-rate the invoice period from deduplicated usage and compare against what
 * was actually billed. This is the source of truth for any dispute.
 */
export function reconcileInvoice(invoice: Invoice, usage: UsageRecord[]): Reconciliation {
  const inPeriod = usage.filter((r) => r.date.startsWith(invoice.period));
  const { kept, duplicates } = dedupeUsage(inPeriod);
  const expected = rateUsage(invoice.period, kept);

  const discrepancies: LineDiscrepancy[] = [];
  for (const billed of invoice.lines) {
    const exp = expected.lines.find((l) => l.code === billed.code);
    const expectedCents = exp?.amountCents ?? 0;
    if (billed.amountCents !== expectedCents) {
      discrepancies.push({
        code: billed.code,
        description: billed.description,
        billedCents: billed.amountCents,
        expectedCents,
        deltaCents: billed.amountCents - expectedCents,
      });
    }
  }
  if (invoice.taxCents !== expected.taxCents) {
    discrepancies.push({
      code: "tax",
      description: "Sales tax",
      billedCents: invoice.taxCents,
      expectedCents: expected.taxCents,
      deltaCents: invoice.taxCents - expected.taxCents,
    });
  }

  return {
    invoiceId: invoice.id,
    period: invoice.period,
    billedTotalCents: invoice.totalCents,
    expectedTotalCents: expected.totalCents,
    overchargeCents: invoice.totalCents - expected.totalCents,
    discrepancies,
    duplicateRecords: duplicates,
  };
}

export interface LineChange {
  code: string;
  description: string;
  previousCents: number;
  currentCents: number;
  deltaCents: number;
  previousQuantity: number;
  currentQuantity: number;
}

/** Line-by-line month-over-month comparison, largest change first. */
export function compareInvoices(previous: Invoice, current: Invoice): { totalDeltaCents: number; changes: LineChange[] } {
  const codes = new Set([...previous.lines, ...current.lines].map((l) => l.code));
  const changes: LineChange[] = [];
  for (const code of codes) {
    const p = previous.lines.find((l) => l.code === code);
    const c = current.lines.find((l) => l.code === code);
    changes.push({
      code,
      description: (c ?? p)!.description,
      previousCents: p?.amountCents ?? 0,
      currentCents: c?.amountCents ?? 0,
      deltaCents: (c?.amountCents ?? 0) - (p?.amountCents ?? 0),
      previousQuantity: p?.quantity ?? 0,
      currentQuantity: c?.quantity ?? 0,
    });
  }
  changes.sort((a, b) => Math.abs(b.deltaCents) - Math.abs(a.deltaCents));
  return { totalDeltaCents: current.totalCents - previous.totalCents, changes };
}

/** Days where a meter's usage is far above its period median. */
export function findUsageSpikes(period: string, usage: UsageRecord[], factor = 5): { date: string; meter: MeterId; quantity: number; medianQuantity: number }[] {
  const { kept } = dedupeUsage(usage.filter((r) => r.date.startsWith(period)));
  const spikes: { date: string; meter: MeterId; quantity: number; medianQuantity: number }[] = [];
  for (const meter of PRICE_BOOK.meters) {
    const byDay = new Map<string, number>();
    for (const r of kept.filter((r) => r.meter === meter.id)) byDay.set(r.date, (byDay.get(r.date) ?? 0) + r.quantity);
    const values = [...byDay.values()].sort((a, b) => a - b);
    if (!values.length) continue;
    const median = values[Math.floor(values.length / 2)];
    for (const [date, q] of byDay) if (median > 0 && q > median * factor) spikes.push({ date, meter: meter.id, quantity: q, medianQuantity: median });
  }
  return spikes;
}

export function formatCents(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  return `${sign}$${Math.floor(abs / 100).toLocaleString("en-US")}.${String(abs % 100).padStart(2, "0")}`;
}

function round(n: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}
