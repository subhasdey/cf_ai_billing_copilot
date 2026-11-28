/**
 * Numeric grounding guardrail.
 *
 * The answer prompt tells the model to use only numbers from FACTS, but a
 * prompt is a request, not a control. This checks it: every amount, quantity
 * and percentage in a reply must appear in the grounding text (FACTS, the
 * action note, memory, or the user's own message). Replies that fail are
 * regenerated once with feedback; if they fail again, the app falls back to
 * a deterministic answer. Pure and unit tested.
 */

const MULTIPLIERS: Record<string, number> = { thousand: 1e3, k: 1e3, million: 1e6, m: 1e6, billion: 1e9, bn: 1e9 };

/** Remove things that contain digits but are not quantities: ids, ISO dates, times. */
function stripNonQuantities(text: string): string {
  return text
    .replace(/\b[a-z]+_[a-z0-9_]+\b/gi, " ") // inv_2026_10, mtr_20261017, dsp_ab12, cn_ab12
    .replace(/\b\d{4}-\d{2}(-\d{2})?\b/g, " ") // 2026-10-17, 2026-10
    .replace(/\b\d{1,2}:\d{2}(:\d{2})?\b/g, " ");
}

export interface NumberMention {
  raw: string;
  value: number;
  /** Money and percentages are always checked; bare small integers (day numbers, counts) are not. */
  strict: boolean;
}

export function extractNumbers(text: string): NumberMention[] {
  const out: NumberMention[] = [];
  const re = /(\$)?(\d[\d,]*(?:\.\d+)?)(\s*(?:%|percent\b))?(?:\s*(thousand|million|billion|bn|k|m)\b)?/gi;
  for (const m of stripNonQuantities(text).matchAll(re)) {
    const [raw, dollar, num, pct, mult] = m;
    let value = Number(num.replace(/,/g, ""));
    if (!Number.isFinite(value)) continue;
    if (mult) value *= MULTIPLIERS[mult.toLowerCase()] ?? 1;
    const isYear = !dollar && !pct && !mult && value >= 1990 && value <= 2100 && !num.includes(",");
    if (isYear) continue;
    const strict = Boolean(dollar || pct || mult) || value >= 32 || num.includes(".");
    out.push({ raw: raw.trim(), value, strict });
  }
  return out;
}

export function groundingSet(...sources: string[]): number[] {
  return [...new Set(sources.flatMap((s) => extractNumbers(s).map((n) => n.value)))];
}

/** A reply number is grounded if it matches a source number, allowing display rounding (e.g. 6,200,000 → "6.2 million"). */
function isGrounded(n: NumberMention, allowed: number[]): boolean {
  return allowed.some((a) => {
    if (a === n.value) return true;
    if (a === 0) return false;
    const rel = Math.abs(a - n.value) / Math.abs(a);
    // Allow compact display ("6.2 million" for 6,200,000) only for large quantities, never for money.
    return !n.raw.includes("$") && Math.abs(a) >= 10_000 && rel < 0.005;
  });
}

export function checkGrounding(reply: string, ...sources: string[]): { ok: boolean; ungrounded: string[] } {
  const allowed = groundingSet(...sources);
  const ungrounded = extractNumbers(reply)
    .filter((n) => n.strict && !isGrounded(n, allowed))
    .map((n) => n.raw);
  return { ok: ungrounded.length === 0, ungrounded: [...new Set(ungrounded)] };
}
