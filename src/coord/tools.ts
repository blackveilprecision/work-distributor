// The MCP tools live here, not in `wd mcp`: that process runs as long as its Claude session, so tools defined in the
// coordinator change with a coordinator restart. Each tool maps onto a caller API route.
import { EFFORTS, RUNNERS, type QueueView, type ThreadView } from "../shared/types";
import { HttpError } from "./scheduler";

const str = { type: "string" };
const tool = (name: string, description: string, props: Record<string, unknown> = {}, required: string[] = []) =>
  ({ name, description, inputSchema: { type: "object" as const, properties: props, required } });

export const TOOLS = [
  tool("wd_submit", "WD chooses placement. Omit requires unless a capability is essential. Do not request host names. Queue a thread on some host: a Claude Code session; with runner \"pi\" a pi session (models like \"deepseek/deepseek-flash\" or \"anthropic/claude-sonnet-5-5:high\"), \"codex\" a Codex session, \"command\" the prompt run with bash and no model (memory defaults to auto, auto:name groups comparable commands, a size like \"16G\" fixes the reservation and cap; explain fixed overrides with memoryReason, memoryBurst requests extra spare Linux headroom for auto; maxTime as \"2h\"). verdict (claude, codex): the answer is {verdict, commit, findings}; once, no push. effort: low to max (claude --effort, pi --thinking; default the host's settings). billing: session (default, the stored subscription login) or api (the host's envFile keys). Returns {id, position} at once; the report arrives on its own when it ends.", {
    repo: str, prompt: str, ref: str, model: str, effort: { enum: [...EFFORTS] }, branch: str, tag: str, requires: { type: "array", items: str },
    runner: { enum: [...RUNNERS] }, verdict: { type: "boolean" }, memory: str, memoryReason: str, memoryBurst: str, maxTime: str, billing: { enum: ["api", "session"] }, size: { enum: ["small", "heavy"] }, priority: { type: "boolean" }, ttlHours: { type: "number" },
    maxLoad: { type: "number", description: "start only on a host whose 1-minute load average is at most this" },
    once: { type: "boolean", description: "one turn and no more: no sends, no resume after a lost host" },
    noPush: { type: "boolean", description: "nothing it commits leaves its host" },
    holdMemory: { type: "boolean", description: "keep its whole memory estimate reserved until the turn ends" },
  }, ["repo", "prompt"]),
  tool("wd_send", "Send a message to a thread, also to a failed, stalled or lost one whose worktree is still there. A running Claude turn gets it after its current tool call (state delivered); otherwise (Codex or pi, or a Claude turn that cannot take it) it queues a follow-up turn that starts when the current turn ends (state queued). A thread that runs once (once, a command, a verdict) takes none. now: stop the running turn (and its background work) and start this follow-up at once, in the same session.", { thread: str, text: str, now: { type: "boolean" } }, ["thread", "text"]),
  tool("wd_cancel", "Cancel a thread.", { thread: str }, ["thread"]),
  tool("wd_release", "Free a thread's worktree (a pushed branch stays). Refused (409) for a queued or running thread: cancel it first.", { thread: str }, ["thread"]),
  tool("wd_status", "State of one thread, or a one-line summary of this caller's newest 50 threads when no thread is given. Not needed to get results. full: the whole last message, which reports cut at 16000 chars.", { thread: str, full: { type: "boolean" } }),
  tool("wd_priority", "Give a thread priority, or take it away with priority false: a queued one starts first, a running one is paused last on an overloaded host. Its queued follow-ups stay with it.", { thread: str, priority: { type: "boolean" } }, ["thread"]),
  tool("wd_hosts", "List hosts and their headroom."),
  tool("wd_queue", "Why queued threads and follow-ups have not started: each host's first failing check (memory, held for another thread, cpu pressure or load, paused turns, usage-limit hold), and the usage-limit holds in force. Each host also lists its running threads with their latest step, the cheap check-in on a long turn."),
  tool("wd_inbox", "Unacknowledged reports (backup for channel delivery)."),
  tool("wd_ack", "Acknowledge a report by id.", { id: { type: "number" } }, ["id"]),
];

type Route = { method: string; path: string; body?: unknown; shape?: (v: any) => unknown };
const id = (v: unknown) => encodeURIComponent(String(v ?? ""));

// One line per thread, newest 50: the full views (prompt-sized messages, up to 500 threads) overflow a tool result.
const compact = (all: ThreadView[]) => ({
  threads: all.slice(0, 50).map((t) => ({ id: t.id, tag: t.tag, state: t.state, host: t.host, turns: t.turns, reason: t.reason?.slice(0, 200) ?? null })),
  more: Math.max(all.length - 50, 0), note: "wd_status with a thread id has the details",
});

export function toolRoute(name: string, a: any, caller: string): Route {
  const c = `?caller=${encodeURIComponent(caller)}`;
  switch (name) {
    case "wd_submit": return { method: "POST", path: "/threads", body: { ...a, caller } };
    case "wd_send": return { method: "POST", path: `/threads/${id(a.thread)}/send`, body: { text: a.text, now: a.now === true || undefined } };
    case "wd_cancel": return { method: "POST", path: `/threads/${id(a.thread)}/cancel` };
    case "wd_release": return { method: "POST", path: `/threads/${id(a.thread)}/release` };
    case "wd_status": return a.thread ? { method: "GET", path: `/threads/${id(a.thread)}${a.full ? "?full=1" : ""}` } : { method: "GET", path: `/threads${c}`, shape: compact };
    case "wd_priority": return { method: "POST", path: `/threads/${id(a.thread)}/priority`, body: { priority: a.priority !== false } };
    case "wd_hosts": return { method: "GET", path: "/hosts" };
    case "wd_queue": return { method: "GET", path: "/queue", shape: (q: QueueView) => ({ ...q, queued: q.queued.map(({ prompt, ...e }) => e) }) };
    case "wd_inbox": return { method: "GET", path: `/reports${c}` };
    case "wd_ack": return { method: "POST", path: `/reports/${id(a.id)}/ack` };
  }
  throw new HttpError(404, `unknown tool ${name}`);
}
