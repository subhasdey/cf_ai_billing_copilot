/**
 * DisputeWorkflow: a durable, step-by-step investigation of a billing dispute.
 *
 *   1. load the invoice and the raw metering records for its period
 *   2. reconcile: re-rate the period from deduplicated usage (deterministic)
 *   3. have Llama 3.3 draft a finance-review memo from the reconciliation
 *   4. apply credit policy:
 *        no overcharge            -> close, no credit
 *        overcharge <= limit      -> auto-approve
 *        overcharge  > limit      -> wait (up to 7 days) for a finance reviewer
 *   5. issue an idempotent credit note and notify the customer in chat
 *
 * Each step is checkpointed by Workflows, so a crash or retry resumes from the
 * last completed step instead of re-running side effects.
 */
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { getAgentByName } from "agents";
import { formatCents, reconcileInvoice } from "./billing";
import { generateText } from "./llm";

export interface DisputeParams {
  accountId: string;
  disputeId: string;
}

export interface FinanceDecision {
  approved: boolean;
  reviewer: string;
  note?: string;
}

export class DisputeWorkflow extends WorkflowEntrypoint<Env, DisputeParams> {
  async run(event: WorkflowEvent<DisputeParams>, step: WorkflowStep) {
    const { accountId, disputeId } = event.payload;
    const account = () => getAgentByName(this.env.BILLING_ACCOUNT, accountId);

    const inputs = await step.do("load invoice and raw usage", async () => (await account()).getDisputeInputs(disputeId));

    const recon = await step.do("reconcile invoice against metering", async () => {
      const r = reconcileInvoice(inputs.invoice, inputs.usage);
      await (await account()).updateDispute(disputeId, { reconciliation: r }, {
        actor: "workflow",
        event: "dispute.reconciled",
        detail: `Billed ${formatCents(r.billedTotalCents)}, expected ${formatCents(r.expectedTotalCents)}, difference ${formatCents(r.overchargeCents)}; ${r.duplicateRecords.length} duplicate usage batch(es)`,
      });
      return r;
    });

    await step.do("draft finance memo", { retries: { limit: 3, delay: "5 seconds", backoff: "exponential" }, timeout: "2 minutes" }, async () => {
      const facts = [
        `Customer reason: ${inputs.dispute.reason}`,
        `Invoice ${recon.invoiceId} (${recon.period}) billed ${formatCents(recon.billedTotalCents)}; re-rated from deduplicated metering it should be ${formatCents(recon.expectedTotalCents)}.`,
        `Difference: ${formatCents(recon.overchargeCents)}.`,
        ...recon.discrepancies.map((d) => `Line "${d.description}": billed ${formatCents(d.billedCents)}, expected ${formatCents(d.expectedCents)}, delta ${formatCents(d.deltaCents)}.`),
        ...recon.duplicateRecords.map((u) => `Duplicate metering batch ${u.batchId}: meter ${u.meter}, date ${u.date}, quantity ${u.quantity.toLocaleString("en-US")}.`),
      ].join("\n");
      const memo = await generateText(this.env.AI, [
        {
          role: "system",
          content: "You write short internal memos for a billing finance reviewer. Use exactly three labelled sections: Finding, Likely root cause, Recommendation. Use only the numbers given. Under 120 words. No preamble.",
        },
        { role: "user", content: facts },
      ], 300);
      await (await account()).updateDispute(disputeId, { memo }, { actor: "workflow", event: "dispute.memo_drafted", detail: "AI analyst memo attached for reviewer" });
      return memo;
    });

    if (recon.overchargeCents <= 0) {
      await step.do("close with no error found", async () => {
        const resolution = `Re-rating ${recon.invoiceId} from raw metering matched the invoice exactly, so no billing error was found.`;
        await (await account()).updateDispute(disputeId, { status: "no_error_found", resolution }, { actor: "workflow", event: "dispute.closed", detail: resolution });
        await (await account()).postAssistantMessage(`Update on dispute **${disputeId}**: ${resolution} The charges reflect real usage. Happy to break down any line for you.`);
      });
      return { outcome: "no_error_found" };
    }

    const limit = Number(this.env.AUTO_APPROVE_LIMIT_CENTS ?? "5000");
    let approvedBy = `policy:auto-approve (<= ${formatCents(limit)})`;

    if (recon.overchargeCents > limit) {
      await step.do("request finance approval", async () => {
        await (await account()).updateDispute(disputeId, { status: "pending_approval" }, {
          actor: "workflow",
          event: "dispute.approval_requested",
          detail: `Credit of ${formatCents(recon.overchargeCents)} exceeds the ${formatCents(limit)} auto-approve limit`,
        });
      });

      let decision: FinanceDecision;
      try {
        const ev = await step.waitForEvent<FinanceDecision>("wait for finance decision", { type: "finance-decision", timeout: "7 days" });
        decision = ev.payload;
      } catch {
        await step.do("close: approval timed out", async () => {
          const resolution = "No finance decision within 7 days; escalated to the billing operations queue.";
          await (await account()).updateDispute(disputeId, { status: "expired", resolution }, { actor: "workflow", event: "dispute.expired", detail: resolution });
        });
        return { outcome: "expired" };
      }

      if (!decision.approved) {
        await step.do("close: rejected by finance", async () => {
          const resolution = `Finance reviewer ${decision.reviewer} declined the credit${decision.note ? `: ${decision.note}` : "."}`;
          await (await account()).updateDispute(disputeId, { status: "rejected", resolution }, { actor: decision.reviewer, event: "dispute.closed", detail: resolution });
          await (await account()).postAssistantMessage(`Update on dispute **${disputeId}**: after review, no credit was issued. ${resolution} Reply here if you'd like to add more detail.`);
        });
        return { outcome: "rejected" };
      }
      approvedBy = decision.reviewer;
    }

    const credit = await step.do("issue credit note", async () => (await account()).applyCredit(disputeId, recon.overchargeCents, approvedBy));

    await step.do("notify customer", async () => {
      const dup = recon.duplicateRecords[0];
      const cause = dup ? ` Our metering pipeline ingested the ${dup.date} batch (${dup.batchId}) twice, so that usage was billed twice.` : "";
      await (await account()).postAssistantMessage(
        `Good news on dispute **${disputeId}**: we confirmed an overcharge of **${formatCents(credit.amountCents)}** on ${recon.invoiceId}.${cause} Credit note **${credit.creditId}** has been applied to your account. Sorry about that.`,
      );
    });

    return { outcome: "credited", creditCents: credit.amountCents };
  }
}
