// The one contract every part of wd shares: caller API, coordinator <-> agent protocol, report shape.
// Change this file first, then the parts. Keep it small.

export type ThreadState = "queued" | "running" | "idle" | "done" | "failed" | "lost" | "stalled" | "cancelled";
export const FINAL: ThreadState[] = ["done", "failed", "lost", "stalled", "cancelled"];
export const STALL_CPU = 0.05;   // cores; below this a turn is idle, not working

export type HostState = "ok" | "refused" | "asleep" | "lost" | "closed";

// ---- Caller API (HTTP on the coordinator, used by the CLI, the MCP plugin and services) ----

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

// Who runs a thread: an agent (claude, pi, codex), or "command", which runs the prompt with bash.
// Reports and last_message keep this much of a turn's final text.
export const MESSAGE_MAX = 16_000;

export const AUTO_MEMORY = /^auto(:[a-zA-Z0-9][a-zA-Z0-9._-]{0,63})?$/;
export const MEMORY_HELP = "Omit --memory for automatic sizing or use --memory auto:name for comparable commands. Numeric --memory is no longer accepted.";
export const RUNNERS = ["claude", "pi", "codex", "command"] as const;
export type Runner = (typeof RUNNERS)[number];

// The answer of a job submitted with verdict: its final text is this as JSON (schema and check: shared/verdict.ts).
// case: the situation in which it goes wrong and what happens then; decision: the settled decision it breaks, or null.
export interface Verdict { verdict: "approve" | "reject"; commit: string; findings: { file: string; case: string; decision: string | null }[] }

export interface SubmitRequest {
  caller: string;            // who gets the reports, e.g. "orch:shop"
  repo: string;              // a registered repo id, e.g. "acme/shop"
  ref?: string;              // base ref, default the repo's default branch
  prompt: string;
  model?: string;            // passed to the runner's --model
  effort?: Effort;           // claude --effort, pi --thinking, codex model_reasoning_effort; default the host's settings
  runner?: Runner;           // default claude. pi models are "provider/id[:thinking]"
  verdict?: boolean;         // claude and codex: a review whose answer is a Verdict; runs once and pushes nothing
  memoryOverride?: string;   // operator only: fixed command reservation and cap
  memoryReason?: string;     // required with memoryOverride
  memoryBurst?: string;      // optional extra Linux command headroom, only from unclaimed space
  memory?: string;           // command only: auto (default), or auto:group
  maxTime?: string;          // command only: "2h", "30m" or "90s", its longest time; default the coordinator's runtimeMaxSec
  billing?: "api" | "session";  // who pays for the turn; default session (the runner's stored subscription login). api: the envFile's keys
  requires?: string[];       // host labels that must all be present; every host also has its own name as a label
  size?: "small" | "heavy";  // only a hint until p90 estimates exist (heavy: 8192 MB until a comparable success); a heavy cap stays >= 16384 MB
  priority?: boolean;        // starts first, and is paused last (and resumed first) on an overloaded host
  ttlHours?: number;         // worktree kept this long after the last turn, a failed one too, default 6
  tag?: string;              // caller's own label, echoed in every report
  branch?: string;           // default "wd/<thread id>"
  maxLoad?: number;          // start only on a host whose load1 is at most this
  once?: boolean;            // one turn and no more: no sends, no revive, no resume after a lost host, which it survives for 10 minutes
  noPush?: boolean;          // nothing it commits leaves its host, also not at release: the commits stay there on refs/wd/left/<thread>/
  holdMemory?: boolean;      // its memory estimate stays reserved in full until the turn ends, also once it has peaked (a session) or not used it lately (a command)
}
// listening: a report stream or webhook is there for the caller; false means reports wait until someone asks for them.
export interface MemoryDecision { memorySource?: string; memorySamples?: number }
export interface SubmitResponse extends MemoryDecision { id: string; position: number; memoryMb?: number; listening?: boolean; placement?: { job: string[]; repository: string[]; matchingHosts: number; registeredHosts: number; pinned: boolean } }
// POST /threads/:id/send. delivered: written into the running turn, which reads it after its current tool call; queued: it
// waits for the next turn. queued counts the thread's messages that no turn has answered yet.
export interface SendResponse { queued: number; state: "delivered" | "queued" }

