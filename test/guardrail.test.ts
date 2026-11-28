import { test } from "node:test";
import assert from "node:assert/strict";
import { checkGrounding, extractNumbers } from "../src/guardrail.ts";

const FACTS = "Invoice inv_2026_10, period 2026-10, total $168.93. Workers AI: $3.82 -> $140.82 (+$137.00). On 2026-10-17 usage was 6,200,000 vs a typical 23,189 per day. 20% off usage.";

test("accepts numbers copied from facts, including $X vs $X.00 and ids/dates", () => {
  const r = checkGrounding("Your bill for inv_2026_10 rose to **$168.93**; Workers AI went from $3.82 to $140.82 on 2026-10-17.", FACTS);
  assert.deepEqual(r, { ok: true, ungrounded: [] });
  assert.ok(checkGrounding("an increase of $137", FACTS).ok);
});

test("accepts compact display of large quantities but never rounded money", () => {
  assert.ok(checkGrounding("about 6.2 million neurons", FACTS).ok);
  const r = checkGrounding("roughly $169", FACTS);
  assert.equal(r.ok, false);
  assert.deepEqual(r.ungrounded, ["$169"]);
});

test("flags invented amounts and percentages", () => {
  const r = checkGrounding("You'll save $45.10, about 35% of your bill.", FACTS);
  assert.deepEqual(r.ungrounded.sort(), ["$45.10", "35%"].sort());
});

test("ignores small counts, day numbers and years", () => {
  assert.ok(checkGrounding("In October 2026 there were 2 changes, mostly on Oct 17, over 3 days.", FACTS).ok);
});

test("extracts multipliers", () => {
  assert.equal(extractNumbers("6.2 million")[0].value, 6_200_000);
});
