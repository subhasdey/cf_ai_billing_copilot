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
