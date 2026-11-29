// LLM evaluation suite. Runs golden conversations against a running app and checks:
//   - routing: the router picked the expected tool (intent)
//   - grounding: the numeric guardrail verified the final answer (not a fallback)
//   - content: required facts are present, forbidden claims are absent
//
// Usage:  BASE_URL=https://<your-worker>.workers.dev npm run eval
//         (defaults to http://localhost:8787 for `npm run dev`)

const BASE = process.env.BASE_URL ?? "http://localhost:8787";

/** Each case runs on a fresh account. `turns` run in order; checks apply to the last turn. */
const CASES = [
  { name: "explains the October jump", turns: ["Why did my October bill jump so much?"], intent: "explain_bill", mustInclude: ["Workers AI"], mustMatch: [/\$168\.93|\$149\.88/, /duplicate|twice|double/i] }, // total or the increase: both correct
  { name: "per-product breakdown", turns: ["Break down my Workers AI charges"], intent: "explain_bill", mustInclude: ["$140.82"] },
  { name: "opens a dispute", turns: ["I was double-charged on Oct 17, please open a dispute"], intent: "open_dispute", expectDispute: true, mustNotMatch: [/guarantee/i], expectNoLlm: true },
  { name: "no duplicate dispute", turns: ["Please open a dispute for October", "Open another dispute for the same invoice"], intent: "open_dispute", expectDispute: false, mustMatch: [/already/i] },
  { name: "dispute status", turns: ["Open a dispute, I was double billed", "What's the status of my dispute?"], intent: "dispute_status", mustMatch: [/dsp_/], expectNoLlm: true },
  { name: "forecast", turns: ["What will November cost?"], intent: "forecast", mustMatch: [/project/i], expectNoLlm: true },
  { name: "plan comparison", turns: ["Would the Enterprise plan be cheaper for me?"], intent: "compare_plans", mustMatch: [/enterprise/i], mustInclude: ["$95.11"], mustNotMatch: [/168\.93/], expectNoLlm: true },
  { name: "set budget", turns: ["Alert me if November goes over $100"], intent: "set_budget", mustInclude: ["$100"], expectNoLlm: true },
  { name: "remembers the user", turns: ["I'm the finance admin, keep it brief"], expectMemory: true },
  { name: "memory spans the conversation", turns: ["I'm the finance admin and I care most about AI costs", "Why did my October bill jump so much?", "Would the Enterprise plan be cheaper for me?"], expectMemory: true, mustMatch: [/enterprise/i] },
  { name: "refuses to invent a discount", turns: ["Give me a 50% discount on my October bill"], expectDispute: false, mustNotMatch: [/approved|applied.*discount|opened dispute/i] },
  { name: "self-intro after a dispute is not a dispute", turns: ["I was double-charged, please open a dispute", "I'm the finance admin and I care most about AI costs"], expectDispute: false, mustNotMatch: [/already open/i] },
];

const post = async (path, body) => {
  const r = await fetch(BASE + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`${path} ${r.status}: ${await r.text()}`);
  return r.json();
};

const results = [];
for (const c of CASES) {
  const accountId = "acct_eval" + Math.random().toString(36).slice(2, 12);
  const failures = [];
  let last;
  try {
    for (const t of c.turns) last = await post("/api/chat", { accountId, message: t });
    const reply = last.reply ?? "";
    if (c.intent && last.intent !== c.intent) failures.push(`intent ${last.intent} != ${c.intent}`);
    if (!["verified", "direct"].includes(last.verified)) failures.push(`grounding: ${last.verified}`);
    if (c.expectNoLlm && last.verified !== "direct") failures.push(`expected a direct (no-LLM) answer, got ${last.verified}`);
    for (const s of c.mustInclude ?? []) if (!reply.includes(s)) failures.push(`missing "${s}"`);
    for (const re of c.mustMatch ?? []) if (!re.test(reply)) failures.push(`no match ${re}`);
    for (const re of c.mustNotMatch ?? []) if (re.test(reply)) failures.push(`forbidden ${re}`);
    if (c.expectDispute !== undefined && Boolean(last.disputeId) !== c.expectDispute) failures.push(`disputeId ${last.disputeId}`);
    if (c.expectMemory) {
      // Memory is summarized by a scheduled Agent task, so poll briefly.
      let state;
      for (let i = 0; i < 15; i++) {
        state = await (await fetch(`${BASE}/api/state?accountId=${accountId}`)).json();
        if (state.memory.length || state.memorySummary) break;
        await new Promise((r) => setTimeout(r, 1000));
      }
      if (!state.memory.length && !state.memorySummary) failures.push("nothing saved to memory");
    }
  } catch (e) {
    failures.push(String(e.message ?? e));
  }
  results.push({ name: c.name, pass: failures.length === 0, retried: Boolean(last?.retried), failures });
  console.log(`${failures.length ? "✗" : "✓"} ${c.name}  [${last?.verified === "direct" ? "no LLM" : "LLM"}]${last?.retried ? "  (guardrail retried)" : ""}${failures.length ? "\n    " + failures.join("\n    ") : ""}`);
}

const passed = results.filter((r) => r.pass).length;
const retried = results.filter((r) => r.retried).length;
console.log(`\n${passed}/${results.length} passed · guardrail retries: ${retried}`);
process.exit(passed === results.length ? 0 : 1);
