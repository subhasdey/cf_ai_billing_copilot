import { test } from "node:test";
import assert from "node:assert/strict";
import { compareInvoices, dedupeUsage, millicentsToCents, rateUsage, reconcileInvoice, type UsageRecord } from "../src/billing.ts";
import { buildSeed } from "../src/seed.ts";

test("rounds millicents half up", () => {
  assert.equal(millicentsToCents(499), 0);
  assert.equal(millicentsToCents(500), 1);
  assert.equal(millicentsToCents(1499), 1);
});

test("usage inside the allowance costs nothing beyond the plan fee", () => {
  const usage: UsageRecord[] = [{ batchId: "b1", date: "2026-09-01", meter: "workers_requests", quantity: 5_000_000 }];
  const r = rateUsage("2026-09", usage);
  assert.equal(r.subtotalCents, 500);
});

test("overage is priced per unit above the allowance", () => {
  // 12M requests -> 2M billable -> 2 x $0.30 = $0.60
  const usage: UsageRecord[] = [{ batchId: "b1", date: "2026-09-01", meter: "workers_requests", quantity: 12_000_000 }];
  const line = rateUsage("2026-09", usage).lines.find((l) => l.code === "workers_requests")!;
  assert.equal(line.amountCents, 60);
});

test("dedupe drops a replayed batch", () => {
  const r: UsageRecord = { batchId: "b1", date: "2026-10-17", meter: "ai_neurons", quantity: 10 };
  const { kept, duplicates } = dedupeUsage([r, { ...r }]);
  assert.equal(kept.length, 1);
  assert.equal(duplicates.length, 1);
});

test("seeded October invoice reconciles to exactly the duplicated batch", () => {
  const { usage, invoices } = buildSeed();
  const oct = invoices.find((i) => i.period === "2026-10")!;
  const recon = reconcileInvoice(oct, usage);
  assert.equal(recon.duplicateRecords.length, 1);
  // 6,200,000 neurons = 6,200 thousand x 1.1 cents = $68.20, plus 8.25% tax.
  const ai = recon.discrepancies.find((d) => d.code === "ai_neurons")!;
  assert.equal(ai.deltaCents, 6820);
  assert.ok(recon.overchargeCents > 5000, "should exceed the auto-approve limit and need a human");
});

test("seeded September invoice reconciles cleanly", () => {
  const { usage, invoices } = buildSeed();
  const recon = reconcileInvoice(invoices.find((i) => i.period === "2026-09")!, usage);
  assert.equal(recon.overchargeCents, 0);
  assert.equal(recon.discrepancies.length, 0);
});

test("month-over-month comparison puts Workers AI first", () => {
  const { invoices } = buildSeed();
  const cmp = compareInvoices(invoices[0], invoices[1]);
  assert.equal(cmp.changes[0].code, "ai_neurons");
  assert.ok(cmp.totalDeltaCents > 0);
});

// ---------------------------------------------------------------- plans, tiers, forecast

import { comparePlans, forecastPeriod, PLANS, tieredMillicents } from "../src/billing.ts";
import { CURRENT_PERIOD, meteringFeed, SEEDED_THROUGH } from "../src/seed.ts";

test("graduated tiers price each slice at its own rate", () => {
  const tiers = [{ upTo: 2, unitPriceMillicents: 1000 }, { upTo: null, unitPriceMillicents: 500 }];
  // 5 units: 2 x 1000 + 3 x 500
  assert.equal(tieredMillicents(5_000, 1_000, tiers), 3_500);
  assert.equal(tieredMillicents(1_000, 1_000, tiers), 1_000);
});

test("enterprise bills a commitment true-up when usage is below the commit", () => {
  const r = rateUsage("2026-09", [], "enterprise");
  const trueUp = r.lines.find((l) => l.code === "commit_trueup")!;
  assert.equal(r.subtotalCents, PLANS.enterprise.commitCents);
  assert.equal(trueUp.amountCents, PLANS.enterprise.commitCents);
});

test("enterprise discount and tiers apply to Workers AI", () => {
  // 10,300,000 neurons -> 10,000 thousand billable: 2,000 x 1.1c + 8,000 x 0.7c = $78.00, minus 20% = $62.40
  const usage: UsageRecord[] = [{ batchId: "b", date: "2026-09-01", meter: "ai_neurons", quantity: 10_300_000 }];
  const line = rateUsage("2026-09", usage, "enterprise").lines.find((l) => l.code === "ai_neurons")!;
  assert.equal(line.amountCents, 6240);
});

test("plan comparison re-rates deduplicated usage and sorts cheapest first", () => {
  const { usage } = buildSeed();
  const plans = comparePlans("2026-10", usage);
  assert.equal(plans.length, 2);
  assert.ok(plans[0].totalCents <= plans[1].totalCents);
  const paid = plans.find((p) => p.planId === "workers_paid")!;
  const oct = buildSeed().invoices.find((i) => i.period === "2026-10")!;
  assert.equal(oct.totalCents - paid.totalCents, 7382, "deduped re-rating removes exactly the overcharge");
});

test("forecast: to-date <= low <= projected <= high, and complete months need no projection", () => {
  const { usage } = buildSeed();
  const f = forecastPeriod(CURRENT_PERIOD, usage, SEEDED_THROUGH);
  assert.equal(f.daysRemaining, 16);
  assert.ok(f.toDate.totalCents <= f.low.totalCents);
  assert.ok(f.low.totalCents <= f.projected.totalCents && f.projected.totalCents <= f.high.totalCents);
  const full = forecastPeriod("2026-09", usage, "2026-09-30");
  assert.equal(full.projected.totalCents, full.toDate.totalCents);
});

test("metering feed ramps Workers AI from Nov 18", () => {
  const ai = (d: string) => meteringFeed(d).find((r) => r.meter === "ai_neurons")!.quantity;
  assert.ok(ai("2026-11-25") > ai("2026-11-18") && ai("2026-11-18") > ai("2026-11-10") * 5);
  assert.equal(meteringFeed("2026-12-01").length, 0);
});
