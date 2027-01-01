// `wd <command>`: the CLI (a thin client of the coordinator's caller API), the installers and the daemons, as citty commands
// so that `wd <command> --help` explains each one.
import { appendFileSync } from "node:fs";
import { defineCommand, renderUsage, runCommand, type ArgsDef, type CommandDef, type ParsedArgs } from "citty";
import { ack, call, loadCfg, qs, reportText, type Cfg } from "./client.ts";
import { AUTO_MEMORY, MEMORY_HELP, type Effort, EFFORTS, type Freeze, type HostView, type QueueView, type Report, type Steps, type SubmitResponse, type ThreadView, type UsageView, type Runner, RUNNERS } from "../shared/types.ts";
import { VERSION } from "../shared/version.ts";

const json = (v: unknown) => console.log(JSON.stringify(v));
const ago = (t: number) => { const m = Math.round((Date.now() - t) / 60_000); return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${m % 60}m`; };
const clock = (t: number) => (t ? new Date(t).toTimeString().slice(0, 8) : "--:--:--");
export const stepLines = (r: Steps) => r.steps.map((s) => `${clock(s.at)}  ${s.text}`);

// citty keeps only the last value of a repeated flag and has no way to ask for all of them (unjs/citty#258; the `multiple`
// modifier in #259 was not merged), so the flags that may be repeated are read from the raw arguments.
const many = (raw: string[], flag: string) =>
  raw.flatMap((a, i) => (a === `--${flag}` && raw[i + 1] !== undefined ? [raw[i + 1]] : a.startsWith(`--${flag}=`) ? [a.slice(flag.length + 3)] : []));
const num = (s: unknown) => {
  if (typeof s !== "string" || s === "") return undefined;
  if (!Number.isFinite(Number(s))) throw new Error(`not a number: ${s}`);
  return Number(s);
};

const caller = {
  caller: { type: "string", valueHint: "name", description: "Inbox to use; default WD_CALLER, then client.json's caller, then <hostname>:<Claude Code project dir name, else cwd name>" },
} as const satisfies ArgsDef;
const cfgOf = (a: { caller?: string }): Cfg => { const c = loadCfg(); if (a.caller) c.caller = a.caller; return c; };
// Paused projects and a failing database copy come first in every status; on stderr where stdout is a list or JSON to parse.
const notices = async (c: Cfg, print: (s: string) => void) => { for (const n of (await call(c, "GET", "/notices").catch(() => [])) as string[]) print(n); };   // none from coordinators before 0.4.88
const thread = { id: { type: "positional", required: true, valueHint: "thread", description: "Thread id, as printed by submit or ls" } } as const satisfies ArgsDef;
// A command that is one API call, printing its answer as JSON.
const apiCmd = <A extends ArgsDef>(name: string, description: string, args: A, req: (a: ParsedArgs<A>) => Promise<[string, string, unknown?]> | [string, string, unknown?]) =>
  defineCommand({ meta: { name, description }, args: { ...args, ...caller }, async run({ args }) { const [m, path, body] = await req(args as ParsedArgs<A>); json(await call(cfgOf(args), m, path, body)); } });

// Follows the thread's latest turn until it ends; a follow-up turn that starts meanwhile is followed too.
async function tail(cfg: Cfg, id: string, v: { n?: string; turn?: string; follow?: boolean; json?: boolean }) {
  const get = (q: Record<string, string | number | undefined>): Promise<Steps> => call(cfg, "GET", `/threads/${id}/steps${qs(q)}`);
  let r = await get({ n: v.n ?? 20, turn: v.turn });
  if (v.json && !v.follow) return json(r);
  console.log(`-- ${id} turn ${r.turn}${r.running ? " (running)" : ""} --`);
  for (const l of stepLines(r)) console.log(l);
  while (v.follow && r.running) {
    await Bun.sleep(2000);
    const n = await get({ after: r.next, n: 500, turn: r.turn });
    for (const l of stepLines(n)) console.log(l);
    r = n;
    if (!r.running && !v.turn) {
      const latest = await get({ n: 1 });
      if (latest.turn !== r.turn) { r = await get({ turn: latest.turn, n: 500 }); console.log(`-- turn ${r.turn} --`); for (const l of stepLines(r)) console.log(l); }
    }
  }
  if (v.follow) console.log(`-- turn ${r.turn} ended --`);
}

export function queueText(q: QueueView): string {
  const out: string[] = [];
  out.push(...q.notices ?? []);
  if (q.freeze) out.push(freezeText(q.freeze));
  if (q.holdUntil) out.push(`usage-limit hold (host login) until ${new Date(q.holdUntil).toISOString()}`);
  for (const [a, at] of Object.entries(q.accountHolds ?? {})) out.push(`usage-limit hold on ${a === "@codex" ? "Codex login" : `account ${a}`} until ${new Date(at).toISOString()}`);
  out.push(`queued (${q.queued.length})`);
  for (const t of q.queued) out.push(`  ${[t.id, t.repo, t.tag ?? "-", t.caller, ago(t.since), t.priority ? "priority" : "", t.memorySource && `${t.estimateMb}MB ${t.memorySource} samples=${t.memorySamples}`, t.memoryReason && `override=${JSON.stringify(t.memoryReason)}`, t.expectedStartAt && `expected ${new Date(t.expectedStartAt).toISOString()}`, t.holds ? `holds ${t.holds}` : "", t.waiting ?? "starting"].filter(Boolean).join("  ")}`);
  if (q.followUps.length) out.push(`follow-ups (${q.followUps.length})`);
  for (const t of q.followUps) out.push(`  ${[t.id, t.host ?? "-", t.tag ?? "-", `${t.count} send${t.count > 1 ? "s" : ""}`, ago(t.since), t.holds && `holds ${t.holds}`, t.expectedStartAt && `expected ${new Date(t.expectedStartAt).toISOString()}`, t.waiting ?? "starting"].filter(Boolean).join("  ")}`);
  if (q.idle?.length) out.push(`idle (${q.idle.length})`);
  for (const t of q.idle ?? []) out.push(`  ${[t.id, t.host ?? "-", t.tag ?? "-", `${t.turns} turn${t.turns === 1 ? "" : "s"}`, ago(t.since)].join("  ")}`);
  if (q.silentCallers?.length) out.push(`callers not reading reports (${q.silentCallers.length})`);
  for (const c of q.silentCallers ?? []) out.push(`  ${c.caller}  ${c.unacked} unacked, oldest ${ago(Date.now() - c.oldestUnackedReportSec * 1000)}  ${c.listening ? "listening" : "nothing listening"}`);
  out.push("hosts");
  for (const h of q.hosts) {
    out.push(`  ${[h.name, h.state, runs(h), cpu(h), mem(h), h.reservedMb != null ? `WD current=${h.currentMb}MB outstanding=${h.reservedMb}MB` : "", disk(h), h.reason ?? ""].join("  ").trimEnd()}`);
    for (const t of h.threads) {
      out.push(`    ${[t.id, t.repo, t.tag ?? "-", t.caller, `turn ${t.turn}`, ago(t.startedAt), `cpu=${t.cpu}`, t.requestMb == null ? `mem=${t.memPeakMb}MB` : `current=${t.currentMb ?? "?"}MB peak=${t.memPeakMb}MB request=${t.requestMb}MB cap=${t.capMb}MB`, t.memoryReason && `override=${JSON.stringify(t.memoryReason)}`, t.paused ? "paused" : ""].filter(Boolean).join("  ")}`);
      if (t.activity) out.push(`      ${t.activity.at ? `${ago(t.activity.at)} ago` : "earlier"}: ${t.activity.text}`);
    }
  }
  return out.join("\n");
}

const runs = (h: HostView) => `${h.running}${h.maxThreads === null ? "" : `/${h.maxThreads}`}`;
// Cores requested by running turns (what placement counts), % of the cores busy, the load average, turns paused for
// CPU pressure, and the agent's single-core benchmark. Pressure itself is in `wd hosts --json`.
const cpu = (h: HostView) => `requested=${h.cpuRequested}/${h.cores}${h.cpuBusyPct !== null ? ` cpu=${h.cpuBusyPct}%` : ""} load=${h.load1.toFixed(1)}${h.paused ? ` paused=${h.paused}` : ""}${h.cpuScore ? ` speed=${h.cpuScore}` : ""}`;
const ends = (at?: number | null) => (at ? ` until ${clock(at)}` : "");
const freezeText = (f: Freeze) => `frozen since ${new Date(f.since).toISOString()}${ends(f.until)}, allowed: ${f.allow.join(",") || "none"}${f.note ? ` (${f.note})` : ""}`;
const offText = (h: HostView) => `off=${h.schedule!.off} ${h.schedule!.tz} margin=${h.schedule!.marginMin}m`;
const disk = (h: HostView) => h.diskFreeGb == null ? `disk=${h.diskFreePct}% free` : `disk=${h.diskFreeGb} GB (${h.diskFreePct}% free)`;
// Each expected account, with its state when it is not ok: accounts=x,y(held until 14:00:00),z(absent).
const accountsText = (h: HostView) => {
  const st = h.accountStates ?? h.accounts?.map((name) => ({ name, state: "ok" as const }));
  return st?.length ? `accounts=${st.map((a) => a.state === "ok" ? a.name : `${a.name}(${a.state}${a.until ? ` until ${clock(a.until)}` : ""})`).join(",")}` : "";
};
const mem = (h: HostView) => `mem=${h.memTotalMb - h.memAvailMb}/${h.memTotalMb}MB`;

// The hook must never block the user's prompt: any failure prints nothing and exits 0.
// At SessionStart it pins WD_CALLER for the session's Bash commands (CLAUDE_ENV_FILE), so a `wd submit` run after a
// `cd` files the thread under the same inbox the session's report stream listens to, not under the new directory's name.
async function hook(cfg: Cfg, event: string, after?: string): Promise<void> {
  try {
    const envFile = process.env.CLAUDE_ENV_FILE;
    if (event === "SessionStart" && envFile) appendFileSync(envFile, `export WD_CALLER='${cfg.caller.replace(/'/g, `'\\''`)}'\n`);
  } catch {}
  try {
    const reports: Report[] = await call(cfg, "GET", `/reports${qs({ caller: cfg.caller, after })}`, undefined, 3000, 0);
    if (!reports?.length) return;
    const ctx = `wd reports for ${cfg.caller} (already acknowledged; no wd_ack needed):\n\n` + reports.map(reportText).join("\n\n");
    console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: ctx } }));
    await Promise.all(reports.map((r) => ack(cfg, r.id, 3000, 0).catch(() => {})));
  } catch {}
}

