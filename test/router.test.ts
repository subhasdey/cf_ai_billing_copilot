import { test } from "node:test";
import assert from "node:assert/strict";
import { routeByRules } from "../src/router.ts";

const cases: [string, string | null][] = [
  ["What's the status of my dispute?", "dispute_status"],
  ["Any update on my refund?", "dispute_status"],
  ["I think I was double-charged on Oct 17. Please open a dispute.", "open_dispute"],
  ["I was billed twice", "open_dispute"],
  ["Alert me if November goes over $100", "set_budget"],
  ["Set a budget of $1,250", "set_budget"],
  ["Would the Enterprise plan be cheaper for me?", "compare_plans"],
  ["Should I switch plans?", "compare_plans"],
  ["What will November cost?", "forecast"],
  ["What's my month-to-date spend?", "forecast"],
  // Ambiguous or explanatory: left to the LLM.
  ["Why did my October bill jump so much?", null],
  ["I'm the finance admin, keep it brief", "other"],
  ["I'm the finance admin and I care most about AI costs", "other"],
  ["I'm the finance admin, why did my bill go up?", null],
  ["Set a budget for me", null], // no amount → LLM asks / routes
  ["Should I dispute this?", null],
];

for (const [text, expected] of cases) {
  test(`routes "${text}"`, () => assert.equal(routeByRules(text)?.intent ?? null, expected));
}

test("parses budget amounts", () => {
  assert.equal(routeByRules("Set a budget of $1,250.50")?.amountDollars, 1250.5);
});
