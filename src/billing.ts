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
  taxRateBps: 825, // 8.25%, in basis points
  meters: [
    { id: "workers_requests", label: "Workers requests", aggregation: "sum", included: 10_000_000, unitSize: 1_000_000, unitLabel: "million requests", unitPriceMillicents: 30_000 },
    { id: "workers_cpu_ms", label: "Workers CPU time", aggregation: "sum", included: 30_000_000, unitSize: 1_000_000, unitLabel: "million CPU-ms", unitPriceMillicents: 2_000 },
    { id: "r2_storage_gb", label: "R2 storage", aggregation: "avg", included: 10, unitSize: 1, unitLabel: "GB-month", unitPriceMillicents: 1_500 },
    { id: "ai_neurons", label: "Workers AI", aggregation: "sum", included: 300_000, unitSize: 1_000, unitLabel: "thousand neurons", unitPriceMillicents: 1_100 },
  ] satisfies MeterPrice[],
} as const;

export type PlanId = "workers_paid" | "enterprise";

export interface Tier {
  /** Upper bound of this tier in priced units (cumulative), or null for unbounded. */
  upTo: number | null;
  unitPriceMillicents: number;
}

export interface Plan {
  id: PlanId;
  name: string;
  monthlyFeeCents: number;
  /** Minimum monthly spend before tax. Shortfall is billed as a true-up line. */
  commitCents: number;
  /** Discount applied to every usage line, in basis points. */
  usageDiscountBps: number;
  /** Graduated tier overrides per meter. Meters not listed use the price book's single tier. */
  tiers: Partial<Record<MeterId, Tier[]>>;
}

/** Illustrative plans. Enterprise trades a committed spend for discounts and volume tiers. */
export const PLANS: Record<PlanId, Plan> = {
  workers_paid: { id: "workers_paid", name: "Workers Paid plan", monthlyFeeCents: 500, commitCents: 0, usageDiscountBps: 0, tiers: {} },
  enterprise: {
    id: "enterprise",
    name: "Enterprise plan",
    monthlyFeeCents: 0,
    commitCents: 15_000, // $150 minimum monthly spend
    usageDiscountBps: 2_000, // 20% off usage
    tiers: {
      ai_neurons: [
        { upTo: 2_000, unitPriceMillicents: 1_100 }, // first 2M neurons above allowance
        { upTo: null, unitPriceMillicents: 700 },
      ],
    },
  },
};

/** Graduated pricing: each slice of usage is priced at its own tier's rate. Returns millicents. */
export function tieredMillicents(billableBase: number, unitSize: number, tiers: Tier[]): number {
  let remaining = billableBase;
  let prevCapBase = 0;
  let total = 0;
  for (const t of tiers) {
    const capBase = t.upTo === null ? Infinity : t.upTo * unitSize;
    const inTier = Math.min(remaining, capBase - prevCapBase);
    if (inTier <= 0) break;
    total += (inTier * t.unitPriceMillicents) / unitSize;
    remaining -= inTier;
    prevCapBase = capBase;
  }
  return total;
}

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