export const COMMAND_LIMIT_SEC = 7 * 86400; // systemd backstop for extendible turns
// The host's wall clock when the command started: it only tells one start from another. A number on the wire, but opaque here, so that
// it cannot be subtracted from Date.now(): wall clocks jump and differ between hosts. Time used is elapsedMs, from the watchdog's own clock.
export type StartStamp = { readonly "use elapsedMs for time used": never };
export interface CommandRuntime { startedAt: StartStamp; maxSec: number }
export interface ThreadView {
  runtime?: CommandRuntime & { elapsedMs?: number; requestedSec: number; pending: boolean };
  id: string; caller: string; repo: string; ref: string; branch: string; tag: string | null;
  state: ThreadState; host: string | null; epoch: number; turns: number;
  head: string | null; costUsd: number; lastMessage: string | null; reason: string | null;
  createdAt: number; updatedAt: number;
  load?: Load | null;          // GET /threads/:id: the host's load over the latest turn
  pausedSec?: number; pauses?: Pause[];   // GET /threads/:id: the latest turn's overload pauses, as in a report
  messages?: { turn: number; text: string }[];   // ?full=1: every turn's whole result text, oldest first
  endings?: Ending[];          // GET /threads/:id: how each turn ended, oldest first
  verdict?: Verdict;           // GET /threads/:id: a verdict job's valid answer
}

// A turn's whole ending as stored with it; null fields: not known (a turn from before 0.4.88, or one the coordinator ended
// without hearing from the agent). A cancelled turn has its ending a moment before its processes are gone: a turn has
// fully ended once the thread's state is no longer running.
export interface Ending {
  turn: number; host: string; startedAt: number; endedAt: number;
  kind: string;                // TurnEnd's kinds, interrupted, stalled, or never-started (closed and tried again)
  exitCode: number | null; isError: boolean | null; error: string | null;
  head: string | null; pushed: boolean | null; pushError: string | null;
  runner: string | null;       // the runner the agent really ran
}

// The host's 1-minute load average over a turn, from the heartbeats that arrived while it ran; null: none arrived.
export interface Load { min: number; mean: number; max: number }
// An interval in which the coordinator held a turn at the least CPU weight because its host was overloaded (epoch ms).
// One still open ends at the time it is read, or when the turn ended.
export interface Pause { start: number; end: number }

export type ReportKind = "turn" | "final";
export interface Report {
  id: number; caller: string; thread: string; tag: string | null; kind: ReportKind;
  state: ThreadState; host: string | null; isError: boolean;
  message: string | null;      // claude's final result text for the turn, cut at 16000 chars
  truncated: boolean;          // message was cut: GET /threads/:id?full=1 (wd status <id> --full) has every turn's whole text
  branch: string; head: string | null; pushed: boolean;
  turnCostUsd: number; turnSeconds: number;
  load?: Load | null;          // the host's load during the turn (absent on reports without a turn, and from older coordinators)
  pausedSec?: number; pauses?: Pause[];   // the turn's overload pauses, oldest first, and their total; absent when it was never paused
  reason: string | null;       // for failures: launch stderr tail, "oom", "host lost", "stalled", "cap: ..."; a turn's report also names the paths the worker left uncommitted
  // The turn stopped on a usage limit: the account (null: the host's login), when it resets, and when the thread's host next has
  // a free account (now, when one is free). A send continues the same session there; wd does not retry by itself.
  usageLimit?: { account: string | null; resetsAt: number | null; nextFreeAt: number | null };   // null: not known
  exitCode?: number | null;    // command jobs
  verdict?: Verdict;           // verdict jobs that are done
  createdAt: number;
}

// A host's daily off-window, "HH:MM-HH:MM" in an IANA zone: inside it the host starts no turn, and within marginMin
// before it none either, so a turn is not cut off when the host powers down.
export interface Schedule { off: string; tz: string; marginMin: number }

