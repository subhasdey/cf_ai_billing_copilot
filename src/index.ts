/**
 * Worker entrypoint: serves the chat UI (static assets) and a small JSON API.
 *
 *   GET  /api/state?accountId=...           account snapshot for the side panel
 *   POST /api/chat                          { accountId, message }
 *   POST /api/disputes/:id/decision         { accountId, approved, reviewer, note }
 *   POST /api/reset                         { accountId }
 *   POST /api/advance                       { accountId }  ingest the next metering day now
 *   WS   /agents/billing-account/:accountId live state stream (Agents SDK)
 */
import { getAgentByName, routeAgentRequest } from "agents";

export { BillingAccount } from "./account";
export { DisputeWorkflow } from "./workflow";

const ACCOUNT_ID = /^acct_[a-z0-9]{6,24}$/;

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

function account(env: Env, accountId: string) {
  return getAgentByName(env.BILLING_ACCOUNT, accountId);
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/agents/")) {
      const name = url.pathname.split("/")[3] ?? "";
      if (!ACCOUNT_ID.test(name)) return json({ error: "invalid accountId" }, 400);
      return (await routeAgentRequest(request, env)) ?? json({ error: "not found" }, 404);
    }
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);

    try {
      if (request.method === "GET" && url.pathname === "/api/state") {
        const accountId = url.searchParams.get("accountId") ?? "";
        if (!ACCOUNT_ID.test(accountId)) return json({ error: "invalid accountId" }, 400);
        const state = await (await account(env, accountId)).getState(accountId);
        // Attach live workflow status for disputes that are still in flight.
        const disputes = await Promise.all(
          state.disputes.map(async (d) => {
            if (!["investigating", "pending_approval"].includes(d.status)) return d;
            try {
              const s = await (await env.DISPUTE_WORKFLOW.get(d.workflowId)).status();
              return { ...d, workflowStatus: s.status };
            } catch {
              return d;
            }
          }),
        );
        return json({ ...state, disputes });
      }

      if (request.method !== "POST") return json({ error: "not found" }, 404);
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const accountId = String(body.accountId ?? "");
      if (!ACCOUNT_ID.test(accountId)) return json({ error: "invalid accountId" }, 400);

      if (url.pathname === "/api/chat") {
        const message = String(body.message ?? "").trim();
        if (!message) return json({ error: "message is required" }, 400);
        return json(await (await account(env, accountId)).chat(accountId, message));
      }

      if (url.pathname === "/api/advance") {
        return json(await (await account(env, accountId)).advanceDay(accountId));
      }

      if (url.pathname === "/api/reset") {
        return json(await (await account(env, accountId)).reset(accountId));
      }

      const decision = url.pathname.match(/^\/api\/disputes\/(dsp_[a-z0-9]+)\/decision$/);
      if (decision) {
        const approved = body.approved === true;
        const reviewer = `finance:${String(body.reviewer ?? "reviewer").replace(/[^\w .@-]/g, "").slice(0, 40) || "reviewer"}`;
        const note = String(body.note ?? "").slice(0, 300);
        const res = await (await account(env, accountId)).recordDecision(decision[1], approved, reviewer, note);
        if (!res.ok) return json({ error: res.error }, 409);
        const instance = await env.DISPUTE_WORKFLOW.get(res.workflowId);
        await instance.sendEvent({ type: "finance-decision", payload: { approved, reviewer, note } });
        return json({ ok: true });
      }

      return json({ error: "not found" }, 404);
    } catch (err) {
      console.error(err);
      return json({ error: err instanceof Error ? err.message : "internal error" }, 500);
    }
  },
} satisfies ExportedHandler<Env>;
