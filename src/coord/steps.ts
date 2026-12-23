// What a running turn is doing, read from the stream-json events the agent sends: one short line per step.
import type { Step, Steps } from "../shared/types";
import type { Db } from "./db";

const one = (s: string, n = 140) => { const l = s.replace(/\s+/g, " ").trim(); return l.length > n ? l.slice(0, n - 1) + "…" : l; };
const INPUT_KEYS = ["command", "file_path", "path", "pattern", "url", "query", "description", "prompt"];

function toolText(name: string, input: any): string {
  const k = INPUT_KEYS.find((k) => typeof input?.[k] === "string");
  return one(`${name}: ${k ? input[k] : JSON.stringify(input ?? {})}`);
}

// A string field of a cut line, read where it stands; a value the cut ends inside is taken as far as it goes.
const field = (raw: string, k: string): string | undefined => {
  const m = new RegExp(`"${k}":"((?:[^"\\\\]|\\\\.){0,300})`).exec(raw);
  if (!m) return undefined;
  for (let v = m[1]; ; v = v.slice(0, -1)) try { return JSON.parse(`"${v}"`); } catch { if (!v) return undefined; }
};

// Lines over 8000 chars arrive cut, so they are not JSON; a tool call's name, and its first input (a Write's file_path), is
// still at the front, and so are the fields of a task_progress or task_notification (a Workflow's can run to 20 KB).
export function summarize(raw: string): string[] {
  let e: any;
  try { e = JSON.parse(raw); } catch {
    const sub = /"type":"system"/.test(raw) && /"subtype":"(task_progress|task_notification)"/.exec(raw)?.[1];
    if (sub) e = { type: "system", subtype: sub, description: field(raw, "description"), summary: field(raw, "summary"), status: field(raw, "status") };
    else if (/^\{"type":"item\.started".{0,200}"type":"command_execution"/.test(raw)) return [one(`Bash: ${field(raw, "command") ?? "…"}`)];
    else {
      const m = /"type":"tool_use","id":"[^"]*","name":"([^"]+)","input":\{(?:"(\w+)":"((?:[^"\\]|\\.){0,300})")?/.exec(raw);
      if (!m) return [];
      return [m[2] && INPUT_KEYS.includes(m[2]) ? one(`${m[1]}: ${JSON.parse(`"${m[3]}"`)}`) : `${m[1]}: …`];
    }
  }
  if (e.type === "output") return e.text?.trim() ? [one(e.text, 300)] : [];   // a command job's output
  // codex events: items start and complete; a command's output comes with its completion.
  if (e.type === "item.started" || e.type === "item.completed") {
    const i = e.item ?? {}, done = e.type === "item.completed";
    if (i.type === "command_execution")
      return [done ? one(`↳ ${i.exit_code ? `exit ${i.exit_code}: ` : ""}${i.aggregated_output || "(no output)"}`, 120) : one(`Bash: ${i.command}`)];
    if (i.type === "agent_message") return done && i.text?.trim() ? [one(i.text)] : [];
    return ["reasoning", "error"].includes(i.type) ? [] : [`tool: ${i.tool ?? i.type}`];
  }
  if (e.type === "thread.started") return ["session started"];
  if (e.type === "turn.completed") return ["done"];
  if (e.type === "turn.failed") return [one(`done (error): ${e.error?.message ?? ""}`)];
  const content = Array.isArray(e?.message?.content) ? e.message.content : [];
  if (e.type === "assistant") return content.flatMap((c: any) =>
    c.type === "tool_use" ? [toolText(c.name, c.input)] : c.type === "text" && c.text?.trim() ? [one(c.text)] : []);
  if (e.type === "user") return content.flatMap((c: any) => {
    if (c.type !== "tool_result") return [];
    const t = typeof c.content === "string" ? c.content : Array.isArray(c.content) ? c.content.map((x: any) => x?.text ?? "").join(" ") : "";
    return [one(`↳ ${c.is_error ? "error: " : ""}${t || "(no output)"}`, 120)];
  });
  if (e.type === "result") return [one(`done${e.is_error ? " (error)" : ""}: ${e.result ?? ""}`)];
  if (e.type === "system" && e.subtype === "init") return ["session started"];
  // A Workflow run or background task reports here, not in assistant messages: a turn waiting on a workflow says nothing else.
  if (e.type === "system" && e.subtype === "task_progress" && e.description) return [one(`▸ ${e.description}${e.summary ? `: ${e.summary}` : ""}`)];
  if (e.type === "system" && e.subtype === "task_notification") return [one(`↳ task ${e.status ?? "ended"}: ${e.summary ?? ""}`, 120)];
  // pi events: a tool call starting (args arrive separately, so the name only), a tool finishing with its result,
  // the final message of a step, and the turn's final message.
  if (e.type === "toolcall_start") return [`${typeof e.toolName === "string" ? e.toolName : "tool"}: …`];
  if (e.type === "tool_execution_end") {
    const t = Array.isArray(e.result?.content) ? e.result.content.map((x: any) => x?.text ?? "").join(" ") : "";
    return [one(`↳ ${e.isError ? "error: " : ""}${t || "(no output)"}`, 120)];
  }
  if (e.type === "message_end" && e.message?.role === "assistant")
    return content.flatMap((c: any) => (typeof c?.text === "string" && c.text.trim() ? [one(c.text)] : []));
  if (e.type === "turn_end") {
    const text = content.map((c: any) => (typeof c?.text === "string" ? c.text : "")).join(" ").trim();
    const stop = e.message?.stopReason;
    const bad = stop && !["stop", "toolUse", "endTurn"].includes(stop) ? ` (${stop})` : "";
    return [one(`done${bad}: ${text}`)];
  }
  return [];
}

interface Row { offset: number; next_offset: number; line: string; at: number | null }

// The newest steps first are found by reading event rows backwards until enough are found.
export function steps(db: Db, thread: string, turn: number, o: { n?: number; after?: number; results?: boolean } = {}): { steps: Step[]; next: number } {
  const n = o.n ?? 20, after = o.after ?? 0, out: Step[] = [];
  let next = after, before = Number.MAX_SAFE_INTEGER;
  for (;;) {
    const rows = db.all<Row>(`SELECT "offset", next_offset, line, at FROM events WHERE thread=? AND turn=? AND "offset">=? AND "offset"<? ORDER BY "offset" DESC LIMIT 50`,
      thread, turn, after, before);
    if (!rows.length) break;
    next = Math.max(next, rows[0].next_offset);
    for (const r of rows) {
      const got = (JSON.parse(r.line) as string[]).flatMap(summarize).filter((t) => o.results !== false || !t.startsWith("↳"))
        .filter((t, i, a) => t !== (a[i + 1] ?? out[0]?.text));   // a workflow repeats its progress line hundreds of times
      out.unshift(...got.map((text) => ({ at: r.at ?? 0, text })));
    }
    if (out.length >= n) break;
    before = rows[rows.length - 1].offset;
  }
  return { steps: out.slice(-n), next };
}

export function latestTurn(db: Db, thread: string): { n: number; ended: number | null } | null {
  return db.get<{ n: number; ended: number | null }>("SELECT n, ended FROM turns WHERE thread=? ORDER BY n DESC LIMIT 1", thread);
}

export function threadSteps(db: Db, thread: string, q: { turn?: number; n?: number; after?: number }): Steps | null {
  const last = latestTurn(db, thread);
  if (!last) return null;
  const turn = q.turn ?? last.n, ended = db.get<{ ended: number | null }>("SELECT ended FROM turns WHERE thread=? AND n=?", thread, turn);
  if (!ended) return null;
  return { thread, turn, running: ended.ended === null, ...steps(db, thread, turn, { n: q.n, after: q.after }) };
}