export interface HostView {
  name: string; os: "linux" | "darwin"; state: HostState; reason: string | null; labels: string[];
  cores: number; memTotalMb: number; memAvailMb: number; diskFreePct: number;
  diskFreeGb: number | null;   // null before the agent reports bytes (0.4.76)
  load1: number;               // 1-minute load average: every process on the host, wd's or not
  loadLimit: number;           // load1 above this stops new starts here (cores x floors.loadPerCore) when the host reports no cpuPressure
  cpuBusyPct: number | null;   // % of the cores' time busy over the last heartbeat
  cpuPressure: { avg10: number; avg60: number } | null;   // Linux: % of time some task waited for a CPU; decides starts, pauses and resumes
  paused: number;              // turns paused here because the host is overloaded
  cpuRequested: number;        // cores requested by the turns here (paused ones too); a start needs its request to fit in cores
  cpuScore: number | null;     // single-core benchmark, the best seen (agent/probe.ts): relative host speed
  running: number; maxThreads: number | null;   // null: no cap, memory and CPU decide
  draining: boolean;           // starts nothing new until undrained (wd host drain)
  reservedFor: string | null;  // starts only this caller's threads (wd host reserve)
  drainUntil?: number | null; reservedUntil?: number | null;   // when each ends unless it is set again (0.4.88)
  updateTo?: string | null;    // the version it was told to run and does not report yet (wd host update)
  schedule: Schedule | null;   // daily off-window (wd host schedule)
  agentVersion: string | null; claudeVersion: string | null; loginExpiresAt: number | null; lastSeenAt: number | null;
  loginError: string | null;   // the host's own claude login check fails; threads on account tokens still run there
  piVersion: string | null; piOk: boolean; piError: string | null;   // the pi runner's readiness (nulls before 0.4.8)
  runners: string[];           // what can run here now, of RUNNERS; empty from an agent that does not say
  codexVersion: string | null; codexError: string | null;
  accounts: string[];          // the Claude accounts whose tokens the host has (see Heartbeat.accounts)
  accountStates: AccountState[];   // every account the coordinator expects, as this host has it
  doctorFailed: string[];      // repos whose doctor fails here: none of their threads go to this host
  doctorPending?: string[];    // repos whose doctor has not run here yet
  releaseFailed?: string[];    // "<thread>: <error>" for worktrees whose last release failed here; retried every 10 min
  why?: string | null;         // GET /hosts?repo=: why a thread of that repo cannot start here now; null when it can
}

// One Claude account on one host. Expected accounts are every name any host has reported. ok: the token is there and
// usable; held: a usage limit until `until`; unhealthy: the login check fails with it (the check uses the host's first
// account only); absent: expected but no token on this host; disabled: the owner left a <name>.token.disabled there.
export interface AccountState { name: string; state: "ok" | "held" | "unhealthy" | "absent" | "disabled"; until?: number; error?: string }

// GET /usage?since=<ms>: spans since then where ready work (queued threads) waited while no turn or fewer turns ran, and why.
// Reasons: "account hold", "host lost|asleep|refused|draining|reserved|off-window", "floor: disk|memory|cpu", "no ready work",
// "other", and "unknown" where the records cannot tell. A span with several reasons counts toward each.
// holds: accounts a rate-limit report held during the span.
export interface UsageSpan { from: number; to: number; kind: "zero" | "reduced"; queued: number; running: number; reasons: string[]; holds: string[] }
export interface UsageView { since: number; until: number; recordedFrom: number | null; spans: UsageSpan[]; totals: Record<string, number>; lostSec: number; notes: string[] }

// GET/PUT/DELETE /freeze (wd freeze): while set, no thread outside `allow` starts a turn, queued or follow-up, or ends
// by itself (ttl, host lost before its follow-up), and no thread is released, allowed ones neither, so every worktree
// with its .wd-tmp stays. It ends at `until` (two hours after the last PUT) or with DELETE. GET answers null when not frozen.
export interface Freeze { allow: string[]; since: number; note?: string; until?: number }

// GET /queue: what waits for a host and what runs where, across every caller.
// `waiting` says why an entry has not started; null means it starts on the next scheduler tick.
// title: the first line of the prompt of a thread without a tag. title and runner are absent from older coordinators.
export interface QueueEntry { id: string; caller: string; repo: string; tag: string | null; title?: string; runner?: Runner; host: string | null; since: number; waiting: string | null }
export interface QueueView {
  notices?: string[];                                          // GET /notices: paused projects, a database copy that fails
  freeze?: Freeze | null;                                      // absent from coordinators before 0.4.82
  holdUntil: number | null;                                    // usage-limit hold on session-billed starts with a host's own login
  accountHolds: Record<string, number>;                        // accounts held by a usage limit, each until its reset time
  queued: (QueueEntry & MemoryDecision & { priority: boolean; estimateMb: number; memoryReason?: string; expectedStartAt?: number; holds: string | null; prompt: string })[];   // holds: the host kept for it   // in placement order; prompt cut at 500 chars
  followUps: (QueueEntry & { holds?: string; expectedStartAt?: number; count: number; texts: string[] })[];   // sends waiting to start a turn on their thread's host, each cut at 500
  // Finished a turn, worktree kept for a follow-up or a release; not using a slot. lastMessage cut at 600 chars.
  idle: { id: string; caller: string; repo: string; tag: string | null; host: string | null; since: number; turns: number; lastMessage: string | null }[];
  // Callers whose oldest unacknowledged report is over 30 min old; listening: a report stream or webhook is there for it now.
  silentCallers: { caller: string; unacked: number; oldestUnackedReportSec: number; listening: boolean }[];
  hosts: (HostView & {
    // Memory as placement counts it. memTotalMb - memAvailMb (used, by anything) + reservedMb (promised to running turns, not
    // used yet) + memReserveMb (floor) + growthMb (room for a running command to grow) + placeableMb = memTotalMb.
    // placeableMb: what a start can still get; below 0 when the host is over. currentMb: used by wd's turns.
    // chargedMb: kept for wd's turns in all, used or not. Absent: an older coordinator, or a host never seen.
    reservedMb?: number; currentMb?: number; chargedMb?: number; memReserveMb?: number; growthMb?: number; placeableMb?: number;
    threads: { id: string; caller: string; repo: string; tag: string | null; title?: string; runner?: Runner; chargedMb?: number; turn: number; startedAt: number; activity: Step | null;
      cpu: number; currentMb?: number; requestMb?: number; memoryReason?: string; capMb?: number; memPeakMb: number; paused: boolean }[];      // cpu: cores the turn used between its last two heartbeats
    repos: Record<string, string | null>;                      // every repo: why a new thread of it could not start here now, null when it could
  })[];
}