// Blocks until the caller has an unacknowledged report. Polling rides out coordinator restarts; nothing is acked,
// so a watcher that is killed and restarted never loses a report.
export async function waitReports(cfg: Cfg, after?: string, everyMs = 2000): Promise<Report[]> {
  for (;;) {
    try {
      const r: Report[] = await call(cfg, "GET", `/reports${qs({ caller: cfg.caller, after })}`, undefined, 5000);
      if (r?.length) return r;
    } catch (e) {
      if (/: 40[0-4] /.test((e as Error).message)) throw e;
    }
    await Bun.sleep(everyMs);
  }
}

// ---- threads ----

// The words after the first positional (repo or thread id); a lone `-` reads them from stdin.
const words = async (rest: string[]) => { const w = rest.slice(1).join(" "); return w === "-" ? await Bun.stdin.text() : w; };

const submit = defineCommand({
  meta: { name: "submit", description: "Queue a new thread: a Claude Code session (or --runner's) on <repo> that runs <prompt> on a host with room. Prints {id, position}; the report arrives when the turn ends." },
  args: {
    repo: { type: "positional", required: true, valueHint: "owner/name", description: "A registered repo id (see `wd repo ls`)" },
    prompt: { type: "positional", required: true, valueHint: "prompt...", description: "The task, or the command for --runner command; several words are joined. `-` reads it from stdin" },
    ref: { type: "string", valueHint: "ref", description: "Base ref for the work branch (default: the repo's default branch)" },
    branch: { type: "string", valueHint: "name", description: "Work branch to create and push (default: wd/<thread id>)" },
    model: { type: "string", valueHint: "model", description: "Passed to the runner's --model, e.g. sonnet, opus, haiku (claude) or deepseek/deepseek-flash (pi)" },
    effort: { type: "enum", options: [...EFFORTS], description: "Reasoning effort: claude --effort, pi --thinking (default: the host's settings for the model)" },
    runner: { type: "enum", options: [...RUNNERS], description: "What runs the thread (default: claude); pi models are provider/id[:thinking]; command runs the prompt with bash, no model" },
    verdict: { type: "boolean", description: "claude or codex: a review whose answer is a verdict as data (approve or reject, with findings); once and no push" },
    "memory-override": { type: "string", valueHint: "size", description: "Omit on automatic-only fleets. Operator only, on explicit request: fixed command reservation and cap. Requires --memory-reason" },
    "memory-reason": { type: "string", description: "Reason for an operator memory override" },
    "memory-burst": { type: "string", description: "Omit on automatic-only fleets. Optional extra Linux memory for an automatically sized command, e.g. 1G, if spare" },
    memory: { type: "string", valueHint: "profile", description: "Omit for automatic sizing. Optional auto:name only on fleets permitting profiles" },
    "max-time": { type: "string", valueHint: "time", description: "command only: its longest time, as 2h, 30m or 90s (default: the coordinator's runtimeMaxSec)" },
    billing: { type: "enum", options: ["api", "session"], description: "Who pays: session (default) drops API keys and bills the runner's stored subscription login; api uses the agent envFile's keys" },
    require: { type: "string", valueHint: "label", description: "Required capability (repeatable). Use only existing labels. Omit for automatic placement. Never use host names." },
    size: { type: "enum", options: ["small", "heavy"], description: "Omit on automatic-only fleets. Memory hint: small (2 GB) or heavy (8 GB) until a comparable success; a heavy turn's memory cap stays at least 16 GB" },
    priority: { type: "boolean", description: "Place before threads without it" },
    ttl: { type: "string", valueHint: "hours", description: "Keep the worktree this long after the last turn, a failed one too, for follow-ups (default 6)" },
    tag: { type: "string", valueHint: "text", description: "Your own label, echoed in every report" },
    once: { type: "boolean", description: "One turn and no more: it takes no sends and is never resumed or started a second time; it survives 10 minutes without contact with its host" },
    // citty reads --no-x as x=false, so the flag is declared the other way round.
    push: { type: "boolean", default: true, negativeDescription: "Nothing it commits leaves its host, also not at release: for reviews, checks and runs. Its commits stay there on refs/wd/left/<thread>/", description: "Push its commits to its branch" },
    "hold-memory": { type: "boolean", description: "Omit on automatic-only fleets. Keep its whole memory estimate reserved until the turn ends. Without it, a session releases what is left once it has peaked, and an automatically sized command what it has not used for 10 minutes: for work whose memory goes up and down" },
    // shortcut: declared only so callers that still pass them do not get their value read as prompt words; delete once they stop.
    "max-per-host": { type: "string", valueHint: "n", description: "Ignored: per-caller limits were removed" },
    "max-running": { type: "string", valueHint: "n", description: "Ignored: per-caller limits were removed" },
    "max-load": { type: "string", valueHint: "load", description: "Start only on a host whose 1-minute load average (load= in wd hosts) is at most this" },
    ...caller,
  },
  async run({ args, rawArgs }) {
    const prompt = await words(args._);
    if (!prompt.trim()) throw new Error("submit needs a prompt");
    if (args.memory !== undefined && !AUTO_MEMORY.test(args.memory)) throw new Error(MEMORY_HELP);
    if (args["memory-override"] !== undefined && (!args["memory-reason"]?.trim() || args.memory !== undefined))
      throw new Error("--memory-override requires --memory-reason and cannot be combined with --memory");
    const cfg = cfgOf(args), requires = many(rawArgs, "require");
    const r: SubmitResponse = await call(cfg, "POST", "/threads", {
      caller: cfg.caller, repo: args.repo, prompt, ref: args.ref, model: args.model, effort: args.effort as Effort | undefined, runner: args.runner as Runner | undefined, verdict: args.verdict || undefined, memory: args.memory, memoryOverride: args["memory-override"], memoryReason: args["memory-reason"], memoryBurst: args["memory-burst"], maxTime: args["max-time"], billing: args.billing, requires: requires.length ? requires : undefined, size: args.size,
      priority: args.priority || undefined, ttlHours: num(args.ttl), tag: args.tag, branch: args.branch,
      maxLoad: num(args["max-load"]), once: args.once || args.verdict || undefined, noPush: args.push === false || args.verdict || undefined, holdMemory: args["hold-memory"] || undefined,
    });
    json(r);
    const p = r.placement;
    if (p && (p.pinned || p.matchingHosts < p.registeredHosts))
      console.error("wd: " + (p.pinned ? "host pin" : "placement limited") + ", labels match " + p.matchingHosts + "/" + p.registeredHosts +
        " registered hosts. Job " + JSON.stringify(p.job) + ", repository " + JSON.stringify(p.repository));
    if (r.listening === false) console.error(`wd: warning: nothing is listening for caller ${cfg.caller} (no wd session's report stream, no webhook); thread ${r.id}'s reports will wait unread in that inbox. Pass --caller <your session's caller> or set WD_CALLER; \`wd reports --caller ${cfg.caller}\` reads them.`);
  },
});