/** Rate one period's usage into invoice lines under a plan. Does not dedupe; callers decide. */
export function rateUsage(period: string, records: UsageRecord[], planId: PlanId = "workers_paid"): Omit<Invoice, "id" | "status" | "issuedAt"> {
  const plan = PLANS[planId];
  const inPeriod = records.filter((r) => r.date.startsWith(period));
  const lines: InvoiceLine[] = [];
  if (plan.monthlyFeeCents) lines.push({ code: "plan", description: plan.name, quantity: 0, billableUnits: 0, amountCents: plan.monthlyFeeCents });

  for (const meter of PRICE_BOOK.meters) {
    const rows = inPeriod.filter((r) => r.meter === meter.id);
    const sum = rows.reduce((a, r) => a + r.quantity, 0);
    const quantity = meter.aggregation === "avg" ? sum / daysInPeriod(period) : sum;
    const billableBase = Math.max(0, quantity - meter.included);
    const tiers = plan.tiers[meter.id] ?? [{ upTo: null, unitPriceMillicents: meter.unitPriceMillicents }];
    const gross = tieredMillicents(billableBase, meter.unitSize, tiers);
    const millicents = (gross * (10_000 - plan.usageDiscountBps)) / 10_000;
    lines.push({
      code: meter.id,
      description: meter.label,
      quantity: round(quantity, 3),
      billableUnits: round(billableBase / meter.unitSize, 3),
      amountCents: millicentsToCents(millicents),
    });
  }

  const preCommit = lines.reduce((a, l) => a + l.amountCents, 0);
  if (plan.commitCents > preCommit) {
    lines.push({ code: "commit_trueup", description: "Commitment true-up", quantity: 0, billableUnits: 0, amountCents: plan.commitCents - preCommit });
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

export interface Forecast {
  period: string;
  throughDate: string;
  daysElapsed: number;
  daysRemaining: number;
  toDate: Omit<Invoice, "id" | "status" | "issuedAt">;
  projected: Omit<Invoice, "id" | "status" | "issuedAt">;
  low: Omit<Invoice, "id" | "status" | "issuedAt">;
  high: Omit<Invoice, "id" | "status" | "issuedAt">;
}

/**
 * Project the month-end bill from usage metered so far.
 * Remaining days are filled with the trailing 7-day average per meter
 * (low/high use the trailing 7-day min/max). Storage carries its latest value forward.
 */
export function forecastPeriod(period: string, usage: UsageRecord[], throughDate: string, planId: PlanId = "workers_paid"): Forecast {
  const { kept } = dedupeUsage(usage.filter((r) => r.date.startsWith(period) && r.date <= throughDate));
  const total = daysInPeriod(period);
  const daysElapsed = Number(throughDate.slice(8, 10));
  const mid: UsageRecord[] = [...kept];
  const low: UsageRecord[] = [...kept];
  const high: UsageRecord[] = [...kept];

  for (const meter of PRICE_BOOK.meters) {
    const byDay = new Map<string, number>();
    for (const r of kept.filter((r) => r.meter === meter.id)) byDay.set(r.date, (byDay.get(r.date) ?? 0) + r.quantity);
    const trailing = [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b)).slice(-7).map(([, q]) => q);
    if (!trailing.length) continue;
    const latest = trailing[trailing.length - 1];
    const mean = trailing.reduce((a, q) => a + q, 0) / trailing.length;
    const [lo, hi, avg] = meter.aggregation === "avg" ? [latest, latest, latest] : [Math.min(...trailing), Math.max(...trailing), mean];
    for (let d = daysElapsed + 1; d <= total; d++) {
      const date = `${period}-${String(d).padStart(2, "0")}`;
      const base = { batchId: `forecast_${date}`, date, meter: meter.id };
      mid.push({ ...base, quantity: avg });
      low.push({ ...base, quantity: lo });
      high.push({ ...base, quantity: hi });
    }
  }

  return {
    period,
    throughDate,
    daysElapsed,
    daysRemaining: total - daysElapsed,
    toDate: rateUsage(period, kept, planId),
    projected: rateUsage(period, mid, planId),
    low: rateUsage(period, low, planId),
    high: rateUsage(period, high, planId),
  };
}

/** Re-rate the same deduplicated usage under every plan. */
export function comparePlans(period: string, usage: UsageRecord[]): { planId: PlanId; name: string; totalCents: number }[] {
  const { kept } = dedupeUsage(usage.filter((r) => r.date.startsWith(period)));
  return (Object.keys(PLANS) as PlanId[])
    .map((planId) => ({ planId, name: PLANS[planId].name, totalCents: rateUsage(period, kept, planId).totalCents }))
    .sort((a, b) => a.totalCents - b.totalCents);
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
