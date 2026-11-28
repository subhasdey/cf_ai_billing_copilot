/**
 * Deterministic demo data for a new account.
 *
 * September is a normal month. In October the customer ran a one-off batch
 * inference job on Oct 17 (a real, legitimate spike), AND the metering pipeline
 * replayed that day's Workers AI batch, which the legacy invoicer billed twice.
 * So the October bill contains one legitimate increase and one billing error.
 * Telling those apart is what the copilot is for.
 */
import { daysInPeriod, rateUsage, type Invoice, type UsageRecord } from "./billing.ts";

/** Small deterministic noise so the data looks real but is reproducible. */
function wobble(day: number, salt: number): number {
  const x = Math.sin(day * 12.9898 + salt * 78.233) * 43758.5453;
  return 0.85 + (x - Math.floor(x)) * 0.3; // 0.85 .. 1.15
}

function monthUsage(period: string, monthIndex: number): UsageRecord[] {
  const records: UsageRecord[] = [];
  for (let d = 1; d <= daysInPeriod(period); d++) {
    const date = `${period}-${String(d).padStart(2, "0")}`;
    const batchId = `mtr_${period.replace("-", "")}${String(d).padStart(2, "0")}`;
    const growth = 1 + monthIndex * 0.08;
    records.push(
      { batchId, date, meter: "workers_requests", quantity: Math.round(1_150_000 * growth * wobble(d, 1)) },
      { batchId, date, meter: "workers_cpu_ms", quantity: Math.round(2_400_000 * growth * wobble(d, 2)) },
      { batchId, date, meter: "r2_storage_gb", quantity: Math.round((38 + monthIndex * 4 + d * 0.15) * 1000) / 1000 },
      { batchId, date, meter: "ai_neurons", quantity: Math.round(22_000 * growth * wobble(d, 3)) },
    );
  }
  return records;
}

/** The current, in-progress period. Usage arrives one day at a time via the metering scheduler. */
export const CURRENT_PERIOD = "2026-11";
/** Days of the current period already metered when an account is created. */
export const SEEDED_THROUGH = "2026-11-14";

/**
 * Metering feed for one day of the current period. From Nov 18 the customer
 * ramps up a new AI feature, which is what the budget alerts should catch.
 */
export function meteringFeed(date: string): UsageRecord[] {
  if (!date.startsWith(CURRENT_PERIOD)) return [];
  const d = Number(date.slice(8, 10));
  const base = monthUsage(CURRENT_PERIOD, 2).filter((r) => r.date === date);
  if (d >= 18) {
    const ai = base.find((r) => r.meter === "ai_neurons")!;
    ai.quantity = Math.round((300_000 + (d - 18) * 90_000) * wobble(d, 4));
  }
  return base;
}

export function buildSeed(): { usage: UsageRecord[]; invoices: Invoice[] } {
  const sep = monthUsage("2026-09", 0);
  const oct = monthUsage("2026-10", 1);

  // Legitimate spike: a batch inference job on Oct 17.
  const spike = oct.find((r) => r.date === "2026-10-17" && r.meter === "ai_neurons")!;
  spike.quantity = 6_200_000;

  // Billing error: the metering pipeline replayed batch mtr_20261017 for Workers AI.
  const replayed: UsageRecord = { ...spike };

  const octIngested = [...oct, replayed];

  const sepRated = rateUsage("2026-09", sep);
  // The legacy invoicer rated raw ingested usage without idempotency checks.
  const octRated = rateUsage("2026-10", octIngested);

  return {
    usage: [...sep, ...octIngested, ...Array.from({ length: Number(SEEDED_THROUGH.slice(8)) }, (_, i) => meteringFeed(`${CURRENT_PERIOD}-${String(i + 1).padStart(2, "0")}`)).flat()],
    invoices: [
      { id: "inv_2026_09", status: "paid", issuedAt: "2026-10-01", ...sepRated },
      { id: "inv_2026_10", status: "issued", issuedAt: "2026-11-01", ...octRated },
    ],
  };
}