const ls = defineCommand({
  meta: { name: "ls", description: "List this caller's threads (newest first): id, state, host, repo, branch, tag, reason." },
  args: { all: { type: "boolean", description: "Every caller's threads, not only this one's" }, ...caller },
  async run({ args }) {
    const cfg = cfgOf(args);
    await notices(cfg, console.error);
    for (const t of (await call(cfg, "GET", `/threads${qs({ caller: args.all ? undefined : cfg.caller })}`)) as ThreadView[])
      console.log([t.id, t.state, t.host ?? "-", t.repo, t.branch, t.tag ?? "", t.reason ?? ""].join("\t"));
  },
});

const status = apiCmd("status", "Print one thread as JSON. Its lastMessage, like a report's message, is cut at 4,000 characters.",
  { ...thread, full: { type: "boolean", description: "Uncut lastMessage, plus every turn's whole text in messages" } }, async (a) => { await notices(cfgOf(a as { caller?: string }), console.error); return ["GET", `/threads/${a.id}${a.full ? "?full=1" : ""}`]; });

const billing = apiCmd("billing", "Change who pays for a thread's turns from its next one: api (the envFile's keys) or session (the stored subscription login). Prints the thread.",
  { ...thread, billing: { type: "positional", required: true, valueHint: "api|session", description: "api or session" } }, (a) => ["POST", `/threads/${a.id}/billing`, { billing: a.billing }]);

