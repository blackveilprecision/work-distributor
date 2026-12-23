import type { TurnEnd } from "./types";

// A turn's outcome from its final line: claude's "result", or pi's last "turn_end". The agent reads it at the turn's end;
// the coordinator reads the stored event when it stops a stalled turn.
export function parseResult(raw: string): TurnEnd["result"] {
  try {
    const j = JSON.parse(raw);
    if (j.type === "turn_end") {   // pi: the final message of a turn; failures usually exit non-zero instead
      const m = j.message ?? {}, content = Array.isArray(m.content) ? m.content : [];
      const text = content.map((c: any) => (typeof c?.text === "string" ? c.text : "")).join("\n").trim();
      const stop = typeof m.stopReason === "string" ? m.stopReason : null;
      return {
        isError: stop !== null && !["stop", "toolUse", "endTurn"].includes(stop),
        text: text || null, totalCostUsd: Number(m.usage?.cost?.total) || 0, durationMs: Number(m.durationMs) || 0,
      };
    }
    return { isError: j.is_error === true, text: typeof j.result === "string" ? j.result : null, totalCostUsd: Number(j.total_cost_usd) || 0, durationMs: Number(j.duration_ms) || 0 };
  } catch { return null; }
}

// codex exec --json, over the whole output: the last message marked final, else an unmarked one that nothing marked follows, ended by
// turn.completed or turn.failed. Its cost is unknown (tokens only). result null: it ended without either.
export function parseCodex(out: string): { threadId: string | null; result: TurnEnd["result"] } {
  let threadId: string | null = null, final: string | null = null, last: string | null = null, end: { error: string | null } | null = null;
  for (const line of out.split("\n")) {
    let j: any;
    try { j = JSON.parse(line); } catch { continue; }
    if (j?.type === "thread.started") threadId = j.thread_id;
    else if (j?.type === "turn.started") final = last = end = null;
    else if (j?.type === "item.completed" && j.item?.type === "agent_message") { last = j.item.phase ? null : j.item.text; if (j.item.phase === "final_answer") final = j.item.text; }
    else if (j?.type === "turn.completed") end = { error: null };
    else if (j?.type === "turn.failed") end = { error: String(j.error?.message ?? "codex turn failed") };
  }
  return { threadId, result: end && { isError: end.error !== null, text: end.error ?? final ?? last, totalCostUsd: 0, durationMs: 0 } };
}

// claude's error text when an account's usage limit stopped it ("Claude AI usage limit reached", "You've hit your limit",
// "You're out of usage credits").
export const USAGE_LIMIT = /usage limit|limit reached|hit your .*limit|out of usage credits/i;
