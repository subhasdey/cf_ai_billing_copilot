/** Thin wrappers around Workers AI (Llama 3.3 70B). */

export const MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

export type ChatMessage = { role: "system" | "user" | "assistant"; content: string };

export async function generateText(ai: Ai, messages: ChatMessage[], maxTokens = 700): Promise<string> {
  const out = (await ai.run(MODEL as any, { messages, max_tokens: maxTokens, temperature: 0.2 } as any)) as { response?: unknown };
  return typeof out.response === "string" ? out.response.trim() : JSON.stringify(out.response ?? "");
}

/**
 * Ask the model for JSON matching a schema. Uses Workers AI JSON mode, and
 * falls back to parsing the first {...} block if the model returns text.
 */
export async function generateJson<T>(ai: Ai, messages: ChatMessage[], schema: object, fallback: T): Promise<T> {
  try {
    const out = (await ai.run(MODEL as any, {
      messages,
      max_tokens: 400,
      temperature: 0,
      response_format: { type: "json_schema", json_schema: schema },
    } as any)) as { response?: unknown };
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