const revive = apiCmd("revive", "Make a failed, stalled or lost thread whose worktree was not released idle again, with its session and branch. A send does this by itself. Prints the thread.",
  thread, (a) => ["POST", `/threads/${a.id}/revive`]);
const extend = apiCmd("extend", "Request a longer total runtime for a running Linux command. Check status for confirmation.",
  { ...thread, "max-time": { type: "string", required: true, valueHint: "TOTAL", description: "Total since launch, e.g. 3h, 90m or 120s" } },
  (a) => ["POST", `/threads/${a.id}/extend`, { maxTime: a["max-time"] }]);
const priority = apiCmd("priority", "Give a thread priority: placed before threads without it, and paused last on an overloaded host. Keeps its queued follow-ups. Prints the thread.",
  { ...thread, off: { type: "boolean", description: "Take the priority away instead" } }, (a) => ["POST", `/threads/${a.id}/priority`, { priority: !a.off }]);

const send = apiCmd("send", "Send a message to a running or idle thread, or to a failed, stalled or lost one whose worktree is still there. A running turn reads it after its current tool call (state delivered); otherwise it becomes a follow-up turn in the same session, worktree and host, after the current turn ends (state queued). Prints {queued: n, state}.",
  { ...thread, text: { type: "positional", required: true, valueHint: "text...", description: "The follow-up; several words are joined. `-` reads it from stdin" },
    now: { type: "boolean", description: "Stop the running turn (and its background work) and start this follow-up at once" } },
  async (a) => ["POST", `/threads/${a.id}/send`, { text: await words(a._), now: a.now || undefined }]);

const cancel = apiCmd("cancel", "Stop a queued or running thread. It ends as cancelled, with a final report.",
  thread, (a) => ["POST", `/threads/${a.id}/cancel`]);

const release = apiCmd("release", "Finish a thread that is not running: remove its worktree (the pushed branch stays). No report is written, since you asked for it.",
  thread, (a) => ["POST", `/threads/${a.id}/release`]);

const tailCmd = defineCommand({
  meta: { name: "tail", description: "What a turn is doing: its recent steps (tool calls by their main input, text claude wrote, ↳ results), with times." },
  args: {
    ...thread,
    n: { type: "string", alias: "n", valueHint: "count", description: "How many recent steps (default 20)" },
    turn: { type: "string", valueHint: "n", description: "A specific turn (default: the latest)" },
    follow: { type: "boolean", alias: "f", description: "Keep printing new steps until the turn ends, then follow a follow-up turn if one starts" },
    json: { type: "boolean", description: "Print the steps as JSON" },
    ...caller,
  },
  async run({ args }) { await tail(cfgOf(args), args.id, args); },
});

// ---- reports ----

const reports = defineCommand({
  meta: { name: "reports", description: "Print this caller's unacknowledged reports as JSON. Reports stay until acknowledged with `wd ack`." },
  args: {
    pending: { type: "boolean", description: "Accepted for compatibility; only pending reports are ever listed" },
    after: { type: "string", valueHint: "id", description: "Only reports with an id above this" },
    wait: { type: "boolean", description: "Block until there is at least one, print them and exit 0 (retries while the coordinator is down; exits 1 on a bad token)" },
    hook: { type: "boolean", description: "Claude Code hook mode: print the reports as hook context, acknowledge them, and never fail" },
    event: { type: "string", valueHint: "name", description: "Hook event name for --hook: SessionStart or UserPromptSubmit (default)" },
    ...caller,
  },
  async run({ args }) {
    const cfg = cfgOf(args);
    if (args.hook) return hook(cfg, args.event ?? "UserPromptSubmit", args.after);
    json(args.wait ? await waitReports(cfg, args.after) : await call(cfg, "GET", `/reports${qs({ caller: cfg.caller, after: args.after })}`));
  },
});

