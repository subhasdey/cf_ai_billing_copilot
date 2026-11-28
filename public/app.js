// Billing Copilot front end. Plain JS, no build step.
const $ = (id) => document.getElementById(id);

function getAccountId() {
  // ?account=acct_... opens a specific demo account (handy for sharing a pre-loaded demo).
  const fromUrl = new URLSearchParams(location.search).get("account");
  if (fromUrl && /^acct_[a-z0-9]{6,24}$/.test(fromUrl)) {
    try { localStorage.setItem("billingCopilotAccount", fromUrl); } catch {}
    return fromUrl;
  }
  let id = null;
  try { id = localStorage.getItem("billingCopilotAccount"); } catch {}
  if (!id || !/^acct_[a-z0-9]{6,24}$/.test(id)) {
    id = "acct_" + crypto.randomUUID().replace(/-/g, "").slice(0, 12);
    try { localStorage.setItem("billingCopilotAccount", id); } catch {}
  }
  return id;
}
const accountId = getAccountId();
$("acct").textContent = accountId;

const money = (c) => (c < 0 ? "-" : "") + "$" + (Math.abs(c) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// Tiny, safe markdown: escape first, then bold, inline code, bullets, paragraphs.
function md(text) {
  const blocks = esc(text).split(/\n{2,}/);
  return blocks.map((b) => {
    const inline = (s) => s.replace(/^#{1,4}\s+(.+)$/gm, "<strong>$1</strong>").replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>").replace(/`([^`]+)`/g, "<code>$1</code>");
    const lines = b.split("\n");
    if (lines.every((l) => /^\s*([-*•]|\d+\.)\s+/.test(l))) {
      return "<ul>" + lines.map((l) => "<li>" + inline(l.replace(/^\s*([-*•]|\d+\.)\s+/, "")) + "</li>").join("") + "</ul>";
    }
    return "<p>" + inline(b).replace(/\n/g, "<br>") + "</p>";
  }).join("");
}

let renderedMessages = 0;
function renderMessages(messages) {
  const log = $("log");
  if (messages.length < renderedMessages) { log.innerHTML = ""; renderedMessages = 0; }
  if (!messages.length && !log.children.length) {
    addBubble("assistant", "Hi! I'm your Billing Copilot. I can explain any charge on your invoices, compare months, and open a dispute if something looks wrong. Try one of the suggestions below.");
    return;
  }
  for (const m of messages.slice(renderedMessages)) addBubble(m.role, m.content, "", m.verified);
  renderedMessages = messages.length;
}
const PROVENANCE = {
  verified: ["ok", "✓ every number checked against billing data"],
  fallback: ["warn", "⚠ model answer failed the number check; exact figures shown"],
  template: ["sys", "⚙ automated update from the billing system"],
  direct: ["ok", "⚡ answered directly by the billing system (no LLM needed)"],
};
function addBubble(role, content, cls = "", verified = null) {
  const el = document.createElement("div");
  el.className = `msg ${role} ${cls}`;
  el.innerHTML = role === "user" ? esc(content) : md(content);
  const p = role === "assistant" && PROVENANCE[verified];
  if (p) el.insertAdjacentHTML("beforeend", `<div class="prov ${p[0]}">${p[1]}</div>`);
  $("log").appendChild(el);
  $("log").scrollTop = $("log").scrollHeight;
  return el;
}

function renderInvoices(invoices, credits) {
  $("invoices").innerHTML = [...invoices].reverse().map((inv) => {
    const credited = credits.filter((c) => c.invoice_id === inv.id).reduce((a, c) => a + c.amount_cents, 0);
    return `<details class="card"><summary><span><b>${esc(inv.period)}</b> <span class="badge ${inv.status}">${inv.status}</span></span>
      <span class="amt">${money(inv.totalCents)}${credited ? ` <span class="badge credited">-${money(credited)}</span>` : ""}</span></summary>
      <table>${inv.lines.map((l) => `<tr><td>${esc(l.description)}</td><td>${money(l.amountCents)}</td></tr>`).join("")}
      <tr><td>Tax</td><td>${money(inv.taxCents)}</td></tr><tr><td><b>Total</b></td><td><b>${money(inv.totalCents)}</b></td></tr></table></details>`;
  }).join("");
}

const STEPS = [
  ["opened", "Dispute opened"],
  ["reconciled", "Re-rated invoice from raw metering"],
  ["memo", "AI analyst memo drafted"],
  ["decision", "Credit policy / finance approval"],
  ["closed", "Resolved & customer notified"],
];
function stepState(d) {
  const done = { opened: true, reconciled: !!d.reconciliation, memo: !!d.memo };
  const terminal = ["credited", "no_error_found", "rejected", "expired", "failed"].includes(d.status);
  done.decision = terminal; done.closed = terminal;
  let activeSet = false;
  return STEPS.map(([k, label]) => {
    let cls = done[k] ? "done" : "";
    if (!done[k] && !activeSet && !terminal) { cls = "active"; activeSet = true; }
    if (k === "decision" && d.status === "pending_approval") label = "Waiting for finance approval (step.waitForEvent)";
    return `<li class="${cls}">${label}</li>`;
  }).join("");
}

function renderDisputes(disputes, limit) {
  if (!disputes.length) { $("disputes").innerHTML = '<p class="muted">No disputes yet. Ask the copilot to open one.</p>'; return; }
  $("disputes").innerHTML = disputes.map((d) => {
    const r = d.reconciliation;
    return `<div class="card">
      <div style="display:flex;justify-content:space-between;gap:8px"><b>${esc(d.id)}</b><span class="badge ${d.status}">${d.status.replace(/_/g, " ")}</span></div>
      <div class="muted">${esc(d.invoiceId)} · ${esc(d.reason).slice(0, 120)}</div>
      <ul class="steps">${stepState(d)}</ul>
      ${r ? `<table><tr><td>Billed</td><td>${money(r.billedTotalCents)}</td></tr><tr><td>Re-rated from deduped metering</td><td>${money(r.expectedTotalCents)}</td></tr>
        <tr><td><b>Overcharge</b></td><td><b>${money(r.overchargeCents)}</b></td></tr>
        ${r.duplicateRecords.map((u) => `<tr><td colspan="2" class="muted">Duplicate batch <code>${esc(u.batchId)}</code> · ${esc(u.meter)} · ${esc(u.date)}</td></tr>`).join("")}</table>` : ""}
      ${d.memo ? `<div class="memo">${md(d.memo)}</div>` : ""}
      ${d.status === "pending_approval" ? `<div class="muted">Above the ${money(limit)} auto-approve limit. Acting as finance reviewer:</div>
        <div class="approve"><button data-decide="${d.id}" data-approved="true">Approve credit</button><button class="reject" data-decide="${d.id}" data-approved="false">Reject</button></div>` : ""}
      ${d.resolution ? `<div class="muted" style="margin-top:6px">${esc(d.resolution)}</div>` : ""}
    </div>`;
  }).join("");
}

function renderCurrent(c) {
  if (!c) return;
  const max = Math.max(c.highCents, c.budgetCents || 0, 1);
  const pct = (v) => Math.min(100, (v / max) * 100).toFixed(1) + "%";
  const over = c.budgetCents !== null && c.projectedCents > c.budgetCents;
  $("current").innerHTML = `<div class="card">
    <div style="display:flex;justify-content:space-between;gap:8px"><b>${esc(c.period)}</b>
      <span class="badge ${c.meteringActive ? "investigating" : ""}">${c.meteringActive ? "metering live" : c.daysRemaining ? "metering paused" : "period closed"}</span></div>
    <div class="muted">Metered through ${esc(c.throughDate)} · ${c.daysRemaining} days left</div>
    <div class="meter" title="So far / projected / budget">
      <span class="range" style="left:${pct(c.lowCents)};width:calc(${pct(c.highCents)} - ${pct(c.lowCents)})"></span>
      <span class="sofar" style="width:${pct(c.toDateCents)}"></span>
      ${c.budgetCents !== null ? `<span class="budget" style="left:${pct(c.budgetCents)}"></span>` : ""}
      <span class="proj" style="left:${pct(c.projectedCents)}"></span>
    </div>
    <table>
      <tr><td>Charges so far</td><td>${money(c.toDateCents)}</td></tr>
      <tr><td>Projected month-end</td><td><b class="${over ? "over" : ""}">${money(c.projectedCents)}</b></td></tr>
      <tr><td class="muted">Range (7-day low–high)</td><td class="muted">${money(c.lowCents)} – ${money(c.highCents)}</td></tr>
      <tr><td>Budget</td><td>${c.budgetCents === null ? '<span class="muted">not set</span>' : money(c.budgetCents)}</td></tr>
    </table>
    ${c.alerts.length ? `<div class="muted" style="margin-top:6px">Alerts sent: ${c.alerts.map((a) => esc(a.kind.replace(/_/g, " "))).join(", ")}</div>` : ""}
    ${c.daysRemaining ? `<button class="ghost small" id="advance">Advance one day now</button>` : ""}
  </div>`;
}

function render(state) {
  renderMessages(state.messages);
  renderCurrent(state.current);
  renderInvoices(state.invoices, state.credits);
  renderDisputes(state.disputes, state.autoApproveLimitCents);
  const mem = [];
  if (state.memorySummary) mem.push(`<li class="summary">${esc(state.memorySummary)}</li>`);
  for (const m of state.memory) mem.push(`<li>${esc(m)}</li>`);
  $("memory").innerHTML = mem.length ? mem.join("") : '<li class="muted">Nothing yet. Memory is built from the whole conversation. Try telling the copilot about yourself ("I\'m the finance admin, keep it brief").</li>';
  const total = state.llm.calls + state.llm.avoided;
  $("llmstats").textContent = total ? `LLM calls: ${state.llm.calls} · handled without the LLM: ${state.llm.avoided} (${Math.round((state.llm.avoided / total) * 100)}%)` : "";
  $("audit").innerHTML = state.audit.map((a) => `<li><span class="muted">${new Date(a.ts).toLocaleTimeString()}</span> <b>${esc(a.event)}</b> <span class="muted">by ${esc(a.actor)}</span><br>${esc(a.detail)}</li>`).join("");
  schedulePoll(state.disputes.some((d) => ["investigating", "pending_approval"].includes(d.status)));
}

async function api(path, body) {
  const res = await fetch(path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ accountId, ...body }) } : undefined);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}