// One step of a turn, summarised from its stream-json events: a tool call ("Bash: bun test"), text claude wrote,
// a tool result ("↳ ..."), or the end. `at` is when the coordinator received it; 0 for events stored before wd recorded that.
export interface Step { at: number; text: string }
// GET /threads/:id/steps?n=&after=: the latest steps of the thread's current (or ?turn=) turn. Pass `next` back as `after`
// to get only newer steps.
export interface Steps { thread: string; turn: number; running: boolean; steps: Step[]; next: number }

// ---- Coordinator -> agent (HTTP on the agent, bearer = host token) ----

export interface StartTurn {
  thread: string; epoch: number; turn: number;
  repoUrl: string; repoId: string; ref: string; branch: string;
  defaultRef?: string;                  // the repo's default branch, which no job is pushed to (absent: a coordinator before 0.4.88; the mirror's HEAD still names one)
  noPush?: boolean;                     // see SubmitRequest
  sessionId: string; resume: boolean;   // claude turn 1: --session-id, later turns: --resume; pi: --session-id every turn
  prompt: string; model?: string; effort?: Effort;
  runner?: Runner;                     // absent = claude
  verdict?: boolean;                   // answer with a Verdict
  billing?: "api" | "session";         // session drops *_API_KEY and uses the stored login; api: the envFile's keys bill the turn (absent: session; agents before 0.4.11 read absent as api)
  account?: string;                    // a session-billed claude turn's account: its token, not the host's login, pays (absent: the host's login)
  memoryMaxMb: number; runtimeMaxSec: number;
  stallSec?: number;   // the coordinator's stall window: a turn that answered and waits only on quiet background tasks ends before it (absent: never)
  cpuQuota?: number;   // cores the turn may use (systemd CPUQuota); absent: no limit
  cpuWeight?: number;  // the unit's systemd CPUWeight, its share under contention, restored on resume; absent (coordinators before 0.4.66): 100
}
export interface StopTurn { thread: string; epoch: number }
// A message for the running claude turn, added to its stream-json input. uuid comes from the send's id, so a retry is not
// added twice; a result's user_message_uuids lists it once claude has taken it. 409: the turn will not take it (stale,
// ending, pi, under 10% of its runtime left), so it waits for a follow-up turn.
export interface Deliver { thread: string; epoch: number; turn: number; uuid: string; text: string }
// Remove worktree + tmp, release lane. The agent first saves unique work (commits pushed, leftovers kept on the host); work it cannot save keeps the worktree and fails the release.
export interface Release { thread: string }
// defaultRef: the branch the command runs on, as origin has it now (absent: a coordinator up to 0.4.94; the mirror's HEAD names one)
export interface DoctorRequest { repoId: string; repoUrl: string; command: string; defaultRef?: string }
export interface DoctorResult { ok: boolean; output: string }   // output tail, 4000 chars

// ---- Agent -> coordinator (HTTP on the coordinator, bearer = host token) ----