const ackCmd = defineCommand({
  meta: { name: "ack", description: "Acknowledge reports, so they are no longer pending. Prints nothing." },
  args: { ids: { type: "positional", required: true, valueHint: "report id...", description: "One or more report ids" }, ...caller },
  async run({ args }) { const cfg = cfgOf(args); for (const id of args._) await ack(cfg, Number(id)); },
});

// ---- the fleet ----

const hosts = defineCommand({
  meta: { name: "hosts", description: "Every host: state, agent version, running/max threads, CPU cores requested by running turns, % of the CPU busy, used/total memory, free disk, Claude accounts, the Codex version or why Codex is not ready, why it is refused, and the repos whose doctor fails there." },
  args: { repo: { type: "string", valueHint: "owner/name", description: "Also say per host why a new thread of this repo would not start there now, or eligible" },
    json: { type: "boolean", description: "Print the host views as JSON" }, ...caller },
  async run({ args }) {
    const all = (await call(cfgOf(args), "GET", `/hosts${args.repo ? qs({ repo: args.repo }) : ""}`)) as HostView[];
    await notices(cfgOf(args), args.json ? console.error : console.log);
    if (args.json) return json(all);
    const f = (await call(cfgOf(args), "GET", "/freeze").catch(() => null)) as Freeze | null;   // null too from coordinators before 0.4.82
    if (f) console.log(freezeText(f));
    for (const h of all)
      console.log([h.name, h.state, h.draining ? `draining${ends(h.drainUntil)}` : "", h.reservedFor ? `reserved=${h.reservedFor}${ends(h.reservedUntil)}` : "", h.schedule ? offText(h) : "", h.agentVersion && `wd=${h.agentVersion}${h.updateTo ? ` (updating to ${h.updateTo})` : ""}`, `run=${runs(h)}`, cpu(h), mem(h), disk(h), accountsText(h), h.codexVersion && `codex=${h.codexVersion}`, h.codexError ? `codex: ${h.codexError}` : "",
        ...(args.repo ? [h.why ? `${args.repo}: ${h.why}` : `${args.repo}: eligible`] : []),
        h.reason ?? "", h.loginError && !h.reason?.includes(h.loginError) ? `login: ${h.loginError}` : "", h.doctorFailed?.length ? `doctor fails: ${h.doctorFailed.join(",")}` : "", h.releaseFailed?.length ? `release failed: ${h.releaseFailed.join("; ")}` : ""].filter(Boolean).join("\t"));
  },
});

const queue = defineCommand({
  meta: { name: "queue", description: "The whole queue across callers: queued threads in placement order and why each waits, pending follow-ups, idle threads, and each host's running threads with their latest step." },
  args: { json: { type: "boolean", description: "Print GET /queue as JSON, for panels and scripts" }, ...caller },
  async run({ args }) {
    const q: QueueView = await call(cfgOf(args), "GET", "/queue");
    if (args.json) json(q); else console.log(queueText(q));
  },
});

const hold = defineCommand({
  meta: { name: "hold", description: "Show the usage-limit holds: after Claude rejects a turn for the usage limit, that account (or, without account tokens, the host login; for Codex, its one login) starts no new turn until the reset time it gave." },
  args: { clear: { type: "boolean", description: "End every hold now, for limits that were reset early (DELETE /hold)" }, ...caller },
  async run({ args }) {
    if (args.clear) return json(await call(cfgOf(args), "DELETE", "/hold"));
    const q = (await call(cfgOf(args), "GET", "/queue")) as QueueView;
    const held = [...(q.holdUntil ? [["host login", q.holdUntil] as const] : []), ...Object.entries(q.accountHolds ?? {})];
    console.log(held.length ? held.map(([a, at]) => `${a === "@codex" ? "Codex login" : a} held until ${new Date(at).toISOString()}`).concat("(wd hold --clear ends them)").join("\n") : "no hold");
  },
});

const freeze = defineCommand({
  meta: { name: "freeze", description: "Keep everything as it is for an incident, for two hours or until --undo; set it again to renew it: threads not allowed start no turn (queued ones and follow-ups wait, shown as frozen in wd queue), idle threads do not end on their ttl nor quiet turns as stalled, and no thread is released, allowed ones neither, so every worktree and its .wd-tmp stays; agents keep .wd-tmp under the disk floor and sweep no orphans. Running turns go on. Without flags it prints the freeze." },
  args: { allow: { type: "string", valueHint: "id,id,...", description: "Set the freeze, replacing its allow-list with these thread ids (\"\" allows none): they start turns as usual" },
    note: { type: "string", valueHint: "text", description: "Why, shown with the freeze" },
    undo: { type: "boolean", description: "End the freeze: placement, ttl and releases resume (threads due for release go at the next tick)" }, ...caller },
  async run({ args }) {
    const cfg = cfgOf(args);
    if (args.undo) return void (await call(cfg, "DELETE", "/freeze"), console.log("not frozen"));
    const f = (args.allow !== undefined
      ? await call(cfg, "PUT", "/freeze", { allow: args.allow.split(",").map((x) => x.trim()).filter(Boolean), note: args.note })
      : await call(cfg, "GET", "/freeze")) as Freeze | null;
    console.log(f ? freezeText(f) : "not frozen");
  },
});

const pause = defineCommand({
  meta: { name: "pause", description: "Start no turn of one project until --undo; its running turns go on, sends and submits wait. Unlike a drain or a freeze it has no end, so wd queue, hosts, ls and status name it first until it is lifted." },
  args: { repo: { type: "positional", required: true, valueHint: "owner/name", description: "Repo id, as wd repo ls lists it" },
    note: { type: "string", valueHint: "text", description: "Why, shown with the pause" },
    undo: { type: "boolean", description: "Lift the pause" }, ...caller },
  async run({ args }) {
    const left = (await call(cfgOf(args), args.undo ? "DELETE" : "PUT", `/pauses/${encodeURIComponent(args.repo)}`, args.undo ? undefined : { note: args.note })) as string[];
    console.log(left.join("\n") || "nothing paused");
  },
});

