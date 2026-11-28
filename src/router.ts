/** Intent routing: deterministic rules first; the LLM router handles whatever they do not match. */

export const INTENTS = ["explain_bill", "open_dispute", "dispute_status", "forecast", "compare_plans", "set_budget", "other"] as const;
export type Intent = (typeof INTENTS)[number];

/**
 * Deterministic routing for unambiguous requests. Returns null when the message
 * needs the LLM router. Order matters: status before dispute, budget before forecast.
 */
export function routeByRules(text: string): { intent: Intent; amountDollars?: number } | null {
  const t = text.toLowerCase();
  const amount = t.match(/\$\s?(\d[\d,]*(?:\.\d+)?)/)?.[1];
  if (/\b(dispute|credit|refund)s?\b/.test(t) && /\b(status|update|progress|happen(ed|ing)?|where)\b/.test(t)) return { intent: "dispute_status" };
  const askingAdvice = /^\s*(should|can|could|would|do|is it worth)\b.{0,15}\b(i|we)\b/.test(t);
  if (!askingAdvice && /\b(open|file|raise|start|submit|create)\b.{0,30}\bdispute\b|\bdispute (this|it|that|the|my)\b|\b(double[- ]?(charged|billed)|charged twice|billed twice|overcharged)\b/.test(t)) return { intent: "open_dispute" };
  if (/\b(budget|alert me|notify me|warn me|spending limit|spend limit)\b/.test(t) && amount) return { intent: "set_budget", amountDollars: Number(amount.replace(/,/g, "")) };
  if (/\b(enterprise|switch plans?|change plans?|cheaper plan|upgrade|downgrade)\b|\bplan\b.{0,20}\bcheaper\b/.test(t)) return { intent: "compare_plans" };
  if (/\b(forecast|projected?|projection|month[- ]to[- ]date|this month|end of (the )?month)\b|\bnovember\b.{0,30}\b(cost|be|total|look)\b|\bwill\b.{0,30}\bcost\b/.test(t)) return { intent: "forecast" };
  // Telling us about themselves (no question): acknowledge, don't re-explain the bill.
  if (SELF_DISCLOSURE.test(text) && !/\?/.test(t) && !/\b(why|what|how|explain|break ?down|show me|tell me)\b/.test(t)) return { intent: "other" };
  return null;
}

/** Signals that the user said something about themselves worth remembering now. */
export const SELF_DISCLOSURE = /\b(i'?m|i am|my (role|team|company|job)|we are|we're|our (team|company)|i prefer|please (keep|be)|keep (it|answers)|call me|i work|i manage|i run)\b/i;