export interface Probe {
  os: "linux" | "darwin"; cores: number; memTotalMb: number; memAvailMb: number;
  diskFreePct: number;
  diskFreeBytes?: number; diskTotalBytes?: number;   // absent before 0.4.76; the disk floor is a size, so it needs them
  load1?: number; cpuScore?: number;   // absent from agents before 0.4.0
  cpuBusyPct?: number;   // % of the cores' time busy over the last heartbeat; absent before 0.4.45 and on an agent's first probe
  cpuPressure?: { avg10: number; avg60: number };   // Linux only (/proc/pressure/cpu "some"); absent before 0.4.36
  claudeVersion: string | null; loginOk: boolean; loginError: string | null; loginExpiresAt: number | null;
  piVersion: string | null; piOk: boolean; piError: string | null;   // absent from agents before 0.4.8: all null
  runners?: string[];          // of RUNNERS; absent from agents that run claude and pi only
  codexVersion?: string | null; codexError?: string | null;   // both absent or null: no codex there
  problems: string[];          // anything that should refuse the host, human readable
}
// pushed: the HEAD the turn's last periodic push put on the thread's branch, which a stalled turn's report names
// cpuQuota: cores the unit's CPUQuota allows now (Linux); absent: no quota, macOS, or agents before 0.4.69
// thread-epoch-turn: names a turn's directory and unit on its host, and the turn in Heartbeat.turns.
export const turnKey = (s: { thread: string; epoch: number; turn: number }) => `${s.thread}-${s.epoch}-${s.turn}`;
// memMb: used now; memPeakMb: the most so far.
export interface UnitStatus { extendable?: CommandRuntime & { elapsedMs: number }; thread: string; epoch: number; turn: number; running: boolean; cpuMs: number; memPeakMb: number; memMb?: number; paused?: boolean; pushed?: string; cpuQuota?: number }

// labels and maxThreads come from the agent's own config (agent.json); the coordinator falls back to coord.json if absent.
// accounts: names of the Claude subscription tokens in the agent's accountsDir (<name>.token, from `claude setup-token`).
// disabledAccounts: names with a <name>.token.disabled file there, set aside by the owner; wd never re-enables them.
// turns: every turn (turnKey) the agent is preparing, running, or has not yet reported the end of. A running thread's turn
// missing from it is not on that host. Absent from agents before 0.4.88.
export interface Heartbeat { host: string; agentVersion: string; probe: Probe; units: UnitStatus[]; turns?: string[]; labels?: string[]; maxThreads?: number; accounts?: string[]; disabledAccounts?: string[] }
// Coordinator answers a heartbeat with units to stop (stale epochs, cancelled threads).
// pause/resume: lower these turns to the least CPU weight or restore their own; quota: set these turns' CPUQuota to `cores`.
// Each is sent until the agent reports the turn so. version: the coordinator's; an agent on another one replaces itself with it.
// diskFloorBytes: the disk floor; under it the agent trims the build caches of worktrees without a turn.
// frozen: wd freeze is on; the agent keeps every .wd-tmp (it still trims build caches). Agents before 0.4.82 ignore it, so
// a frozen coordinator sends them no diskFloorBytes.
// version: the release this host was told to run (wd host update), until it reports it. Before 0.4.88 every reply named the coordinator's.
// `update`: the release the host was told to change to. `version` says the same to agents before 0.4.88, which follow it to
// any coordinator's own release; newer ones ignore it, so an older coordinator does not take them along.
export interface HeartbeatReply { extend?: (StopTurn & { turn: number; maxSec: number })[]; stop: StopTurn[]; update?: string; version?: string; pause?: StopTurn[]; resume?: StopTurn[]; quota?: (StopTurn & { cores: number })[]; diskFloorBytes?: number; frozen?: boolean }

export interface EventsBatch {
  host: string; thread: string; epoch: number; turn: number;
  offset: number;               // byte offset of the first line in this batch
  lines: string[];              // raw stream-json lines, each truncated to 8000 chars by the agent
  nextOffset: number;
}
export interface EventsAck { committed: number }  // agent resends from here; stale epoch => 409

export interface TurnEnd {
  runtime?: CommandRuntime;
  host: string; thread: string; epoch: number; turn: number;
  exitCode: number | null;
  kind: "exited" | "oom" | "timeout" | "killed" | "launch-failed" | "lost";
  stderrTail: string;
  result: { isError: boolean; text: string | null; totalCostUsd: number; durationMs: number } | null;
  head: string | null; pushed: boolean; pushError: string | null;
  runner?: string;              // which runner ran; absent from agents before 0.4.88
  usageLimit?: { resetsAt: number | null };   // codex: its session file says a usage limit is reached, and when it resets
  skippedNote?: string;         // paths the worker did not commit, so not pushed
  memPeakMb: number;
}

// GET /agent/threads?host=<name>: ids of the threads the coordinator still holds on that host (not final, or final but not
// yet released). The agent's orphan sweep removes the leftovers of every other thread. 409 while frozen: the sweep removes nothing.
export interface AgentThreads { threads: string[] }

export const AGENT_PORT = 7781;
export const COORD_PORT = 7780;