const usageCmd = defineCommand({
  meta: { name: "usage", description: "Spans where queued threads waited while no turn (zero) or fewer turns (reduced) ran, with the reason (account hold, host lost/asleep/draining/reserved/off-window, floor: disk/memory/cpu, no ready work, unknown) and the seconds per reason. Read-only, from the coordinator's records." },
  args: { since: { type: "string", valueHint: "YYYY-MM-DD HH:MM", description: "Start, in this machine's local time; default today's midnight" },
    json: { type: "boolean", description: "Print GET /usage as JSON" }, ...caller },
  async run({ args }) {
    const since = args.since ? new Date(args.since.trim().replace(" ", "T")).getTime() : new Date().setHours(0, 0, 0, 0);
    if (!Number.isFinite(since)) throw new Error(`--since: not a time: ${args.since}`);
    const u: UsageView = await call(cfgOf(args), "GET", `/usage${qs({ since })}`);
    if (args.json) return json(u);
    const t = (x: number) => new Date(x).toLocaleString("sv-SE").slice(0, 16), d = (s: number) => `${Math.floor(s / 3600)}h${String(Math.floor(s / 60) % 60).padStart(2, "0")}m${String(Math.round(s) % 60).padStart(2, "0")}s`;
    console.log(`${t(u.since)} to ${t(u.until)} (local time)`);
    for (const s of u.spans) console.log(`  ${t(s.from)}  ${d((s.to - s.from) / 1000)}  ${s.kind}  queued=${s.queued} running=${s.running}  ${s.reasons.join(", ")}${s.holds.length ? `  (held: ${s.holds.join(",")})` : ""}`);
    console.log("totals");
    for (const [k, v] of Object.entries(u.totals).sort((a, b) => b[1] - a[1])) console.log(`  ${k.padEnd(16)} ${d(v)}  ${v}s`);
    console.log(`  waiting, not counting no ready work: ${d(u.lostSec)}  ${u.lostSec}s`);
    for (const n of u.notes) console.log(`note: ${n}`);
  },
});

const repoId = { id: { type: "positional", required: true, valueHint: "owner/name", description: "Repo id; without --url it means https://github.com/<id>.git" } } as const satisfies ArgsDef;
const repo = defineCommand({
  meta: { name: "repo", description: "Register, list and remove the repos threads may run on." },
  subCommands: {
    add: defineCommand({
      meta: { name: "add", description: "Register a repo (or replace its registration). Repos in coord.json win and are not changed." },
      args: {
        ...repoId,
        url: { type: "string", valueHint: "url", description: "Clone URL (default https://github.com/<id>.git); file:// works for a local repo" },
        ref: { type: "string", valueHint: "branch", description: "Default base branch (default main)" },
        doctor: { type: "string", valueHint: "command", description: "Shell command a host must pass in a checkout before it gets this repo's threads, e.g. \"bun --version\"" },
        require: { type: "string", valueHint: "label", description: "Host label every thread of this repo needs; repeat for several" },
        ...caller,
      },
      async run({ args, rawArgs }) {
        const requires = many(rawArgs, "require");
        const r = await call(cfgOf(args), "PUT", `/repos/${encodeURIComponent(args.id)}`, {
          url: args.url ?? `https://github.com/${args.id}.git`, defaultRef: args.ref, doctor: args.doctor, requires: requires.length ? requires : undefined });
        json(r);
        if (r.source === "config") console.error(`wd: ${args.id} is defined in coord.json, which wins: nothing was changed`);
      },
    }),
    ls: defineCommand({
      meta: { name: "ls", description: "List registered repos: id, url, default ref, doctor, required labels, source (db or config)." },
      args: { ...caller },
      async run({ args }) {
        for (const r of (await call(cfgOf(args), "GET", "/repos")) as any[])
          console.log([r.id, r.url, r.defaultRef, r.doctor ?? "", r.requires.join(","), r.source].join("\t"));
      },
    }),
    rm: apiCmd("rm", "Remove a registered repo. Its queued or idle threads fail with \"no longer configured\".",
      repoId, (a) => ["DELETE", `/repos/${encodeURIComponent(a.id)}`]),
  },
});

// Whether rawArgs name one of cmd's subcommands (the first word that is not a flag or a flag's value).
const sub = (rawArgs: string[], cmd: CommandDef<any>) => {
  const w = rawArgs.find((a, i) => !a.startsWith("-") && !(i > 0 && rawArgs[i - 1] === "--config"));
  return !!w && Object.hasOwn((cmd.subCommands ?? {}) as object, w);
};

const target = { target: { type: "positional", required: true, valueHint: "ssh-host|local", description: "Anything ssh accepts, or `local` for this machine (no ssh)" } } as const satisfies ArgsDef;
const config = { config: { type: "string", valueHint: "file", description: "Config file (default ~/.config/wd/coord.json or agent.json)" } } as const satisfies ArgsDef;

const coord = defineCommand({
  meta: { name: "coord", description: "Run the coordinator (the queue, placement and reports; it listens on coord.json's `listen`), or install it as a service with `wd coord install`." },
  args: { ...config },
  subCommands: {
    install: defineCommand({
      meta: { name: "install", description: "Install the coordinator on a machine: copy or build the binary into ~/.local/bin, write coord.json with a random caller token unless one exists, start the wd-coord service (systemd user unit, or LaunchAgent on macOS), and write this machine's client.json unless one exists." },
      args: { ...target, listen: { type: "string", valueHint: "ip:port", description: "Address to listen on (default: the machine's Tailscale IPv4, else 127.0.0.1, port 7780)" } },
      async run({ args }) { await (await import("./install.ts")).coordInstall(args.target, { listen: args.listen }); },
    }),
  },
  async run({ rawArgs }) {
    if (sub(rawArgs, coord)) return;   // citty runs a command's own run after its subcommand too
    await (await import("../coord/main.ts")).coordMain(rawArgs);
  },
});