const refresh = async () => render(await api(`/api/state?accountId=${accountId}`));

// Live updates: subscribe to this account's Agent over WebSocket (Agents SDK).
// The Agent broadcasts {type: "cf_agent_state", state} every time it calls setState(),
// e.g. as each Workflow step finishes. If the socket drops we fall back to polling.
let socketLive = false;
function connectAgent(attempt = 0) {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(`${proto}://${location.host}/agents/billing-account/${accountId}`);
  ws.onopen = () => { socketLive = true; attempt = 0; };
  ws.onmessage = (e) => {
    try {
      const msg = JSON.parse(e.data);
      if (msg.type === "cf_agent_state" && msg.state && !busy) render(msg.state);
    } catch {}
  };
  ws.onclose = () => { socketLive = false; setTimeout(() => connectAgent(attempt + 1), Math.min(10000, 1000 * 2 ** attempt)); };
}

let pollTimer = null;
function schedulePoll(active) {
  clearTimeout(pollTimer);
  if (active && !socketLive) pollTimer = setTimeout(() => refresh().catch(console.error), 2500);
}

let busy = false;
async function send(text) {
  text = text.trim();
  if (!text || busy) return;
  busy = true; $("send").disabled = true; $("input").value = "";
  addBubble("user", text); renderedMessages++;
  const typing = addBubble("assistant", "Checking your billing records…", "typing");
  try {
    await api("/api/chat", { message: text });
    typing.remove();
    await refresh();
  } catch (e) {
    typing.textContent = "Sorry, something went wrong: " + e.message;
  } finally {
    busy = false; $("send").disabled = false; $("input").focus();
  }
}

