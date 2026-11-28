/** Thin wrappers around Workers AI (Llama 3.3 70B). */

export const MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

export type ChatMessage = { role: "system" | "user" | "assistant"; content: string };

/** Every LLM call gets a deadline. Workers AI JSON mode can stall on inputs that don't fit the schema. */
export const ROUTER_TIMEOUT_MS = 12_000;
export const ANSWER_TIMEOUT_MS = 30_000;

export class LlmTimeoutError extends Error {}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    p,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new LlmTimeoutError(`LLM call exceeded ${ms}ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

export async function generateText(ai: Ai, messages: ChatMessage[], maxTokens = 700): Promise<string> {
  const out = (await withTimeout(ai.run(MODEL as any, { messages, max_tokens: maxTokens, temperature: 0.2 } as any), ANSWER_TIMEOUT_MS)) as { response?: unknown };
  return typeof out.response === "string" ? out.response.trim() : JSON.stringify(out.response ?? "");
}

/**
 * Ask the model for JSON matching a schema. Uses Workers AI JSON mode, and
 * falls back to parsing the first {...} block if the model returns text.
 */
export async function generateJson<T>(ai: Ai, messages: ChatMessage[], schema: object, fallback: T): Promise<T> {
  try {
    const out = (await withTimeout(
      ai.run(MODEL as any, {
        messages,
        max_tokens: 400,
        temperature: 0,
        response_format: { type: "json_schema", json_schema: schema },
      } as any),
      ROUTER_TIMEOUT_MS,
    )) as { response?: unknown };
    const r = out.response;
    if (r && typeof r === "object") return r as T;
    if (typeof r === "string") {
      const match = r.match(/\{[\s\S]*\}/);
      if (match) return JSON.parse(match[0]) as T;
    }
  } catch (err) {
    console.error("generateJson failed", err);
  }
  return fallback;
}
