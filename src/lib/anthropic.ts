// Minimal Claude Messages API client with a tool loop (no SDK dependency). Key: env ANTHROPIC_API_KEY.
export type Tool = {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  run: (input: any) => Promise<string>;
};
export type Msg = { role: "user" | "assistant"; content: any };

const MODEL = () => process.env.OPS_LEAD_MODEL?.trim() || "claude-sonnet-5-5";

async function call(system: string, messages: Msg[], tools: Tool[]) {
  const key = process.env.ANTHROPIC_API_KEY?.trim();
  if (!key) throw new Error("ANTHROPIC_API_KEY is not set on Railway");
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({
      model: MODEL(), max_tokens: 2500, system, messages,
      tools: tools.map(({ name, description, input_schema }) => ({ name, description, input_schema })),
    }),
  });
  const j: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`claude ${res.status}: ${j?.error?.message ?? JSON.stringify(j).slice(0, 300)}`);
  return j;
}

/** Runs the model until it stops calling tools. Returns the final text and how many tool calls it made. */
export async function runAgent(system: string, history: Msg[], tools: Tool[], maxSteps = 10) {
  const messages = [...history];
  let calls = 0;
  for (let step = 0; step < maxSteps; step++) {
    const r = await call(system, messages, tools);
    messages.push({ role: "assistant", content: r.content });
    const uses = (r.content ?? []).filter((b: any) => b.type === "tool_use");
    if (r.stop_reason !== "tool_use" || !uses.length) {
      const text = (r.content ?? []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n").trim();
      return { text: text || "(no answer)", calls };
    }
    const results = [];
    for (const u of uses) {
      calls++;
      const tool = tools.find((t) => t.name === u.name);
      let out: string;
      try { out = tool ? await tool.run(u.input) : `unknown tool ${u.name}`; }
      catch (e: any) { out = `ERROR: ${e?.message ?? e}`; }
      results.push({ type: "tool_result", tool_use_id: u.id, content: out.slice(0, 30_000) });
    }
    messages.push({ role: "user", content: results });
  }
  return { text: "I ran out of steps before finishing — ask a narrower question.", calls };
}