$("form").addEventListener("submit", (e) => { e.preventDefault(); send($("input").value); });
$("chips").addEventListener("click", (e) => { if (e.target.tagName === "BUTTON") send(e.target.textContent); });
$("disputes").addEventListener("click", async (e) => {
  const b = e.target.closest("[data-decide]");
  if (!b) return;
  b.parentElement.querySelectorAll("button").forEach((x) => (x.disabled = true));
  try {
    await api(`/api/disputes/${b.dataset.decide}/decision`, { approved: b.dataset.approved === "true", reviewer: "demo-reviewer" });
  } catch (err) { alert(err.message); }
  refresh();
});
$("current").addEventListener("click", async (e) => {
  if (e.target.id !== "advance") return;
  e.target.disabled = true;
  try { render(await api("/api/advance", {})); } catch (err) { alert(err.message); }
});
$("reset").addEventListener("click", async () => {
  if (!confirm("Reset this demo account? Chat, memory, disputes and credits will be cleared.")) return;
  $("log").innerHTML = ""; renderedMessages = 0;
  render(await api("/api/reset", {}));
});

// Voice input via the browser's Web Speech API (Chrome, Edge, Safari).
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
if (!SR) $("mic").style.display = "none";
else {
  const rec = new SR(); rec.lang = "en-US"; rec.interimResults = true;
  rec.onresult = (e) => {
    const t = [...e.results].map((r) => r[0].transcript).join("");
    $("input").value = t;
    if (e.results[e.results.length - 1].isFinal) send(t);
  };
  rec.onend = () => $("mic").classList.remove("listening");
  $("mic").addEventListener("click", () => { $("mic").classList.add("listening"); rec.start(); });
}

refresh().catch((e) => addBubble("assistant", "Could not load your account: " + e.message));
connectAgent();