const host = defineCommand({
  meta: { name: "host", description: "Install agents on the machines that run threads, or drain, reserve or schedule one." },
  subCommands: {
    install: defineCommand({
      meta: { name: "install", description: "Install an agent: register the host with the coordinator in client.json, copy or build the binary, write agent.json (kept if it exists), copy gh's token for pushes, write client.json there if missing, start the wd-agent service, and wait for the host to be ok." },
      args: {
        ...target,
        name: { type: "string", valueHint: "name", description: "Host name (default: the ssh host, or this machine's hostname for local)" },
        label: { type: "string", valueHint: "label", description: "Label threads can require; repeat for several (default: the OS)" },
        claude: { type: "string", valueHint: "path", description: "claude on the host (default: found on its login PATH)" },
        "agent-url": { type: "string", valueHint: "url", description: "URL the coordinator reaches the agent at (default http://<tailscale ip>:7781)" },
        "git-token-file": { type: "string", valueHint: "path", description: "GitHub token file on the host for pushes (default: written from gh auth token)" },
        "coord-url": { type: "string", valueHint: "url", description: "Coordinator URL; with --host-token, skips registering" },
        "host-token": { type: "string", valueHint: "token", description: "Host token for a host defined in coord.json" },
      },
      async run({ args, rawArgs }) {
        const labels = many(rawArgs, "label");
        await (await import("./install.ts")).hostInstall({
          host: args.target, name: args.name, coordUrl: args["coord-url"], hostToken: args["host-token"], gitTokenFile: args["git-token-file"],
          labels: labels.length ? labels : undefined, claude: args.claude, agentUrl: args["agent-url"] });
      },
    }),
    drain: defineCommand({
      meta: { name: "drain", description: "Start no new turn on a host for two hours (before a reboot or resize); its running turns go on. Prints the host with its running count; wait for run=0, and run it again to renew it. --undo starts placing there again." },
      args: { name: { type: "positional", required: true, valueHint: "host", description: "Host name, as wd hosts lists it" },
        undo: { type: "boolean", description: "End the drain" }, ...caller },
      async run({ args }) {
        const h = (await call(cfgOf(args), args.undo ? "DELETE" : "PUT", `/hosts/${encodeURIComponent(args.name)}/drain`)) as HostView;
        console.log(`${h.name}\t${h.draining ? `draining${ends(h.drainUntil)}` : "placing"}\trun=${h.running}`);
      },
    }),
    reserve: defineCommand({
      meta: { name: "reserve", description: "Start only one caller's threads and follow-ups on a host; that caller's threads still run on any host. Running turns go on. It ends after two hours unless run again. --undo places everyone's threads there again." },
      args: { name: { type: "positional", required: true, valueHint: "host", description: "Host name, as wd hosts lists it" },
        undo: { type: "boolean", description: "End the reservation" }, ...caller },
      async run({ args }) {
        const h = (await call(cfgOf(args), args.undo ? "DELETE" : "PUT", `/hosts/${encodeURIComponent(args.name)}/reserve`, args.undo ? undefined : { caller: cfgOf(args).caller })) as HostView;
        console.log(`${h.name}\t${h.reservedFor ? `reserved=${h.reservedFor}${ends(h.reservedUntil)}` : "open"}\trun=${h.running}`);
      },
    }),
    update: defineCommand({
      meta: { name: "update", description: "Put a host on the coordinator's release: its agent installs it, restarts and picks its running turns up again; wd hosts shows the version it reports. No host changes its release unless told. --back returns to the release it ran before." },
      args: { name: { type: "positional", required: true, valueHint: "host", description: "Host name, as wd hosts lists it" },
        back: { type: "boolean", description: "Return to the release before the last update" }, ...caller },
      async run({ args }) {
        const h = (await call(cfgOf(args), "PUT", `/hosts/${encodeURIComponent(args.name)}/update`, { back: args.back })) as HostView;
        console.log(`${h.name}\t${h.agentVersion === h.updateTo ? `runs ${h.agentVersion} already` : `${h.agentVersion} -> ${h.updateTo}`}`);
      },
    }),
    schedule: defineCommand({
      meta: { name: "schedule", description: "Give a host a daily off-window (when it powers off): inside it the host starts no new turn, and none within --margin minutes before it; running turns go on. --undo removes it." },
      args: { name: { type: "positional", required: true, valueHint: "host", description: "Host name, as wd hosts lists it" },
        off: { type: "string", valueHint: "HH:MM-HH:MM", description: "The window, 24-hour clock; it may cross midnight (21:00-07:00)" },
        tz: { type: "string", valueHint: "zone", description: "IANA time zone of the window, e.g. Europe/Berlin (default: the coordinator's)" },
        margin: { type: "string", valueHint: "min", description: "Start no turn this many minutes before the window (default 60)" },
        undo: { type: "boolean", description: "Remove the window" }, ...caller },
      async run({ args }) {
        if (!args.undo && !args.off) throw new Error("schedule needs --off HH:MM-HH:MM, or --undo");
        const h = (await call(cfgOf(args), args.undo ? "DELETE" : "PUT", `/hosts/${encodeURIComponent(args.name)}/schedule`,
          args.undo ? undefined : { off: args.off, tz: args.tz, marginMin: num(args.margin) })) as HostView;
        console.log(`${h.name}\t${h.schedule ? offText(h) : "no schedule"}\trun=${h.running}`);
      },
    }),
    rm: apiCmd("rm", "Unregister a host with no running threads (drain it first). Its agent keeps running until you stop its wd-agent service or wd.agent LaunchAgent; its heartbeats are refused.",
      { name: { type: "positional", required: true, valueHint: "host", description: "Host name, as wd hosts lists it" } }, (a) => ["DELETE", `/hosts/${encodeURIComponent(a.name)}`]),
  },
});

const agent = defineCommand({
  meta: { name: "agent", description: "Run the agent on this host: repo mirrors, worktrees, turns, pushes. Started by the wd-agent service that `wd host install` sets up." },
  args: { ...config },
  subCommands: {
    probe: defineCommand({
      meta: { name: "probe", description: "Print what the agent's probe sees (OS, memory, disk, claude, login) and exit 1 when it would refuse the host." },
      args: { ...config },
      async run({ rawArgs }) { return (await import("../agent/main.ts")).agentMain(["probe", ...rawArgs]); },
    }),
  },
  async run({ rawArgs }) {
    if (sub(rawArgs, agent)) return;
    return (await import("../agent/main.ts")).agentMain(rawArgs);
  },
});

const mcp = defineCommand({
  meta: { name: "mcp", description: "Run the MCP server on stdio: the wd_* tools and the report channel for a Claude Code session. The plugin starts it." },
  async run({ rawArgs }) { await (await import("../mcp/server.ts")).mcpMain(rawArgs); },
});

const initLocal = defineCommand({
  meta: { name: "init-local", description: "Write coord.json, agent.json and client.json for a one-machine trial on 127.0.0.1 into <dir>, and print how to start it. Touches nothing in ~/.config/wd." },
  args: {
    dir: { type: "positional", required: true, valueHint: "dir", description: "An empty directory for the trial's config and data" },
    "port-base": { type: "string", valueHint: "port", description: "Ports to use: this one and the next (default 17780)" },
  },
  async run({ args }) { (await import("./install.ts")).initLocal(args.dir, num(args["port-base"])); },
});

export const main = defineCommand({
  meta: {
    name: "wd", version: VERSION,
    description: "Queue Claude Code, Codex and pi threads and plain commands, run them on your hosts, and get reports back. The coordinator's address and token come from WD_URL and WD_TOKEN, or ~/.config/wd/client.json (WD_CLIENT_CONFIG names another file).",
  },
  subCommands: {
    submit, ls, status, extend, send, revive, priority, billing, cancel, release, tail: tailCmd, reports, ack: ackCmd, queue, hold, freeze, pause, usage: usageCmd, hosts, repo,
    coord, host, agent, mcp, "init-local": initLocal,
  },
});

// The (sub)command the leading words of argv name, and its path from `wd`.
function resolve(argv: string[]) {
  let cmd: CommandDef<any> = main;
  const path = ["wd"];
  for (const w of argv.filter((a) => !a.startsWith("-"))) {
    const subs = (cmd.subCommands ?? {}) as Record<string, CommandDef<any>>;
    if (!Object.hasOwn(subs, w)) break;
    cmd = subs[w];
    path.push(w);
  }
  return { cmd, path };
}
// The usage of the command a word list names (`wd repo add --help`), with its whole path in the usage line. citty colours
// it whenever NO_COLOR is unset, so the colours are dropped when it does not go to a terminal.
async function usage(argv: string[], tty = !!process.stdout.isTTY): Promise<string> {
  const { cmd, path } = resolve(argv);
  const text = await renderUsage(cmd, path.length > 1 ? { meta: { name: path.slice(0, -1).join(" "), version: VERSION } } : undefined);
  return plain(text, tty);
}
// citty accepts any flag, so a mistyped one (--requre) would be silently ignored: the first flag the command does not
// define, or null. Words after `--` are left alone.
function unknownFlag(argv: string[]): string | null {
  const { cmd } = resolve(argv);
  const known = new Set(["help", "h"]);
  for (const [name, def] of Object.entries((cmd.args ?? {}) as ArgsDef)) {
    known.add(name);
    for (const a of [(def as any).alias ?? []].flat()) known.add(a);
  }
  for (const a of argv) {
    if (a === "--") break;
    if (!a.startsWith("-") || a === "-") continue;
    const name = a.replace(/^--?/, "").split("=")[0];
    if (!known.has(name) && !known.has(name.replace(/^no-/, ""))) return a;
  }
  return null;
}

const plain = (s: string, tty = !!process.stdout.isTTY) => (tty ? s : s.replace(/\x1b\[[0-9;]*m/g, ""));

export async function cliMain(argv: string[]): Promise<number> {
  const isHook = argv.includes("--hook");
  if (!argv.length || argv[0] === "help" || argv.includes("--help") || argv.includes("-h")) {
    console.log(await usage(argv[0] === "help" ? argv.slice(1) : argv));
    return 0;
  }
  const bad = unknownFlag(argv);
  if (bad) {
    if (isHook) return 0;
    console.error(`${await usage(argv, !!process.stderr.isTTY)}\n\nwd: unknown option ${bad}`);
    return 2;
  }
  try {
    const code = (await runCommand(main, { rawArgs: argv })).result;   // only the agent returns one
    return typeof code === "number" ? code : 0;
  } catch (e) {
    if (isHook) return 0;
    if ((e as Error).name === "CLIError") {   // a usage mistake: unknown command, missing argument
      console.error(`${await usage(argv, !!process.stderr.isTTY)}\n\nwd: ${plain((e as Error).message, !!process.stderr.isTTY)}`);
      return 2;
    }
    console.error(`wd: ${(e as Error).message}`);
    return 1;
  }
}
