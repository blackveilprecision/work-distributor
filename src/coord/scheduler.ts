import { AUTO_MEMORY, MEMORY_HELP, COMMAND_LIMIT_SEC, type CommandRuntime, RUNNERS, type MemoryDecision, type Effort, EFFORTS, FINAL, STALL_CPU, turnKey } from "../shared/types";
import type {
  Probe, Deliver, DoctorRequest, DoctorResult, EventsAck, EventsBatch, Heartbeat, HeartbeatReply, Release, Report, StartTurn,
  StopTurn, SendResponse, SubmitRequest, SubmitResponse, ThreadState, TurnEnd, UnitStatus, HostView, QueueView, Schedule, AccountState, Freeze,
} from "../shared/types";
import type { Config, HostCfg, RepoCfg } from "./config";
import { commandKey, Db, loadOf, pausesOf, threadView, type HostRow, type ThreadRow, type TurnRow } from "./db";
import { MESSAGE_MAX, type Reports } from "./reports";
import { checkVerdict } from "../shared/verdict";
import { steps } from "./steps";
import { parseResult, USAGE_LIMIT } from "../shared/result";
import { category, SAMPLE_MS } from "./usage";
import { knowsWatchdog, newer, VERSION } from "../shared/version";

export class HttpError extends Error { constructor(public status: number, msg: string) { super(msg); } }

// What the coordinator needs from an agent; tests inject a fake.
export interface AgentClient {
  start(host: string, b: StartTurn): Promise<{ ok: boolean; error?: string }>;   // throws when unreachable
  stop(host: string, b: StopTurn): Promise<void>;
  release(host: string, b: Release): Promise<void>;
  doctor(host: string, b: DoctorRequest): Promise<DoctorResult>;
  deliver(host: string, b: Deliver): Promise<boolean>;   // false: refused; throws when unreachable
}

export function httpAgent(hostCfg: (name: string) => HostCfg | undefined): AgentClient {
  const call = async (host: string, path: string, body: unknown, ms: number) => {
    const h = hostCfg(host);
    if (!h) throw new Error(`unknown host ${host}`);
    return fetch(h.url + path, {
      method: "POST", headers: { authorization: `Bearer ${h.token}`, "content-type": "application/json" },
      body: JSON.stringify(body), signal: AbortSignal.timeout(ms),
    });
  };
  const must = async (r: Response) => { if (!r.ok) throw new Error(`agent ${r.status}: ${(await r.text()).slice(0, 300)}`); };
  return {
    async start(host, b) {
      const r = await call(host, "/start", b, 30_000);
      if (r.ok) return { ok: true };
      const error = (await r.text()).slice(0, 2000);
      if (r.status >= 500) throw new Error(`agent ${r.status}: ${error}`);
      return { ok: false, error: error || `agent rejected start (${r.status})` };
    },
    async stop(host, b) { await must(await call(host, "/stop", b, 10_000)); },
    async release(host, b) { await must(await call(host, "/release", b, 60_000)); },
    async doctor(host, b) { const r = await call(host, "/doctor", b, 180_000); await must(r.clone()); return r.json() as Promise<DoctorResult>; },
    async deliver(host, b) { return (await call(host, "/deliver", b, 10_000)).ok; },   // an agent without the route answers 404
  };
}

const DAY = 86_400_000;
const TTL_HOURS = 6;   // an idle thread keeps its worktree (with its build output, often 8-28 GB) this long
// Ends the caller did not ask for. Such a thread keeps its worktree for its ttl like an idle one: released at once, a turn
// killed at its memory cap after 2.5 h of work could not go on, and only its pushed commits were left.
const CUT: ThreadState[] = ["failed", "stalled", "lost"];
// Events (the step log behind `wd tail`) are kept this long after a thread ends; the report keeps the result.
const EVENTS_KEEP = 3 * DAY;
const RELEASE_RETRY_MS = 10 * 60_000;   // a failed release waits this long before cleanup tries it again
// A thread still queued after this long gets one report saying why, unless some host it could run on is only busy.
const QUEUE_WAIT_MS = 15 * 60_000, SILENT_MS = 30 * 60_000;
// fit() reasons that clear by themselves as turns end or a check runs; any other reason needs someone to act.
export const BUSY = /^(full \d|memory |cpu |load [\d.]+ > |\d+ paused turns? resume|waiting for a heartbeat|held for |doctor not run yet$|frozen$|project paused$)/;
// A drain, a reservation and the freeze each end this long after they were last set, so that a forgotten one cannot stop work for days.
export const HOLD_MS = 2 * 3600_000;
// The oldest database copy that is no news: two runs may fail (coord/backup.ts).
const BACKUP_OLD_MS = 15 * 60_000;
// The host-login hold keeps its pre-account key, so a hold armed before an upgrade still holds after it.
export const holdKey = (account: string) => (account ? `hold:${account}` : "hold_until");
const DEFAULT_MB = { small: 2048, heavy: 8192 }, HEAVY_SEEN = 5;
// CPU request in cores until HEAVY_SEEN turns of the repo and size are measured.
const DEFAULT_CPU = { small: 1, heavy: 4 };
// A command that ran shorter or used less than this (a failed start, a sleep that polls) says nothing about a build's CPU.
const COMMAND_SAMPLE = { ms: 60_000, cores: 0.1 };
// The least quota of a command on a held host: a test run sizes its workers from the quota it started with.
const COMMAND_HELD_CPU = 2;
const heldCpu = (request: number, max: number, command: boolean) => Math.min(Math.max(request, command ? COMMAND_HELD_CPU : 0), max);
// CPU pressure is overload only while the host is also this busy (%): tasks throttled at their unit's quota count as
// waiting, so a host with idle cores read 65-81% pressure.
const BUSY_PCT = 90;
// The disk floor in bytes: the larger of a fixed size and a share of the disk, so a big disk keeps no more than it needs.
const diskFloor = (p: Probe, f: Config["floors"]) => Math.max(f.diskFreeGb * 1e9, (p.diskTotalBytes ?? 0) * f.diskFreePct / 100);
const overloaded = (p: Probe, avg: number, floor: number) => avg >= floor && (p.cpuBusyPct ?? 100) >= BUSY_PCT;
// Once a turn on a host has been paused this long, every turn there gets a quota of its request instead of twice it, so the
// pressure can drop and the paused turns resume: two turns using their 2x on 12 cores kept four paused for good.
const PAUSE_HOLD_MS = 10 * 60_000;
const p90 = (v: number[]) => (v.sort((a, b) => a - b), v.length ? v[Math.ceil(0.9 * v.length) - 1] : 0);
const median = (v: number[]) => (v.sort((a, b) => a - b), v.length ? (v[(v.length - 1) >> 1] + v[v.length >> 1]) / 2 : 0);
const coldMb = (size: string | null) => size === "heavy" ? 16384 : 8192;   // a command nothing is known about
// With no run of its own, a command is charged this many times the repo's p90, between these bounds; its cap stays coldMb.
const REPO_START = { times: 1.5, minMb: 4096 };
const SETTLE_MS = 5 * 60_000;
const USE_MS = 10 * 60_000, USE_GAP_MS = 60_000;   // how long a command's recent use looks back; a longer silence starts it again
// What a running command is charged for. A fixed amount or a burst: its whole cap until it exits. An automatic one: its
// estimate; its whole cap once it outgrew that; and after SETTLE_MS at most 1.5 times the most it used in the last USE_MS
// (not with holdMemory), because a build that misses the cache has normally grown by then. `recent` is null until that
// long has been seen: then its peak so far counts, or its whole cap if it outgrew its estimate, as it may still be growing.
// Slot.growth covers those that grow later.
function commandReserve(u: { est_mb: number; mem_max: number; mem_peak: number; hold_mem: number | null; mem_min: number | null; mem_burst: number | null }, ranMs: number, recent: number | null) {
  const cap = Math.max(u.mem_max, u.est_mb);
  if (u.mem_min === null || u.mem_burst) return cap;
  const outgrown = u.mem_peak > u.est_mb, most = outgrown ? cap : u.est_mb, use = recent || (outgrown ? 0 : u.mem_peak);
  return !u.hold_mem && use && ranMs >= SETTLE_MS ? Math.min(most, Math.ceil(1.5 * use)) : most;
}
type Sized = Pick<ThreadRow, "repo" | "size"> & Partial<Pick<ThreadRow, "runner" | "mem_mb" | "mem_min" | "mem_group" | "mem_key" | "mem_burst" | "id" | "state">>;
// leastCapMb: a cap the host must be able to give, however low the charge.
export type Est = MemoryDecision & { burst?: number; mb: number; capMb?: number; minMb?: number; leastCapMb?: number; cpu: number };
// growth: what a command may still grow past its charge (its cap less its charge). released: how much lower that charge is
// because of its recent use (commandReserve); 0 for one about to start.
type Grow = { growth: number; released: number };
// The room a host keeps for growth: all of the job that may grow most, and what one other released. Of no other job more than
// it released, so this never asks for more than charging every job by its peak and keeping room for one would.
export const growthRoom = (l: Grow[]) => {
  const [most, ...rest] = [...l].sort((a, b) => b.growth - a.growth || a.released - b.released);
  return (most?.growth ?? 0) + Math.max(0, ...rest.map((g) => g.released));
};
const starting = (f: { mb: number; capMb?: number }): Grow => ({ growth: (f.capMb ?? f.mb) - f.mb, released: 0 });
// What a start takes from a hold's spare: its memory, and what it adds to the growth the hold already allows for.
const lent = (f: Fit, hold: { growth: Grow[] }) => f.mb + growthRoom([...hold.growth, starting(f)]) - growthRoom(hold.growth);
type Fit = { mb: number; capMb: number; score: number; freeMb: number };
type Anchor = { host: string; thread: string; baseline: string[]; expected?: number; lendUntil?: number; loans?: string[] };
type Hold = Anchor & { spare: number; growth: Grow[]; slots: number; cores: number };   // spare: MB the holder can lend and still fit
// off: why the host's schedule stops starts now (offWhy), or null.
// growth: one entry per running turn, for growthRoom().
type Slot = { row: HostRow; hb: Heartbeat; max: number | null; drain: boolean; older: string | null; reserve: string | null; off: string | null; sched: Schedule | null; run: number; last: number;
  doctors: Map<string, { ok: number; output: string }>; reserved: number; growth: Grow[]; currentMb: number; releases: Map<string, Grow & { mb: number; cpu: number; thread: string; started: number }>; cpu: number; paused: number };
// A thread's place in the plan: the host it starts on next tick (null: none), each host's reason when not, the host it holds.
type Placed = { t: ThreadRow; est: Est; host: Slot | null; why: Record<string, string>; holds: string | null; expectedStartAt?: number };
const whyText = (why: Record<string, string>) => Object.entries(why).map(([n, w]) => `${n}: ${w}`).join("; ") || "no host has reported";
// What a host has left for new work.
const placeable = (s: Slot, memReserveMb: number) => s.hb.probe.memAvailMb - s.reserved - growthRoom(s.growth) - memReserveMb;
const titleOf = (t: ThreadRow) => (t.tag ? undefined : t.prompt?.trim().split("\n")[0]!.slice(0, 80) || undefined);

const HHMM = /^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/;
// PUT /hosts/:name/schedule's body as stored; tz defaults to the coordinator's zone.
export function parseSchedule(b: any): Schedule {
  const off = String(b?.off ?? "");
  if (!HHMM.test(off) || off.slice(0, 5) === off.slice(6)) throw new HttpError(400, "off is HH:MM-HH:MM (24-hour clock, two different times)");
  const tz = b.tz ?? Intl.DateTimeFormat().resolvedOptions().timeZone, marginMin = b.marginMin ?? 60;
  try { new Intl.DateTimeFormat("en", { timeZone: tz }); } catch { throw new HttpError(400, `unknown time zone ${tz}`); }
  if (!Number.isInteger(marginMin) || marginMin < 0 || marginMin >= 1440) throw new HttpError(400, "marginMin is a whole number of minutes, 0 to 1439");
  return { off, tz, marginMin };
}
// Search elapsed minutes, so skipped and repeated local times have their actual length.
// Placement checks the same schedule for every queued thread. Share the scan for one minute.
const offIn = new Map<string, number>();
let scannedAt = -1;
export function offWhy(s: Schedule, now: number): string | null {
  const minute = Math.floor(now / 60000), key = s.tz + "/" + s.off;
  if (minute !== scannedAt) { offIn.clear(); scannedAt = minute; }
  let left = offIn.get(key);
  if (left === undefined) {
    const fmt = new Intl.DateTimeFormat("en-GB", { timeZone: s.tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    const start = s.off.slice(0, 5), end = s.off.slice(6);
    // A spring gap can skip a whole daily window. Include the next day as well.
    for (left = 0; left < 3 * 1440; left++) {
      const at = fmt.format((minute + left) * 60000);
      if (start < end ? at >= start && at < end : at >= start || at < end) break;
    }
    offIn.set(key, left);
  }
  if (!left) return `off ${s.off}`;
  return left < s.marginMin ? `off ${s.off} in ${left} min, no start within ${s.marginMin} min of it` : null;
}

// The key of the one usage-limit hold of all hosts' Codex login: it takes an account's place, but no account can have this name.
const CODEX = "@codex", CODEX_BACKOFF_MIN = [15, 30, 60];
// "16G" or "512M" in MB, "2h", "30m" or "90s" in seconds; 0 when it is not one.
const amount = (v: unknown, re: RegExp, units: Record<string, number>) => {
  const m = typeof v === "string" ? re.exec(v) : null;
  return m ? Math.round(Number(m[1]) * units[m[2]!.toLowerCase()]!) : 0;
};
const seconds = (v: unknown) => amount(v, /^(\d+(?:\.\d+)?)([smh])$/, { s: 1, m: 60, h: 3600 });
// The last sample is a lower bound on elapsed time. Extrapolating it could understate
// the time still needed before shutdown. Agent and coordinator clocks may disagree.
const validElapsed = (ms: number) => Number.isSafeInteger(ms) && ms >= 0;
const commandOff = (s: Schedule, now: number, remaining: number) =>
  offWhy({ ...s, marginMin: Math.max(s.marginMin, Math.ceil(remaining / 60) + 5) }, now);
// A coordinator before 0.4.90 starts what it does not know as claude: this label, which no host has, keeps such a thread
// queued there if one is ever put back on this database. fit() leaves it out.
const SINCE = "wd>=0.4.90";
// The newest stored output of a command turn; the host's file has all of it.
const OUTPUT_KEEP = 2 << 20;

// A turn its host leaves out of its heartbeats this long never started there, or is gone; and how often in a row that is tried again.
const MISSING_MS = 60_000, UNSTARTED_MAX = 5;
const ONCE_LOST_MS = 10 * 60_000;   // a run-once thread outlives this much silence from its host, since nothing resumes it
const NO_ANSWER = "no answer to its start";
const RESUME_PROMPT = "You were interrupted by a host restart. Continue where you left off.";
const ISFINAL = (s: string) => FINAL.includes(s as ThreadState);
// A send's uuid in the turn's input, and back: results list the uuids claude has read.
const UUID = "00000000-0000-4000-8000-";
const sendUuid = (id: number) => UUID + id.toString(16).padStart(12, "0");

// The scheduler and the state transitions the API triggers live together so every
// change to a thread goes through the same few helpers (finish, launch).
export class Scheduler {
  private busy = false;
  private docWork = new Set<Promise<unknown>>();
  private docKeys = new Set<string>();
  private readonly started: number;
  // Send id -> the turn ("epoch-turn") it was offered to, and whether that turn took it. Lost on a restart, which only
  // offers each send again: the agent adds a uuid to a turn's input once.
  private offered = new Map<number, { turn: string; ok: boolean }>();
  // Thread -> its last failed release, until one goes through. Lost on a restart, which only means an earlier retry.
  private releaseFailed = new Map<string, { host: string; error: string; at: number }>();
  // turnKey -> since when its host's heartbeats leave the turn out. Lost on a restart, which only starts the wait again.
  private missing = new Map<string, number>();
  // Host -> turnKey -> what the turn used lately: since when it is watched, and its readings of the last USE_MS that no later
  // one reached, so the first is the highest. Lost on a restart, which only keeps the charge at the peak for USE_MS.
  // shortcut: one reading per heartbeat, so a shorter spike under the peak is missed; have the agent send the most since its last one if that matters.
  private used = new Map<string, Map<string, { since: number; at: number; top: { at: number; mb: number }[] }>>();
  constructor(public db: Db, public cfg: Config, public agent: AgentClient, public reports: Reports, public now: () => number = Date.now) { this.started = now(); }

  // Hosts and repos: coord.json entries plus the ones registered through the API. Read on every use, so a registration takes effect at once; coord.json wins on a clash.
  hostCfgs(): Record<string, HostCfg> { return { ...this.db.regHosts(), ...this.cfg.hosts }; }
  hostCfg(name: string): HostCfg | undefined { const h = this.hostCfgs(); return Object.hasOwn(h, name) ? h[name] : undefined; }
  repos(): Record<string, RepoCfg> { return { ...this.db.regRepos(), ...this.cfg.repos }; }
  repo(id: string): RepoCfg | undefined { const r = this.repos(); return Object.hasOwn(r, id) ? r[id] : undefined; }

  // ---- caller operations ----
  // Coordinator-managed resources override heartbeat labels, including on excluded hosts.
  labelsFor(repo: string | undefined, host: string, advertised: string[]) {
    const resources = this.cfg.placement?.resources;
    const registered = this.hostCfgs();
    const allowed = this.cfg.placement?.hostLabels;
    const labels = advertised.filter(l => !(resources && Object.hasOwn(resources, l)) &&
      (l === host || (!Object.hasOwn(registered, l) && (!allowed || (Object.hasOwn(allowed, host) && allowed[host]!.includes(l))))));
    if (resources && repo) for (const [label, r] of Object.entries(resources))
      if (!Object.hasOwn(registered, label) && r.repos.includes(repo) && r.hosts.includes(host)) labels.push(label);
    return labels;
  }

  validateRequirements(id: string, labels: string[], source: "job" | "repository", operator = false) {
    if (!Array.isArray(labels) || labels.some(l => typeof l !== "string" || !l.trim() || l === SINCE))
      throw new HttpError(400, "requires must be an array of capability labels");
    const resources = this.cfg.placement?.resources;
    if (resources && labels.some(l => Object.hasOwn(resources, l) && (!resources[l]!.repos.includes(id) || this.hostCfg(l))))
      throw new HttpError(403, "Resource unavailable for this repository");
    if (this.cfg.placement?.automaticOnly && labels.some(l => this.hostCfg(l)))
      throw new HttpError(403, "WD chooses the host. Remove host names and make inputs available on eligible workers.");
    const allowed = this.cfg.placement?.hostLabels;
    if (allowed && labels.some(l => !this.hostCfg(l) && !Object.hasOwn(resources ?? {}, l) &&
        !Object.values(allowed).some(list => list.includes(l))))
      throw new HttpError(403, "Unknown placement label. Omit requirements or use an approved capability.");
    const policy = this.cfg.placement?.capabilities;
    if (!policy || !Object.hasOwn(policy, id)) return;
    const hosts = this.hostCfgs();
    for (const label of labels) {
      if (Object.hasOwn(hosts, label) ? !operator : !policy[id]!.includes(label))
        throw new HttpError(403, "Placement restricted by " + source + " requirement " + JSON.stringify(label) + ". Approved capabilities: " + (policy[id]!.join(", ") || "none"));
    }
  }

  submit(r: SubmitRequest, operator = false): SubmitResponse {
    if (!r?.caller || typeof r.caller !== "string") throw new HttpError(400, "caller is required");
    if (!r.prompt || typeof r.prompt !== "string") throw new HttpError(400, "prompt is required");
    const repo = this.repo(r.repo);
    if (!repo) throw new HttpError(400, `unknown repo ${r.repo}`);
    const job = r.requires ?? [], repository = repo.requires ?? [];
    this.validateRequirements(r.repo, repository, "repository");
    this.validateRequirements(r.repo, job, "job", operator);
    let placement: SubmitResponse["placement"];
    if (this.cfg.placement?.automaticOnly && [r.memory, r.memoryOverride, r.memoryReason, r.memoryBurst, r.size, r.holdMemory].some(v => v !== undefined))
      throw new HttpError(403, "WD sizes commands automatically. Omit all memory flags (including size and hold-memory) and keep the command stable across revisions.");
    if (job.length || repository.length || operator) {
      const hosts = this.hostCfgs(), names = Object.keys(hosts), labels = [...job, ...repository];
      const pinned = labels.some(l => Object.hasOwn(hosts, l));
      const named = job.filter(l => Object.hasOwn(hosts, l)).length;
      if (operator && (r.memoryOverride === undefined || named > 0) &&
          (!r.once || typeof r.tag !== "string" || !r.tag.trim() || named !== 1))
        throw new HttpError(400, "Operator submission needs one named host, --once and a diagnostic or deployment --tag");
      // Report label coverage separately from transient availability, load and runner readiness.
      const matchingHosts = names.filter(name => {
        const row = this.db.host(name);
        const advertised = (row ? (JSON.parse(row.hb) as Heartbeat).labels : undefined) ?? hosts[name]?.labels ?? [];
        const available = this.labelsFor(r.repo, name, [name, ...advertised]);
        return labels.every(l => available.includes(l));
      }).length;
      placement = { job, repository, pinned, matchingHosts, registeredHosts: names.length };
    }
    // Workers push their branch, and wd does too: only a merge puts work on the default branch.
    if (r.branch === repo.defaultRef) throw new HttpError(400, `branch ${r.branch} is the repo's default branch: name another, or none for wd/<id>`);
    if (r.runner && !RUNNERS.includes(r.runner)) throw new HttpError(400, `runner is one of ${RUNNERS.join(", ")}`);
    const command = r.runner === "command", codex = r.runner === "codex";
    if (r.verdict != null && typeof r.verdict !== "boolean") throw new HttpError(400, "verdict is true or false");
    if (r.verdict && (command || r.runner === "pi")) throw new HttpError(400, "verdict is for claude and codex");
    if (command && (r.model || r.effort || r.billing === "api")) throw new HttpError(400, "a command takes no model, effort or api billing");
    if (codex && r.billing === "api") throw new HttpError(400, "codex bills its own login: billing is session only");
    if (!command && (r.memory != null || r.maxTime != null)) throw new HttpError(400, "memory and maxTime are for --runner command");
    if (r.memory !== undefined && (typeof r.memory !== "string" || !AUTO_MEMORY.test(r.memory)))
      throw new HttpError(400, MEMORY_HELP);
    const fixed = r.memoryOverride !== undefined;
    if (fixed && !operator) throw new HttpError(403, "Only an operator can override memory. Omit --memory-override for automatic sizing.");
    if (fixed && (!command || r.memory !== undefined))
      throw new HttpError(400, "memoryOverride requires --runner command without --memory");
    if (fixed ? typeof r.memoryReason !== "string" || !r.memoryReason.trim() || r.memoryReason.length > 256 : r.memoryReason !== undefined)
      throw new HttpError(400, "Use --memory-override and --memory-reason together (1-256 characters)");
    const auto = command && !fixed;
    const group = auto && r.memory?.startsWith("auto:") ? r.memory.slice(5) : null;
    // Persist both bounds so queued commands survive restarts and older coordinators see a safe fixed cap.
    const key = command ? commandKey(r.prompt) : null;
    const learned = auto ? this.memory(r.repo, r.size ?? "small", "command", group, key, r.memoryBurst !== undefined) : null;
    const memMb = learned ? learned.mb :
      command ? amount(r.memoryOverride, /^(\d+(?:\.\d+)?)\s*([MG])B?$/i, { m: 1, g: 1024 }) : null;
    if (fixed && (!Number.isSafeInteger(memMb) || memMb! <= 0))
      throw new HttpError(400, "memoryOverride needs a positive size in M or G");
    const burst = r.memoryBurst === undefined ? null : amount(r.memoryBurst, /^(\d+(?:\.\d+)?)\s*([MG])B?$/i, { m: 1, g: 1024 });
    if (burst !== null && (!auto || !Number.isSafeInteger(burst) || burst <= 0))
      throw new HttpError(400, "memoryBurst requires automatic command memory and a positive size");
    const maxSec = r.maxTime != null ? seconds(r.maxTime) : null;
    if (maxSec === 0 || (maxSec !== null && !Number.isSafeInteger(maxSec * 1000))) throw new HttpError(400, 'maxTime is a time as "2h", "30m" or "90s"');
    // A command and a verdict run once and push nothing. What a command holds while it runs: commandReserve().
    const once = r.once || r.verdict || command, noPush = r.noPush || r.verdict || command, holdMemory = r.holdMemory;
    if (r.effort && !EFFORTS.includes(r.effort)) throw new HttpError(400, `effort is one of ${EFFORTS.join(", ")}`);
    // `--tag --size=heavy` parses as the tag "--size=heavy" and silently drops the flag.
    if (r.tag?.startsWith("-")) throw new HttpError(400, `tag ${JSON.stringify(r.tag)} starts with "-": was it meant as a flag?`);
    // shortcut: callers still send the removed per-caller limits maxPerHost and maxRunning, so they are ignored rather than
    // refused (the CLI flags too); drop this note and those flags once callers stop sending them.
    if (r.maxLoad != null && !(typeof r.maxLoad === "number" && r.maxLoad >= 0)) throw new HttpError(400, "maxLoad is a number, 0 or more");
    for (const k of ["once", "holdMemory", "noPush"] as const) if (r[k] != null && typeof r[k] !== "boolean") throw new HttpError(400, `${k} is true or false`);
    const id = crypto.randomUUID().slice(0, 8), t = this.now(), pr = r.priority ? 1 : 0;
    this.db.run(
      `INSERT INTO threads(id,caller,repo,ref,branch,tag,prompt,model,runner,billing,effort,requires,size,priority,ttl_hours,max_load,once,hold_mem,no_push,verdict,mem_mb,mem_group,mem_min,mem_key,mem_burst,mem_reason,max_sec,state,session_id,created,updated)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'queued',?,?,?)`,
      id, r.caller, r.repo, r.ref ?? repo.defaultRef, r.branch ?? `wd/${id}`, r.tag ?? null, r.prompt, r.model ?? null,
      r.runner ?? null, r.billing ?? "session", r.effort ?? null, JSON.stringify([...(r.requires ?? []), ...(command || codex || r.verdict ? [SINCE] : [])]), r.size ?? null, pr, r.ttlHours ?? null,
      r.maxLoad ?? null, once ? 1 : null, holdMemory ? 1 : null, noPush ? 1 : null, r.verdict ? 1 : null, memMb, group, learned?.minMb ?? null, key, burst, r.memoryReason?.trim() ?? null, maxSec,
      codex ? "" : crypto.randomUUID(), t, t);   // codex numbers its session itself: see onEvents
    const ahead = 1 + this.waiting(this.anchor()).filter(row => row.state === "queued").findIndex(row => row.id === id);
    return { id, position: ahead, placement, ...(command ? { memoryMb: memMb!, memorySource: learned?.memorySource ?? "fixed", memorySamples: learned?.memorySamples ?? 0 } : {}) };
  }

  get(id: string) {
    const t = this.db.thread(id);
    if (!t) throw new HttpError(404, "no such thread");
    return t;
  }

  // A send to a running claude turn is written into it (delivered); it stays in sends until a result lists it, so one the
  // turn never read becomes a follow-up. now: stop a running turn (background work included) so this follow-up starts
  // at once, resuming the same session. The stopped turn pushes nothing; its commits go out when the follow-up's turn ends.
  async send(id: string, text: string, now = false): Promise<SendResponse> {
    let t = this.get(id);
    if (!text) throw new HttpError(400, "text is required");
    if (t.once) throw new HttpError(409, "this thread was submitted to run once: it takes no messages");
    if (CUT.includes(t.state)) t = this.revive(id);
    if (!["queued", "running", "idle"].includes(t.state)) throw new HttpError(409, `cannot send to a ${t.state} thread`);
    const interrupt = now && t.state === "running";
    if (interrupt) text = `(The caller stopped your previous turn, and any background work it had running, to send this.)\n\n${text}`;
    const sid = this.db.run("INSERT INTO sends(thread,text,created) VALUES(?,?,?)", id, text, this.now()).lastInsertRowid as number;
    if (interrupt) {
      void this.kill(t, "interrupted");   // the epoch moves on at once; the agent's stop is best effort, like cancel's
      this.db.setThread(id, { state: "idle", idle_at: this.now(), reason: "interrupted by caller" });
    }
    const delivered = !interrupt && t.state === "running" && await this.offer(t, sid, text);
    return { queued: this.db.get<{ c: number }>("SELECT COUNT(*) c FROM sends WHERE thread=?", id)!.c, state: delivered ? "delivered" : "queued" };
  }

  private async offer(t: ThreadRow, sid: number, text: string): Promise<boolean> {
    const turn = `${t.epoch}-${t.turns}`;
    if ((t.runner ?? "claude") !== "claude" || !t.host || this.offered.get(sid)?.turn === turn) return false;
    this.offered.set(sid, { turn, ok: false });
    try {
      const ok = await this.agent.deliver(t.host, { thread: t.id, epoch: t.epoch, turn: t.turns, uuid: sendUuid(sid),
        text: `(A message from the caller, sent while you work on this task:)\n\n${text}` });
      this.offered.set(sid, { turn, ok });
      return ok;
    } catch { this.offered.delete(sid); return false; }   // unreachable: the next tick offers it again
  }

  // Sends to running turns not offered yet: ones that came in while the agent was unreachable, or before a restart.
  private async deliveries() {
    for (const r of this.db.all<ThreadRow & { sid: number; text: string }>(
      "SELECT t.*, s.id sid, s.text text FROM sends s JOIN threads t ON t.id=s.thread WHERE t.state='running' ORDER BY s.id")) await this.offer(r, r.sid, r.text);
  }

  async cancel(id: string) {
    const t = this.get(id);
    if (ISFINAL(t.state)) return t;
    if (t.state === "running") await this.kill(t, "killed");
    this.finish(id, "cancelled", "cancelled by caller", t.state === "running" ? pausesOf(this.db, id, t.turns) : {});
    return this.get(id);
  }

  // Undo a failed, stalled or lost end whose worktree is still there: the thread is idle again with its session, branch and
  // epoch, and the next send resumes it. Its follow-ups went when it ended, so they have to be sent again.
  revive(id: string) {
    const t = this.get(id);
    if (t.once) throw new HttpError(409, "this thread was submitted to run once: submit a new one");
    if (!CUT.includes(t.state) || !this.resumable(t)) throw new HttpError(409, `only a failed, stalled or lost thread that ran and is not released can go on (this one is ${t.state}${t.released ? ", released" : ""})`);
    this.db.setThread(id, { state: "idle", idle_at: this.now(), final_at: null, reason: "revived by caller" });
    return this.get(id);
  }

  // Its worktree is there with a session in it: not released, and some turn got past its launch.
  private resumable(t: ThreadRow) {
    return !t.released && !!t.host && this.began(t.id);
  }
  private began(id: string) { return !!this.db.get("SELECT 1 FROM turns WHERE thread=? AND kind NOT IN ('launch-failed','never-started')", id); }

  runtime(t: ThreadRow) {
    const u = t.runner === "command" && this.db.turn(t.id, t.turns);
    if (!u || !u.command_start || !u.confirmed_sec || !u.requested_sec) return;
    const host = t.state === "running" && t.host && this.db.host(t.host);
    let elapsedMs: number | undefined;
    if (host && this.now() - host.seen <= this.cfg.lostAfterSec * 1000 && u.host === t.host && u.epoch === t.epoch && !u.ended) {
      const hb: Heartbeat = JSON.parse(host.hb);
      const live = hb.units.find(x => x.thread === t.id && x.epoch === t.epoch && x.turn === t.turns && x.running)?.extendable;
      if (hb.probe.os === "linux" && live && live.startedAt === u.command_start && live.maxSec === u.confirmed_sec && validElapsed(live.elapsedMs))
        elapsedMs = live.elapsedMs;
    }
    return { startedAt: u.command_start, elapsedMs, maxSec: u.confirmed_sec, requestedSec: u.requested_sec,
      pending: t.state === "running" && !u.ended && u.requested_sec > u.confirmed_sec };
  }

  extend(id: string, maxTime: unknown) {
    const t = this.get(id), total = seconds(maxTime), now = this.now();
    if (!total || total > COMMAND_LIMIT_SEC) throw new HttpError(400, "maxTime must be a positive total up to 168h");
    if (t.runner !== "command" || t.state !== "running" || !t.host) throw new HttpError(409, "requires a running command");
    const r = this.runtime(t);
    if (r?.elapsedMs === undefined)
      throw new HttpError(409, "no live Linux command watchdog confirmed by this agent; older jobs and macOS jobs have fixed limits");
    if (total < r.requestedSec) throw new HttpError(409, "cannot shorten the requested runtime");
    if (total === r.requestedSec) return r;
    if (r.pending) throw new HttpError(409, "wait for the pending extension to be confirmed");
    if (r.elapsedMs >= r.maxSec * 1000) throw new HttpError(409, "command deadline passed");
    const anchor = this.anchor();
    if (anchor?.loans?.includes(id) && anchor.lendUntil &&
        now + total * 1000 - r.elapsedMs + 60000 > anchor.lendUntil)
      throw new HttpError(409, "extension would overlap a protected start");
    const sched = this.schedule(t.host), why = sched && commandOff(sched, now, total - r.elapsedMs / 1000);
    if (why) throw new HttpError(409, why);
    this.db.run("UPDATE turns SET requested_sec=? WHERE thread=? AND n=?", total, id, t.turns);
    return this.runtime(t)!;
  }

  // Only the watchdog can acknowledge a limit. A turn end can carry the last ack between heartbeats.
  private confirm(u: TurnRow, r: CommandRuntime) {
    if (!u.requested_sec || !Number.isSafeInteger(r.startedAt) || Number(r.startedAt) <= 0 ||
        (u.command_start && u.command_start !== r.startedAt) || r.maxSec !== u.requested_sec) return;
    if (r.maxSec !== u.confirmed_sec)
      this.db.run("UPDATE turns SET command_start=?, confirmed_sec=? WHERE thread=? AND n=?", r.startedAt, r.maxSec, u.thread, u.n);
  }

  // Priority orders the queue and which turns an overloaded host pauses last, so it can change until the thread ends.
  setPriority(id: string, on: boolean) {
    const t = this.get(id);
    if (ISFINAL(t.state)) throw new HttpError(409, `a ${t.state} thread's priority cannot change`);
    this.db.setThread(id, { priority: on ? 1 : 0 });
    return this.get(id);
  }

  // Read at each turn's launch, so a running turn keeps what it started with and the change applies from the next one.
  setBilling(id: string, billing: "api" | "session") {
    const { runner } = this.get(id);
    if (billing === "api" && (runner === "codex" || runner === "command")) throw new HttpError(400, `a ${runner} thread takes no api billing`);
    this.db.setThread(id, { billing });
    return this.get(id);
  }

  async release(id: string) {
    const t = this.get(id);
    if (this.freeze()) throw new HttpError(409, "frozen: nothing is released until wd freeze --undo");
    if (t.state === "queued" || t.state === "running") throw new HttpError(409, `cancel a ${t.state} thread instead`);
    if (t.state === "idle") this.finish(id, "done", null, {}, false);   // the caller asked for it: no report to ack
    await this.free(this.get(id));
    return this.get(id);
  }

  // The end is a key of its own, with the hold it is for: a coordinator before 0.4.88 still reads the hold, and one it sets
  // does not take over an older one's end. Nor does one set again with the same value: an end already past when this
  // coordinator started counts as none, so a hold that ran out while it was off gets two more hours.
  setHold(k: string, v: string) { this.db.tx(() => { this.db.setMeta(k, v); this.db.setMeta(`ends:${k}`, `${this.now() + HOLD_MS} ${v}`); }); }
  endHold(k: string) { this.db.run("DELETE FROM meta WHERE k IN (?,?)", k, `ends:${k}`); }
  holdEnds(k: string) {
    const v = this.db.meta(k), end = this.db.meta(`ends:${k}`), i = end?.indexOf(" ") ?? -1;
    const at = v !== null && end && end.slice(i + 1) === v ? Number(end.slice(0, i)) : null;
    return at !== null && at > this.started ? at : null;
  }
  private holds() {
    for (const { k, v } of this.db.all<{ k: string; v: string }>("SELECT k, v FROM meta WHERE k='freeze' OR k LIKE 'drain:%' OR k LIKE 'reserve:%'")) {
      const end = this.holdEnds(k);
      if (end === null) this.setHold(k, v);   // set by a coordinator before 0.4.88
      else if (end <= this.now()) { this.endHold(k); console.log(`${k} ended: not renewed within two hours`); }
    }
  }

  // A paused project starts no turn until the pause is lifted; unlike a hold it has no end, so every status names it.
  paused(repo: string) { return this.db.meta(`pause:${repo}`) !== null; }
  notices(): string[] {
    const at = (ms: number) => new Date(ms).toISOString(), host = this.cfg.backupHost, last = Number(this.db.meta("backup") ?? 0);
    const out = this.db.all<{ k: string; v: string }>("SELECT k, v FROM meta WHERE k LIKE 'pause:%' ORDER BY k").map(({ k, v }) => {
      const repo = k.slice(6), p = JSON.parse(v) as { since: number; note?: string };
      return `PAUSED: ${repo} since ${at(p.since)}${p.note ? ` (${p.note})` : ""}, starts no turn until wd pause ${repo} --undo`;
    });
    if (host && this.now() - Math.max(last, this.started) > BACKUP_OLD_MS) out.push(`NO DATABASE COPY on ${host} ${last ? `since ${at(last)}` : "yet"}: ${this.backupError ?? "none tried"}`);
    return out;
  }
  backupError: string | null = null;

  freeze(): Freeze | null { const v = this.db.meta("freeze"), until = this.holdEnds("freeze"); return v ? { ...JSON.parse(v), ...(until ? { until } : {}) } : null; }
  // A frozen thread neither starts a turn nor ends by itself until the freeze ends.
  frozen(id: string) { const f = this.freeze(); return !!f && !f.allow.includes(id); }

  // A turn lost with its host (a reboot, a power-off): resume once on the same host when it is back, through the sends path.
  // A resume turn lost again means something other than a reboot is wrong. Removing the host (wd host rm) ends it lost.
  private resumeLost(id: string, now: number, o: Partial<Report>, andLeft = (reason: string) => reason) {
    const t = this.get(id);
    this.db.run("UPDATE turns SET error=? WHERE thread=? AND n=?", "host-restart", id, t.turns);
    if (t.once) return this.finish(id, "lost", andLeft("lost: the turn is gone from its host"), o);
    if (this.db.get<{ kind: string }>("SELECT kind FROM turns WHERE thread=? AND n<? AND kind<>'never-started' ORDER BY n DESC", id, t.turns)?.kind === "lost") return this.finish(id, "lost", andLeft("lost twice"), o);
    this.db.setThread(id, { state: "idle", idle_at: now, reason: "host-restart: resuming" });
    this.db.run("INSERT INTO sends(thread,text,created) VALUES(?,?,?)", id, RESUME_PROMPT, now);
    this.reports.add(id, "turn", { ...o, reason: andLeft("host-restart: resuming") });
  }

  // Whether anything was ever heard from a running turn: events, or a heartbeat with it among the units.
  private heard(t: ThreadRow) {
    return this.db.turn(t.id, t.turns)?.cpu_at != null || !!this.db.get("SELECT 1 FROM events WHERE thread=? AND turn=?", t.id, t.turns);
  }

  // A turn that never really started: its record stays, its messages go back, and the thread waits for a start again, on
  // any host when no turn of it ever ran. The epoch moves on, so whatever its host still does with it is stale.
  private unstarted(t: ThreadRow, why: string) {
    const u = this.db.turn(t.id, t.turns)!, ran = this.began(t.id);
    this.db.run("UPDATE turns SET ended=?, kind='never-started', error=? WHERE thread=? AND n=?", this.now(), why, t.id, t.turns);
    for (const s of JSON.parse(u.taken ?? "[]")) this.db.run("INSERT OR IGNORE INTO sends(id,thread,text,created) VALUES(?,?,?,?)", s.id, t.id, s.text, s.created);
    // A new session id: the old one may be in use after all, and claude refuses to start a second session under it.
    this.db.setThread(t.id, { epoch: t.epoch + 1, reason: null, ...(ran ? { state: "idle", idle_at: this.now() } : { state: "queued", host: null, session_id: t.runner === "codex" ? "" : crypto.randomUUID() }) });
    const { c } = this.db.get<{ c: number }>(`SELECT COUNT(*) c FROM turns WHERE thread=?1 AND kind='never-started'
      AND n>(SELECT IFNULL(MAX(n),0) FROM turns WHERE thread=?1 AND kind<>'never-started')`, t.id)!;
    if (c >= UNSTARTED_MAX) this.finish(t.id, "failed", `never started, ${c} times in a row; last on ${t.host}: ${why}`);
  }

  // The turns a host should have and does not list. Out of its heartbeats for MISSING_MS while in contact, a turn is not there.
  // An agent before 0.4.88 lists none and ends what it lost itself; only a start this host never answered, sent before it
  // went back to such a release, is looked for among its running turns.
  private unlisted({ host, turns, units }: Heartbeat) {
    const now = this.now(), listed = new Set(turns ?? units.map(turnKey));
    for (const t of this.db.all<ThreadRow>("SELECT * FROM threads WHERE state='running' AND host=?", host)) {
      const key = turnKey({ thread: t.id, epoch: t.epoch, turn: t.turns }), since = this.missing.get(key);
      if (listed.has(key)) {
        this.missing.delete(key);
        this.db.run("UPDATE turns SET error=NULL WHERE thread=? AND n=? AND ended IS NULL AND error=?", t.id, t.turns, NO_ANSWER);   // answered now
        continue;
      }
      if (!turns && (this.db.turn(t.id, t.turns)?.error !== NO_ANSWER || this.heard(t))) continue;
      if (since === undefined) { this.missing.set(key, now); continue; }
      if (now - since < MISSING_MS) continue;
      this.missing.delete(key);
      // Without `turns`, one still being prepared is not listed either: a once thread may yet run there, so it ends.
      this.db.tx(() => (this.heard(t) || (!turns && t.once) ? this.vanished(t) : this.unstarted(t, `${host} did not list it for a minute`)));
    }
  }

  // A turn that ran and is gone without an end: resumed as after a host restart.
  private vanished(t: ThreadRow) {
    this.end(t, "lost");
    this.resumeLost(t.id, this.now(), { load: loadOf(this.db.turn(t.id, t.turns)), ...pausesOf(this.db, t.id, t.turns) });
  }

  // ---- agent operations ----
  // What the agent's orphan sweep must keep: every thread that is not final whatever its host (a queued one may start here
  // again, on a worktree an earlier abandoned start left behind), and this host's final threads whose release has not gone through.
  liveThreads(host: string): string[] {
    return this.db.all<{ id: string }>(
      `SELECT id FROM threads WHERE state NOT IN (${FINAL.map((s) => `'${s}'`).join(",")}) OR (host=? AND released<>1)`, host).map((r) => r.id);
  }

  onHeartbeat(hb: Heartbeat): HeartbeatReply {
    const now = this.now(), prev = this.db.host(hb.host), p = hb.probe;
    const reason = p.problems.length ? p.problems.join("; ") : (!p.loginOk && !p.piOk && !hb.accounts?.length && !p.runners?.some((r) => r === "codex" || r === "command")) ? [p.loginError, p.piError].filter(Boolean).join("; ") || "no working runner" : null;
    const state = reason ? "refused" : "ok";
    this.db.run("INSERT OR REPLACE INTO hosts(name,hb,seen,state,reason,since) VALUES(?,?,?,?,?,?)",
      hb.host, JSON.stringify(hb), now, state, reason, prev?.state === state ? prev.since : now);
    if (prev && (prev.state === "asleep" || prev.state === "lost")) {
      // The silence was not the session's fault: restart the stall clock and clear the asleep note.
      this.db.run("UPDATE turns SET last_activity=? WHERE ended IS NULL AND host=?", now, hb.host);
      this.db.run("UPDATE threads SET reason=NULL WHERE host=? AND state='running' AND reason='host-asleep'", hb.host);
    }
    const stop: StopTurn[] = [], extend: NonNullable<HeartbeatReply["extend"]> = [];
    const before = this.used.get(hb.host), used: NonNullable<typeof before> = new Map();
    this.used.set(hb.host, used);
    for (const u of hb.units) {
      if (!u.running) continue;
      const t = this.db.thread(u.thread);
      if (!t || t.host !== hb.host || t.epoch !== u.epoch || t.state !== "running") { stop.push({ thread: u.thread, epoch: u.epoch }); continue; }
      const cur = this.db.turn(u.thread, u.turn);
      if (!cur || cur.ended || cur.epoch !== t.epoch || cur.host !== hb.host || u.turn !== t.turns) continue;
      const r = u.extendable;
      if (r && p.os === "linux" && t.runner === "command") {
        this.confirm(cur, r);
        if (cur.command_start === r.startedAt && cur.confirmed_sec === r.maxSec && cur.requested_sec && cur.requested_sec > r.maxSec &&
            validElapsed(r.elapsedMs) && r.elapsedMs < r.maxSec * 1000) {
          const sched = this.schedule(hb.host);
          if (!sched || !commandOff(sched, now, cur.requested_sec - r.elapsedMs / 1000))
            extend.push({ thread: t.id, epoch: t.epoch, turn: u.turn, maxSec: cur.requested_sec });
        }
      }
      // A paused turn's low use says nothing about what it needs: its time starts again when it resumes.
      if (t.runner === "command" && u.memMb !== undefined && !u.paused) {
        const old = before?.get(turnKey(u)), w = old && now - old.at <= USE_GAP_MS ? old : { since: now, at: now, top: [] };
        const mb = u.memPeakMb > cur.mem_peak ? Math.max(u.memMb, u.memPeakMb) : u.memMb;   // a new peak between two heartbeats counts
        w.top = [...w.top.filter((r) => r.at > now - USE_MS && r.mb > mb), { at: now, mb }];
        w.at = now;
        used.set(turnKey(u), w);
      }
      // cpu_rate: cores used since the last heartbeat. A turn that resumes restarts the stall clock: it was paused, not stuck.
      // Only real work counts as activity: a session idling on a hung command still uses about 0.01 cores.
      const rate = cur.cpu_at ? Math.max(0, u.cpuMs - cur.cpu_ms) / Math.max(1, now - cur.cpu_at) : 0;
      this.db.run("UPDATE turns SET mem_peak=MAX(mem_peak,?), cpu_ms=?, cpu_rate=?, cpu_at=?, frozen=?, last_activity=? WHERE thread=? AND n=?",
        u.memPeakMb, u.cpuMs, rate, now, u.paused ? 1 : 0, rate >= STALL_CPU || (cur.frozen && !u.paused) ? now : cur.last_activity, u.thread, u.turn);
    }
    this.unlisted(hb);
    this.accountDrift(hb);
    const l = p.load1;   // every unended turn here sees this heartbeat's load: the load its report gives
    if (l !== undefined) this.db.run("UPDATE turns SET load_min=MIN(IFNULL(load_min,?),?), load_max=MAX(IFNULL(load_max,?),?), load_sum=load_sum+?, load_n=load_n+1 WHERE host=? AND ended IS NULL", l, l, l, l, l, hb.host);
    // An agent before 0.4.82 does not know `frozen` and would empty .wd-tmp under the floor: no trim for it.
    const frozen = !!this.freeze(), trim = p.diskTotalBytes && !(frozen && newer("0.4.82", hb.agentVersion ?? "0"));
    const to = this.db.meta(`update:${hb.host}`);
    if (to && to === hb.agentVersion) this.db.run("DELETE FROM meta WHERE k=?", `update:${hb.host}`);
    const defer = to && !knowsWatchdog(to) && (hb.units.some(u => u.running && u.extendable) ||
      this.db.get("SELECT 1 FROM turns WHERE host=? AND ended IS NULL AND command_start IS NOT NULL LIMIT 1", hb.host));
    return { stop, ...(extend.length ? { extend } : {}), ...(to && to !== hb.agentVersion && !defer ? { update: to, version: to } : {}), ...(trim ? { diskFloorBytes: diskFloor(p, this.cfg.floors) } : {}), ...(frozen ? { frozen } : {}),
      ...(state === "ok" ? this.pace(hb.host, p, hb.units) : {}) };
  }

  // The release before 0.4.90 a host was told to go back to: such an agent runs a codex or command job as claude, and one
  // before 0.4.88 would push a no-push job's commits, so nothing starts there until its heartbeat says which it runs.
  private goingBack(host: string) { const to = this.db.meta(`update:${host}`); return to && newer("0.4.90", to) ? to : null; }

  // An agent changes its release only when it is told to, one host at a time: `back` names the release it ran before its last update.
  update(host: string, back: boolean) {
    const row = this.db.host(host), cur = row && (JSON.parse(row.hb) as Heartbeat).agentVersion;
    if (!cur) throw new HttpError(409, `${host} has not reported a version`);
    const to = back ? this.db.meta(`prev:${host}`) : VERSION;
    if (!to) throw new HttpError(409, `no earlier version of ${host} is known`);
    // An older agent does not know no-push and would push such a job's commits when it releases it, or when it sweeps up
    // what a start it never answered left there; its sweep takes that a day after the thread's end, so two are enough.
    const own = newer("0.4.88", to) ? this.db.all<{ id: string }>(`SELECT id FROM threads t WHERE no_push=1 AND ((host=?1 AND released<>1)
      OR (IFNULL(final_at,?2)>?2-?3 AND EXISTS(SELECT 1 FROM turns WHERE thread=t.id AND host=?1 AND kind='never-started')))`, host, this.now(), 2 * DAY).map((t) => t.id) : [];
    if (own.length) throw new HttpError(409, `${host} still holds no-push threads, which ${to} would push: release them first, or wait two days after the end of one that moved to another host (${own.join(", ")})`);
    const now = newer("0.4.90", to) ? this.db.all<{ id: string }>("SELECT id FROM threads WHERE state='running' AND host=? AND (runner IN ('codex','command') OR verdict=1)", host).map((t) => t.id) : [];
    if (now.length) throw new HttpError(409, `${host} runs codex, command or verdict threads, whose end ${to} cannot read: wait for them or cancel them first (${now.join(", ")})`);
    this.db.tx(() => {
      if (!back && cur !== to) this.db.setMeta(`prev:${host}`, cur);
      this.db.setMeta(`update:${host}`, to);   // the next heartbeat clears it when the host runs it already
    });
  }

  // Every account name any host has reported (a token or a .token.disabled), kept so an account gone from every host is
  // still expected there.
  expected(): string[] { return JSON.parse(this.db.meta("accounts") ?? "[]"); }

  // How this host has each expected account. A host with no tokens at all bills its own login and has none to drift.
  // The agent's login check uses only its first account, so only that one can show unhealthy.
  accountStates(hb: Heartbeat): AccountState[] {
    const have = hb.accounts ?? [], off = hb.disabledAccounts ?? [], now = this.now();
    if (!have.length && !off.length) return [];
    const bad = hb.probe.loginOk ? null : /^account ([\w.-]+): ([^]*)/.exec(hb.probe.loginError ?? "");
    return this.expected().map((name): AccountState => {
      if (!have.includes(name)) return { name, state: off.includes(name) ? "disabled" : "absent" };
      if (bad?.[1] === name) return { name, state: "unhealthy", error: bad[2].slice(0, 300) };
      const until = this.holdOf(name);
      return until > now ? { name, state: "held", until } : { name, state: "ok" };
    });
  }

  // An account that becomes absent or unhealthy on a host is reported once to each caller with work that could go there:
  // its newest queued thread, or one running or idle on that host. Names and the login check's error only, never a token.
  private accountDrift(hb: Heartbeat) {
    const seen = this.expected(), all = [...new Set([...seen, ...(hb.accounts ?? []), ...(hb.disabledAccounts ?? [])])].sort();
    if (all.length !== seen.length) this.db.setMeta("accounts", JSON.stringify(all));
    for (const a of this.accountStates(hb)) {
      const key = `acct:${hb.host}:${a.name}`;
      if (this.db.meta(key) === a.state) continue;
      this.db.setMeta(key, a.state);
      if (a.state !== "absent" && a.state !== "unhealthy") continue;
      const why = a.state === "absent" ? `no ${a.name}.token there (other hosts have it)` : `its login check fails: ${a.error}`;
      for (const t of this.db.all<{ id: string }>(
        "SELECT id, MAX(created) FROM threads WHERE state='queued' OR (host=? AND state IN ('running','idle')) GROUP BY caller", hb.host))
        this.reports.add(t.id, "turn", { reason: `account ${a.name} on ${hb.host}: ${a.state}, ${why}; wd hosts shows it` });
    }
  }

  private live(host: string) {
    return this.db.all<TurnRow & { priority: number; size: string | null; repo: string; runner: string | null }>(
      "SELECT u.*, t.priority, t.size, t.repo, t.runner FROM turns u JOIN threads t ON t.id=u.thread AND t.turns=u.n AND t.epoch=u.epoch WHERE t.state='running' AND t.host=? AND u.ended IS NULL", host);
  }
  // A running turn counts the request it started with: a later rise in its repo's estimate must not make a full host of
  // turns that use less. Turns started before est_cpu was stored count the request as it is now.
  // snapshot() sums the same way.
  private req = (u: { repo: string; size: string | null; est_cpu: number | null }) => u.est_cpu ?? this.estimate(u).cpu;
  private estimates(m = new Map<string, Est>()) {
    return (t: Sized) => {
      const k = `${t.repo} ${t.size} ${t.runner === "command" ? t.id ?? t.mem_mb : t.runner ?? "claude"}`;
      return m.get(k) ?? m.set(k, this.estimate(t)).get(k)!;
    };
  }

  // Every configured host as placement sees it now: a heartbeat row left by a host no longer configured is ignored. reserved and peaks count every unended turn; cpu and paused only the current
  // turns of running threads, as pace() does.
  snapshot(est = this.estimates()): Map<string, Slot> {
    const turns = this.db.all<{ host: string; started: number; mem_max: number; runner: string | null; est_mb: number; est_cpu: number | null; mem_peak: number; paused_at: number | null; repo: string | null; size: string | null; hold_mem: number | null; mem_min: number | null; mem_burst: number | null; thread: string; epoch: number; n: number }>(
      `SELECT u.thread, u.epoch, u.n, u.host, u.started, u.mem_max, t.runner, u.est_mb, u.est_cpu, u.mem_peak, u.paused_at, t.repo, t.size, t.hold_mem, t.mem_min, t.mem_burst FROM turns u
       LEFT JOIN threads t ON t.id=u.thread AND t.turns=u.n AND t.epoch=u.epoch AND t.state='running' AND t.host=u.host WHERE u.ended IS NULL`);
    const per = (sql: string) => new Map(this.db.all<{ host: string; c: number }>(sql).map((r) => [r.host, r.c]));
    const run = per("SELECT host, COUNT(*) c FROM threads WHERE state='running' GROUP BY host"), last = per("SELECT host, MAX(started) c FROM turns GROUP BY host");
    const docs = this.db.all<{ host: string; repo: string; ok: number; output: string }>("SELECT host,repo,ok,output FROM doctor");
    const sum = <T>(l: T[], f: (x: T) => number) => l.reduce((n, x) => n + f(x), 0);
    const cfgs = this.hostCfgs();
    return new Map(this.db.all<HostRow>("SELECT * FROM hosts ORDER BY name").filter((row) => Object.hasOwn(cfgs, row.name)).map((row) => {
      const hb = JSON.parse(row.hb) as Heartbeat, mine = turns.filter((u) => u.host === row.name), live = mine.filter((u) => u.repo !== null);
      const sched = this.schedule(row.name);
      // What a turn has used of its estimate: its peak, or with holdMemory only what it uses now, as it may need the rest again.
      const current = (u: (typeof turns)[number]) =>
        hb.units.find(x => x.thread === u.thread && x.epoch === u.epoch && x.turn === u.n)?.memMb ?? 0;
      const recent = (u: (typeof turns)[number]) => {
        const w = this.used.get(row.name)?.get(turnKey({ ...u, turn: u.n }));
        return w && w.at - w.since >= USE_MS ? w.top[0]!.mb : null;
      };
      const charged = new Map(mine.filter((u) => u.runner === "command").map((u) => {
        const ranMs = this.now() - u.started - 1000 * (pausesOf(this.db, u.thread, u.n).pausedSec ?? 0), mb = commandReserve(u, ranMs, recent(u));
        return [u, { mb, released: Math.max(0, commandReserve(u, ranMs, null) - mb) }];
      }));
      const unused = (u: (typeof turns)[number]) => Math.max(0, u.runner === "command"
        ? charged.get(u)!.mb - current(u) : u.est_mb - (u.hold_mem ? current(u) : u.mem_peak));
      const releases = new Map(mine.map(u => {
        const unit = hb.units.find(x => x.thread === u.thread && x.epoch === u.epoch && x.turn === u.n);
        return [turnKey({...u, turn:u.n}), { thread: u.thread, started: u.started, cpu: u.est_cpu ?? 0, released: charged.get(u)?.released ?? 0, growth: Math.max(0, u.mem_max - (charged.get(u)?.mb ?? u.mem_max)),
          mb: unused(u) + (unit?.memMb ?? (unit ? u.mem_peak : 0)) }] as const;
      }));
      return [row.name, { row, hb, max: hb.maxThreads ?? cfgs[row.name].maxThreads ?? null, drain: !!this.db.meta(`drain:${row.name}`), older: this.goingBack(row.name), reserve: this.db.meta(`reserve:${row.name}`) ?? null,
        sched, off: sched && offWhy(sched, this.now()),
        run: run.get(row.name) ?? 0, last: last.get(row.name) ?? 0, doctors: new Map(docs.filter((d) => d.host === row.name).map((d) => [d.repo, d])),
        currentMb: sum(mine, current), reserved: sum(mine, unused), releases,
        growth: [...releases.values()],
        cpu: sum(live, (u) => u.est_cpu ?? est(u as { repo: string; size: string | null }).cpu), paused: live.filter((u) => u.paused_at).length }];
    }));
  }

  schedule(host: string): Schedule | null { const v = this.db.meta(`schedule:${host}`); return v ? JSON.parse(v) : null; }

  // A host is held from when a turn there has been paused PAUSE_HOLD_MS until none has been paused for PAUSE_HOLD_MS:
  // released when the long-paused turn resumed, the 2x quotas brought the pauses straight back. meta held:<host> is the
  // last time a turn there was paused while held.
  private held(host: string, live: { paused_at: number | null }[], now: number) {
    const key = `held:${host}`, last = this.db.meta(key), paused = live.filter((u) => u.paused_at !== null);
    if (paused.some((u) => now - u.paused_at! >= PAUSE_HOLD_MS) || (last && paused.length)) { this.db.setMeta(key, String(now)); return true; }
    if (last && now - Number(last) < PAUSE_HOLD_MS) return true;
    if (last) this.db.run("DELETE FROM meta WHERE k=?", key);
    return false;
  }

  // Overload control, on hosts that report CPU pressure. While the last minute's pressure is at floors.pressurePause or
  // more, pause running turns (lowest priority first, then the one using the most CPU) until what those left use fits in
  // the host's cores, at least one, then wait pacingSec before the next pause. Once the last 10 s are under
  // floors.pressureStart, resume one whose request fits beside that use (highest priority, then paused longest). One
  // turn always keeps running. A pause stops the turn competing for CPU and keeps its memory, its worktree and its place.
  // shortcut: paused time counts toward the turn's runtime limit (systemd RuntimeMaxSec); subtract it if pauses get long.
  // While held (see held()), every turn's quota is its request (a command's at least COMMAND_HELD_CPU), paused ones included (weight is work-conserving, so a
  // paused turn at 2x used 8 cores); after, its start quota again.
  private pace(host: string, p: Probe, units: UnitStatus[]): Pick<HeartbeatReply, "pause" | "resume" | "quota"> {
    const cp = p.cpuPressure, f = this.cfg.floors, now = this.now(), key = `paced:${host}`, live = this.live(host);
    if (cp && now - Number(this.db.meta(key) ?? 0) >= f.pacingSec * 1000) {
      const run = live.filter((u) => !u.paused_at), paused = live.filter((u) => u.paused_at);
      const use = (l: typeof live) => l.reduce((n, u) => n + u.cpu_rate, 0);
      let picks: typeof live = [], at: number | null = null;
      if (overloaded(p, cp.avg60, f.pressurePause) && run.length > 1) {
        run.sort((a, b) => a.priority - b.priority || b.cpu_rate - a.cpu_rate);
        do picks.push(run.shift()!); while (run.length > 1 && use(run) > p.cores);
        at = now;
      } else if (!overloaded(p, cp.avg10, f.pressureStart) && paused.length) {
        const next = paused.sort((a, b) => b.priority - a.priority || a.paused_at! - b.paused_at!)[0];
        if (use(run) + this.req(next) <= p.cores) picks = [next];
      }
      for (const u of picks) {
        this.db.run("UPDATE turns SET paused_at=?, last_activity=? WHERE thread=? AND n=?", at, now, u.thread, u.n);
        if (at) this.db.run("INSERT INTO pauses(thread,turn,started) VALUES(?,?,?)", u.thread, u.n, at);
        else this.db.run("UPDATE pauses SET ended=? WHERE thread=? AND turn=? AND ended IS NULL", now, u.thread, u.n);
        u.paused_at = at;
      }
      if (picks.length) this.db.setMeta(key, String(now));
    }
    const ref = (u: TurnRow) => ({ thread: u.thread, epoch: u.epoch }), tight = this.held(host, live, now);
    const has = new Map(units.map((u) => [`${u.thread} ${u.epoch}`, u.cpuQuota]));
    const quota = live.filter((u) => u.cpu_max).flatMap((u) => {
      const cores = tight ? heldCpu(this.req(u), u.cpu_max, u.runner === "command") : u.cpu_max, got = has.get(`${u.thread} ${u.epoch}`);
      return got === undefined || Math.abs(got - cores) < 0.01 ? [] : [{ ...ref(u), cores }];   // undefined: macOS, no quota, or an older agent
    });
    return { pause: live.filter((u) => u.paused_at && !u.frozen).map(ref), resume: live.filter((u) => !u.paused_at && u.frozen).map(ref), quota };
  }

  // null means the epoch is stale (HTTP 409).
  onEvents(b: EventsBatch): EventsAck | null {
    const t = this.db.thread(b.thread), u = this.db.turn(b.thread, b.turn);
    if (!t || !u || u.epoch !== b.epoch || t.host !== b.host) return null;
    if (t.epoch !== b.epoch) return null;   // cancelled, stalled or lost: the epoch moved on and the agent must stop
    if (u.ended) return { committed: u.committed };
    if (t.state !== "running") return null;
    // Only a batch that starts exactly at the committed offset is taken. A gap, a repeat, or an overlap (a resend after
    // a lost reply, now with more lines) is answered with where to resume, so no line is ever skipped.
    if (b.offset !== u.committed || b.nextOffset <= u.committed) return { committed: u.committed };
    this.db.tx(() => {
      this.db.run(`INSERT OR IGNORE INTO events(thread,turn,"offset",next_offset,line,at) VALUES(?,?,?,?,?,?)`, b.thread, b.turn, b.offset, b.nextOffset, JSON.stringify(b.lines), this.now());
      // claude sends tool_progress every 30 s while a command runs, even one that hangs: that alone is not activity.
      const live = b.lines.some((l) => { try { return JSON.parse(l).type !== "tool_progress"; } catch { return true; } });
      this.db.run("UPDATE turns SET committed=?, last_activity=IIF(?, ?, last_activity), calls=? WHERE thread=? AND n=?",
        b.nextOffset, live ? 1 : 0, this.now(), this.openCalls(u.calls, b.lines), b.thread, b.turn);
      // Saved as it comes, so it survives a crash of the turn; with the offset, or a crash here would skip it.
      if (t.runner === "codex") for (const l of b.lines) {
        const id = l.includes('"thread.started"') && /"thread_id":"([\w-]+)"/.exec(l)?.[1];
        let type; try { type = id && JSON.parse(l).type; } catch {}   // a line cut short names no session, and must not hold up the batch
        if (id && type === "thread.started") this.db.setThread(t.id, { session_id: id });
      }
    });
    // shortcut: a running sum over the turn's rows at each batch; they are few once bounded.
    if (t.runner === "command") this.db.run(`DELETE FROM events WHERE thread=?1 AND turn=?2 AND "offset"<(SELECT "offset" FROM
      (SELECT "offset", SUM(LENGTH(line)) OVER (ORDER BY "offset" DESC) s FROM events WHERE thread=?1 AND turn=?2) WHERE s<=?3 ORDER BY "offset" LIMIT 1)`, b.thread, b.turn, OUTPUT_KEEP);
    for (const l of b.lines) if (l.includes("rate_limit_event")) this.rateLimit(t, l);
    for (const l of b.lines) if (l.includes(UUID)) this.ack(b.thread, l);
    return { committed: b.nextOffset };
  }

  // A result listing a send's uuid answered it in this turn, so it is no longer a follow-up.
  private ack(thread: string, line: string) {
    try {
      const j = JSON.parse(line);
      if (j.type !== "result" || !Array.isArray(j.user_message_uuids)) return;
      for (const u of j.user_message_uuids) if (typeof u === "string" && u.startsWith(UUID)) this.db.run("DELETE FROM sends WHERE thread=? AND id=?", thread, parseInt(u.slice(UUID.length), 16));
    } catch { /* a truncated line acks nothing */ }
  }

  private rateLimit(t: ThreadRow, line: string) {
    try {
      const ev = JSON.parse(line), info = ev.rate_limit_info ?? ev;
      if (ev.type !== "rate_limit_event" || info.status !== "rejected") return;
      // Past its limit, an account with usage credits keeps working: the window still says rejected, the overage allowed.
      if (String(info.overageStatus ?? "").startsWith("allowed")) return;
      // Only the subscription has weekly limits, so only session-billed threads (or legacy ones) can hold starts;
      // api-billed threads pay per token and never arm it.
      if (t.billing === "api") return;
      let at = Number(info.resetsAt ?? info.resets_at ?? 0);
      if (!at) at = this.now() + 300_000;
      else if (at < 1e12) at *= 1000;
      const a = t.account ?? "";
      this.db.setThread(t.id, { reason: `rate-limit hold until ${new Date(Math.max(at, this.holdOf(a))).toISOString()}` });   // marks the turn: see onTurnEnd
      if (at <= this.holdOf(a)) return;
      this.db.setMeta(holdKey(a), String(at));
      this.reports.add(t.id, "turn", { reason: `rate-limit: ${a ? `account ${a}` : "session-billed starts with the host's login"} held until ${new Date(at).toISOString()}` });
    } catch { /* a truncated line is not worth a crash */ }
  }

  // false means the epoch is stale (HTTP 409). A repeat of an applied turn-end is accepted and ignored.
  // All of it in one transaction: a crash halfway would leave an ended turn on a running thread, which no resend mends.
  onTurnEnd(b: TurnEnd): boolean { return this.db.tx(() => this.applyTurnEnd(b)); }
  private applyTurnEnd(b: TurnEnd): boolean {
    const t = this.db.thread(b.thread), u = this.db.turn(b.thread, b.turn);
    if (!t || !u || u.epoch !== b.epoch || t.host !== b.host) return false;
    if (u.ended) return true;
    if (t.epoch !== b.epoch || t.state !== "running") return false;
    const now = this.now(), r = b.result, total = Math.max(t.cost, r?.totalCostUsd ?? 0);
    const want = t.runner ?? "claude";
    // Run as something else: nothing it says is taken.
    if (b.runner && b.runner !== want) {
      this.db.run("UPDATE turns SET ended=?, kind=?, exit_code=?, runner=? WHERE thread=? AND n=?", now, b.kind, b.exitCode, b.runner, b.thread, b.turn);
      this.finish(b.thread, "failed", `ran as ${b.runner}, not ${want}`);
      return true;
    }
    if (want === "command" && b.runtime && t.turns === b.turn && u.host === b.host) this.confirm(u, b.runtime);
    // Wall time: claude's duration_ms leaves out time spent in tools.
    const cost = total - t.cost, secs = (now - u.started) / 1000;
    // An agent that restarted during the turn measured only from then on; the heartbeats before it reported the rest.
    const peak = Math.max(b.memPeakMb, u.mem_peak);
    this.db.run("UPDATE turns SET ended=?, kind=?, cost=?, mem_peak=?, result=?, exit_code=?, is_error=?, error=?, head=?, pushed=?, push_error=?, runner=? WHERE thread=? AND n=?",
      now, b.kind, cost, b.kind === "oom" ? Math.max(peak, u.mem_max) : peak, r?.text ?? null,
      b.exitCode, r ? +r.isError : null, b.kind === "exited" && r && !r.isError ? null : (want === "command" && b.kind === "exited" ? `exit ${b.exitCode}` : want === "codex" && r?.text ? r.text.slice(0, 1000) : b.stderrTail.slice(-1000) || (r && want !== "command" ? `${want} reported is_error` : null)), b.head, +b.pushed, b.pushError, b.runner ?? null, b.thread, b.turn);
    this.db.setThread(b.thread, { head: b.head ?? t.head, cost: total, last_message: r?.text ? r.text.slice(0, MESSAGE_MAX) : t.last_message });
    const o: Partial<Report> = { message: r?.text ?? null, pushed: b.pushed, head: b.head ?? t.head, turnCostUsd: cost, turnSeconds: secs, load: loadOf(u), ...pausesOf(this.db, u.thread, u.n) };
    if (want === "command") o.exitCode = b.exitCode;
    const codexLimited = want === "codex" && b.kind === "exited" && (!r || r.isError) && (!!b.usageLimit || USAGE_LIMIT.test(r?.text ?? ""));
    if (codexLimited) this.holdCodex(b.usageLimit?.resetsAt ?? 0);
    else if (want === "codex" && r && !r.isError) this.db.run("DELETE FROM meta WHERE k='codex-limits'");
    const tail = b.stderrTail.slice(-1000), left = b.skippedNote ? `not committed, so not pushed: ${b.skippedNote}` : null;
    const andLeft = (reason: string) => (left ? `${reason}; ${left}` : reason);
    if (b.kind === "lost") {
      // The process vanished without an exit file (host reboot), and the epoch is current, so this is not an agent restart
      // (units survive that). Resume once on the same host through the normal sends path, which waits for the host to be
      // ok; a vanished resume turn means something other than a reboot is wrong.
      this.resumeLost(b.thread, now, o, andLeft);
      return true;
    }
    if (b.kind === "exited" && r) {
      const claude = (want === "claude" || want === "pi") && r.isError && (t.reason?.startsWith("rate-limit hold") || USAGE_LIMIT.test(r.text ?? ""));
      const limit = claude || codexLimited ? this.limitNote(t) : null;
      let bad: string | null = null;
      if (t.verdict && !r.isError) {
        const v = b.exitCode ? `${want} ended with exit ${b.exitCode}` : checkVerdict(r.text, b.head);
        if (typeof v === "string") bad = `no valid verdict: ${v}`;
        else { o.verdict = v; this.db.run("UPDATE turns SET verdict=? WHERE thread=? AND n=?", JSON.stringify(v), b.thread, b.turn); }
      }
      const error = want === "command" ? `exit ${b.exitCode}` : want === "codex" ? r.text || "codex reported an error" : tail || "claude reported is_error";
      const reason = limit ? limit.reason : r.isError ? error : bad ?? (b.pushError ? `push failed: ${b.pushError}` : null);
      if (t.once) {
        this.finish(b.thread, r.isError || bad ? "failed" : "done", reason ? andLeft(reason) : left, { ...o, ...(limit ? { usageLimit: limit.usageLimit } : {}) });
        return true;
      }
      this.db.setThread(b.thread, { state: "idle", idle_at: now, reason });
      this.reports.add(b.thread, "turn", { ...o, isError: r.isError, reason: reason ? andLeft(reason) : left, ...(limit ? { usageLimit: limit.usageLimit } : {}) });
      return true;
    }
    // The cap is per turn, so an oom says nothing about the host's free memory; name the cap and what was running.
    const last = b.kind === "oom" ? steps(this.db, b.thread, b.turn, { n: 1, results: false }).steps[0]?.text : undefined;
    const lastSteps = b.kind === "timeout" ? steps(this.db, b.thread, b.turn, { n: 6 }).steps.map((x) => x.text).join(" | ") : "";
    const oom = (want === "command" ? `oom: the command reached its ${u.mem_max} MB memory cap` : `oom: the turn reached its ${u.mem_max} MB memory cap (2x its ${u.est_mb} MB estimate; the host's free memory is not the limit)`)
      + (last ? `; running: ${last}` : "") + (tail ? `; ${tail}` : "");
    const fail: Record<string, [ThreadState, string]> = {
      exited: ["failed", `exit ${b.exitCode} without a result: ${tail}`], oom: ["failed", oom],
      timeout: ["failed", `cap: runtime limit reached${lastSteps ? `; last steps: ${lastSteps}` : ""}`], killed: ["failed", "killed"],
      "launch-failed": ["failed", tail || "launch failed"],
    };
    const [state, reason] = fail[b.kind] ?? ["failed", b.kind];
    const limit = codexLimited ? this.limitNote(t) : null;   // one that ended without a result
    this.finish(b.thread, state, andLeft(limit ? `${limit.reason} ${reason}` : reason), { ...o, ...(limit ? { usageLimit: limit.usageLimit } : {}) });
    return true;
  }

  // Without a reset time from codex: 15 min, then 30, then 60 each time, until a codex turn succeeds.
  private holdCodex(resetsAt: number) {
    const now = this.now(), held = this.holdOf(CODEX);
    if (resetsAt > now) return this.db.setMeta(holdKey(CODEX), String(Math.max(resetsAt, held)));
    if (held > now) return;   // the same limit, met by another turn
    const n = Number(this.db.meta("codex-limits") ?? 0);
    this.db.setMeta("codex-limits", String(n + 1));
    this.db.setMeta(holdKey(CODEX), String(now + CODEX_BACKOFF_MIN[Math.min(n, 2)]! * 60_000));
  }

  // A turn that stopped on a usage limit: say so, and when a send to it could start on its host.
  private limitNote(t: ThreadRow): { reason: string; usageLimit: NonNullable<Report["usageLimit"]> } {
    const now = this.now(), a = t.account ?? "", iso = (x: number) => new Date(x).toISOString();
    const accounts = t.host ? (JSON.parse(this.db.host(t.host)?.hb ?? "{}") as Heartbeat).accounts ?? [] : [];
    const next = this.account({ ...t, account: null }, accounts), resetsAt = this.holdOf(a) > now ? this.holdOf(a) : null;
    const codex = a === CODEX, name = (x: string) => (x === CODEX ? "the hosts' Codex login" : x ? `account ${x}` : "the host's login");
    const held = (codex ? [CODEX] : t.runner !== "pi" && accounts.length ? accounts : [""]).map((x) => this.holdOf(x)).filter((x) => x > now);
    const nextFreeAt = next !== null ? now : held.length ? Math.min(...held) : null;
    const where = next !== null ? `${name(next)}, free now` : codex && nextFreeAt ? `${name(a)}, free at ${iso(nextFreeAt)}` : nextFreeAt ? `the first account to free up, at ${iso(nextFreeAt)}` : "a free account";
    return {
      reason: `usage limit: the turn stopped because ${name(a)} hit its usage limit${resetsAt ? ` (resets ${iso(resetsAt)})` : ""}. `
        + `A send continues the same session on ${t.host} on ${where}; wd does not retry by itself.`,
      usageLimit: { account: codex ? null : a || null, resetsAt, nextFreeAt },
    };
  }

  // ---- state helpers ----
  // A stopped turn sends no turn end, so its report takes the cost and text of its last result event (a session that
  // answered, then waited on a background task) and the commit its last periodic push sent, as the host's last
  // heartbeat named it for this epoch.
  private stoppedTurn(t: ThreadRow): Partial<Report> {
    const u = this.db.turn(t.id, t.turns)!, like = (k: string) => `%\\"type\\":\\"${k}\\"%`;
    const rows = this.db.all<{ line: string }>(`SELECT line FROM events WHERE thread=? AND turn=? AND (line LIKE ? OR line LIKE ?) ORDER BY "offset" DESC`,
      t.id, t.turns, like("result"), like("turn_end"));
    const line = rows.flatMap((e) => (JSON.parse(e.line) as string[]).reverse()).find((l) => /"type":"(result|turn_end)"/.test(l) && parseResult(l));
    const r = line ? parseResult(line) : null;
    const pushed = u.pushed ? u.head : null;   // end() noted it
    const total = Math.max(t.cost, r?.totalCostUsd ?? 0), cost = total - t.cost, head = pushed ?? t.head;
    this.db.run("UPDATE turns SET cost=?, result=? WHERE thread=? AND n=?", cost, r?.text ?? null, t.id, t.turns);
    this.db.setThread(t.id, { head, cost: total, last_message: r?.text ? r.text.slice(0, MESSAGE_MAX) : t.last_message });
    return { message: r?.text ?? null, head, pushed: !!pushed, turnCostUsd: cost, turnSeconds: (this.now() - u.started) / 1000, load: loadOf(u), ...pausesOf(this.db, u.thread, u.n) };
  }
  private finish(id: string, state: ThreadState, reason: string | null, o: Partial<Report> = {}, report = true) {
    // A message delivered to a turn that never read it is lost with the thread: say so, so the caller can send it again.
    const unread = this.db.all<{ id: number }>("SELECT id FROM sends WHERE thread=?", id).filter((x) => this.offered.get(x.id)?.ok).length;
    if (unread && state !== "cancelled") reason = `${reason ?? state}; ${unread} message(s) sent to it never read`;
    this.db.setThread(id, { state, reason, final_at: this.now() });
    if (state !== "done") this.db.run("UPDATE turns SET error=IFNULL(error,?) WHERE thread=? AND n=(SELECT turns FROM threads WHERE id=?) AND ended IS NOT NULL AND IFNULL(is_error,1)", reason, id, id);
    this.db.run("DELETE FROM sends WHERE thread=?", id);
    if (report) this.reports.add(id, "final", { isError: state !== "done" && state !== "cancelled", reason, ...o });
  }

  // Ends the running turn from here. No turn end will come, so what is on its branch is the commit the host's last heartbeat
  // says a periodic push put there. Bumping the epoch makes whatever the agent still reports for this turn stale.
  private end(t: ThreadRow, kind: string) {
    const hb = t.host ? this.db.host(t.host)?.hb : null;
    const head = (hb && (JSON.parse(hb) as Heartbeat).units.find((x) => x.thread === t.id && x.epoch === t.epoch)?.pushed) || null;
    this.db.run("UPDATE turns SET ended=?, kind=?, head=?, pushed=? WHERE thread=? AND ended IS NULL", this.now(), kind, head, +!!head, t.id);
    this.db.setThread(t.id, { epoch: t.epoch + 1 });
  }
  private async kill(t: ThreadRow, kind: string) {
    this.end(t, kind);
    if (t.host) await this.agent.stop(t.host, { thread: t.id, epoch: t.epoch }).catch(() => {});
  }

  private async free(t: ThreadRow) {
    if (t.released === 1 || !t.host || this.freeze()) return;
    // 2: from here on no send goes on in that worktree, also after a restart or a timeout, when the agent may still be
    // removing it. A thread revived since its row was read has another end, or none, and is left alone.
    if (CUT.includes(t.state) && !this.db.run("UPDATE threads SET released=2 WHERE id=? AND final_at=?", t.id, t.final_at).changes) return;
    try {
      await this.agent.release(t.host, { thread: t.id });
      this.db.setThread(t.id, { released: 1 });
      this.releaseFailed.delete(t.id);
    } catch (e) {
      const error = (e as Error).message.slice(0, 300);
      this.releaseFailed.set(t.id, { host: t.host, error, at: this.now() });
      console.error(`wd coord: release of ${t.id} on ${t.host} failed, retried in 10 min: ${error}`);
    }
  }
  releaseFailures(host: string) { return [...this.releaseFailed].filter(([, f]) => f.host === host).map(([id, f]) => `${id}: ${f.error}`); }

  private memory(repo: string, size: "small" | "heavy", runner: string, group: string | null = null, key: string | null = null, burst = false) {
    const command = runner === "command";
    const cold = command ? coldMb(size) : DEFAULT_MB[size];
    // A verified example also identifies its recipe when the caller omits the profile.
    const inferred = command && !group && this.cfg.placement?.automaticOnly;
    if (inferred && key) {
      const matches = Object.entries(this.cfg.memoryExamples?.[repo] ?? {}).filter(([, examples]) =>
        examples.some(id => this.db.get(`SELECT 1 FROM threads WHERE id=? AND repo=? AND runner='command'
          AND mem_group IS NULL AND mem_key=?`, id, repo, key)));
      if (matches.length === 1) group = matches[0]![0];
    }
    // Allow an explicit profile to inherit matching ungrouped work, never another named profile.
    const examples = group && this.cfg.memoryExamples?.[repo]?.[group];
    const ids = Array.isArray(examples) ? examples : [];
    const prior = ids.length ? ` OR x.id IN (${ids.map(() => "?").join(",")})` : "";
    const match = !command ? "" : inferred
      ? `AND (x.mem_group=? OR x.mem_key=? OR (x.mem_group IS NULL AND (0${prior})))`
      : `AND (x.mem_group=? OR (x.mem_group IS NULL AND (x.mem_key=?${prior})))`;
    const recent = (match: string, args: (string | null)[]) => this.db.all<{ mem_peak: number; kind: string; mem_group: string | null }>(
      `SELECT u.mem_peak,u.kind,x.mem_group FROM threads x JOIN turns u ON x.id=u.thread
       WHERE x.repo=? ${inferred ? "" : "AND COALESCE(x.size,'small')=?"} AND COALESCE(x.runner,'claude')=? ${match}
       AND u.ended IS NOT NULL AND u.mem_peak>0 AND (u.runner IS NULL OR u.runner=COALESCE(x.runner,'claude'))
       AND ((u.kind='oom' AND (u.ended>? OR u.mem_peak<?)) OR
         (u.kind='exited' AND u.is_error=0 AND u.exit_code=0 AND u.error IS NULL AND u.push_error IS NULL))
       ORDER BY u.ended DESC,u.rowid DESC LIMIT 20`, repo, ...(inferred ? [] : [size]), runner, ...args, this.now() - 6 * 3600_000, command ? cold : 0);
    const rows = recent(match, command ? [group, key, ...ids] : []);
    // Nothing known about this command, not even an OOM: start from what the repo's commands use. Not with a burst, which
    // takes its cap from the charge.
    if (command && size !== "heavy" && !burst && !rows.length) {
      const all = recent("", []), samples = all.filter((r) => r.kind !== "oom").length;
      const mb = Math.min(cold, Math.max(REPO_START.minMb, Math.ceil(REPO_START.times * p90(all.map((r) => r.mem_peak)))));
      // The same command killed under another profile is not in rows, but disproves a low start all the same.
      const killed = () => recent("AND u.kind='oom' AND x.mem_key=?", [key]).length > 0;
      if (samples >= HEAVY_SEEN && !killed()) return { memorySource: "repo", memorySamples: samples, mb, minMb: mb, leastCapMb: cold };
    }
    const peaks = rows.filter(r => r.kind !== "oom").map(r => r.mem_peak);
    // A small failed cap disproves sparse history. Keep that evidence across idle periods.
    const recover = command && peaks.length < HEAVY_SEEN && rows.some(r => r.kind === "oom");
    const floor = !peaks.length || recover ? cold : command ? 512 : DEFAULT_MB.small;
    // An OOM peak includes the enforced cap. Keep it as a lower bound until five newer successes.
    const measured = p90(peaks);
    let peak = measured, successes = 0;
    for (const r of rows) {
      if (r.kind === "oom") peak = Math.max(peak, r.mem_peak);
      else if (++successes === HEAVY_SEEN) break;
    }
    // Agent caps are twice the reservation. A command's cap: fit().
    const source = !peaks.length ? "cold" : !command ? "agent" : !group ? "recipe" :
      rows.some(r => r.mem_group === null && r.kind !== "oom") ? "profile+history" : "profile";
    return { memorySource: source + (recover || peak > measured ? "+oom" : ""), memorySamples: peaks.length,
      mb: Math.max(floor, Math.ceil(1.25 * peak)),
      minMb: Math.max(floor, measured, command ? peak : Math.ceil(peak / 2)) };
  }

  estimate(t: Sized): Est {
    const size = t.size === "heavy" ? "heavy" : "small", command = t.runner === "command" ? 1 : 0;
    // CPU as Kubernetes requests and limits, in half cores. The request (what a host reserves) is the median of each thread's
    // average use: an agent turn mostly waits on the model, so its builds' bursts are short, and a request sized for
    // them would leave hosts idle. The p90 did that: heavy turns in one repo reserved 8.5 cores for a median use
    // of 5.5, and follow-ups waited on half-idle hosts. launch() turns the request into the turn's limit and share.
    // One sample per thread (CPU time over its turns' run time, last 20 threads): per turn, one thread's idle follow-ups
    // (6 of that repo's last 20 heavy turns, at 0.01-0.07 cores) pulled the median down.
    const cpu = this.db.all<{ avg: number }>(
      `SELECT SUM(u.cpu_ms)*1.0/SUM(MAX(u.ended-u.started,1)) avg FROM turns u JOIN threads x ON x.id=u.thread
       WHERE x.repo=? AND COALESCE(x.size,'small')=? AND (COALESCE(x.runner,'')='command')=? AND u.ended IS NOT NULL AND u.cpu_ms>0 GROUP BY u.thread
       HAVING SUM(u.ended-u.started)>=? AND avg>=? ORDER BY MAX(u.started) DESC LIMIT 20`, t.repo, size, command, command ? COMMAND_SAMPLE.ms : 0, command ? COMMAND_SAMPLE.cores : 0);
    const half = (n: number) => Math.max(0.5, Math.ceil(n * 2) / 2);
    const memory = !command ? this.memory(t.repo, size, t.runner ?? "claude") :
      t.state === "queued" && t.mem_min != null ? this.memory(t.repo, size, "command", t.mem_group, t.mem_key, t.mem_burst != null) :
      { mb: t.mem_mb!, memorySource: "fixed", memorySamples: 0 };
    return { ...memory, cpu: cpu.length >= HEAVY_SEEN ? half(median(cpu.map((r) => r.avg))) : DEFAULT_CPU[size] };
  }


  // The thread row was read before the (slow) start of other threads, so every change here is conditional on it still being
  // in the state it was read in: a cancel or release in between wins, and a start that fails afterwards cannot undo it.
  private async launch(t: ThreadRow, s: Slot, sends: { id: number; text: string; created: number }[], est: Est): Promise<"ok" | "retry" | "failed" | "skipped"> {
    const repo = this.repo(t.repo);
    if (!repo) { this.finish(t.id, "failed", `repo ${t.repo} is no longer configured`); return "failed"; }
    const epoch = t.epoch + 1, n = t.turns + 1, now = this.now(), host = s.row.name, back = t.state;
    const probe = s.hb.probe, memTotal = probe.memTotalMb ?? 0;
    // A heavy turn's cap keeps the hint's room even once measured estimates take over placement: a repo's heavy history
    // mixes light turns with big builds, and 2x a p90 of 4 GB killed the builds that peak past 8 GB.
    // Extra space is charged in full while the command runs.
    const command = t.runner === "command", cap = command ? Math.max(est.mb + (est.burst ?? 0), est.capMb ?? 0) : 2 * Math.max(est.mb, t.size === "heavy" ? DEFAULT_MB.heavy : 0);
    const memMax = Math.round(memTotal ? Math.min(cap, memTotal * 0.9) : cap);
    // CPU: a hard cap of twice the request (never more than the host's cores), so one turn's build cannot take the host; and a
    // share by request (CPUWeight, request x 100), so under contention turns split the CPU by what they asked for while idle
    // cores stay usable. The weight stays above 1, the pause weight. Unmeasured turns are capped at twice the default request.
    // A heavy turn's cap is never below twice the heavy default: a cap of 2x a low request kept heavy builds at 1-2 cores on
    // idle hosts, and what they used there became the next request. A command cannot say it is heavy, so its cap is at
    // least half the host's cores, for the same reason.
    const burst = Math.max(2 * est.cpu, t.size === "heavy" ? 2 * DEFAULT_CPU.heavy : 0, command ? (probe.cores ?? 0) / 2 : 0);
    const full = probe.cores ? Math.min(burst, probe.cores) : burst, quota = this.held(host, this.live(host), now) ? heldCpu(est.cpu, full, command) : full;
    const weight = Math.min(10_000, Math.max(2, Math.round(est.cpu * 100)));
    const account = this.account(t, s.hb.accounts) || "";
    // A codex turn that died before its session had a number starts anew, with the task.
    const began = this.began(t.id), resume = began && (t.runner !== "codex" || !!t.session_id);
    const prompt = [...(back === "queued" || began !== resume ? [t.prompt] : []), ...sends.map((x) => x.text)].join("\n\n");
    const claimed = this.db.tx(() => {
      const r = this.db.run("UPDATE threads SET state='running',host=?,epoch=?,turns=?,account=?,reason=NULL,updated=? WHERE id=? AND state=? AND epoch=?", host, epoch, n, account || null, now, t.id, back, t.epoch);
      if (r.changes === 0) return false;
      this.db.run("INSERT INTO turns(thread,n,epoch,host,started,est_mb,est_cpu,mem_max,cpu_max,last_activity,taken,requested_sec) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
        t.id, n, epoch, host, now, est.mb, est.cpu, memMax, full, now, sends.length ? JSON.stringify(sends) : null, command ? t.max_sec ?? this.cfg.runtimeMaxSec : null);
      // The turn has these messages from here on; unstarted() gives them back.
      if (sends.length) this.db.run("DELETE FROM sends WHERE thread=? AND id<=?", t.id, sends[sends.length - 1].id);
      if (account) this.db.setMeta(`used:${account}`, String(now));
      return true;
    });
    if (!claimed) return "skipped";
    const body: StartTurn = {
      thread: t.id, epoch, turn: n, repoUrl: repo.url, repoId: t.repo, ref: t.ref, branch: t.branch, defaultRef: repo.defaultRef, noPush: !!t.no_push || undefined,
      sessionId: t.session_id, resume, prompt, model: t.model ?? undefined, effort: (t.effort as Effort | null) ?? undefined,
      runner: t.runner && t.runner !== "claude" ? t.runner : undefined, verdict: !!t.verdict || undefined,
      billing: t.billing === "api" ? "api" : "session", account: (account !== CODEX && account) || undefined,
      memoryMaxMb: memMax, runtimeMaxSec: t.max_sec ?? this.cfg.runtimeMaxSec, stallSec: command ? undefined : this.cfg.stallMin * 60, cpuQuota: quota, cpuWeight: weight,
    };
    const mine = () => { const c = this.db.thread(t.id); return !!c && c.state === "running" && c.epoch === epoch; };
    try {
      const res = await this.agent.start(host, body);
      if (res.ok) return "ok";
      if (!mine()) return "skipped";
      this.db.run("UPDATE turns SET ended=?, kind='launch-failed' WHERE thread=? AND n=?", this.now(), t.id, n);
      this.finish(t.id, "failed", res.error ?? "start rejected", { isError: true });
      return "failed";
    } catch {
      // Whether it started is not known: the reply may be all that was lost. The turn stays, and the host's heartbeats say
      // whether it is there (unlisted), or its silence loses it (hosts).
      if (s.hb.turns) {
        this.db.run("UPDATE turns SET error=? WHERE thread=? AND n=? AND ended IS NULL", NO_ANSWER, t.id, n);
        return "retry";
      }
      // shortcut: an agent before 0.4.88 does not list its turns, so its start is undone and made again as before; drop this once
      // every host runs 0.4.88. The epoch stays bumped, so what it may have started is stale, and it is told to stop now.
      void this.agent.stop(host, { thread: t.id, epoch }).catch(() => {});
      this.db.tx(() => {
        const r = this.db.run("UPDATE threads SET state=?,host=?,turns=?,updated=? WHERE id=? AND state='running' AND epoch=?",
          back, back === "queued" ? null : host, n - 1, this.now(), t.id, epoch);
        if (!r.changes) return;
        this.db.run("DELETE FROM turns WHERE thread=? AND n=?", t.id, n);
        for (const x of sends) this.db.run("INSERT INTO sends(id,thread,text,created) VALUES(?,?,?,?)", x.id, t.id, x.text, x.created);
      });
      return "retry";
    }
  }

  // ---- the tick ----
  round = 0;   // when the last round began: GET /healthz
  async tick() {
    if (this.busy) return;
    this.busy = true;
    this.round = this.now();
    try {
      for (const step of [this.holds, this.hosts, this.stalls, this.doctors, this.deliveries, this.place, this.waits, this.sample, this.cleanup, () => this.reports.retry()])
        try { await step.call(this); } catch (e) { console.error("tick step failed:", e); }
    } finally { this.busy = false; }
  }

  idle() { return Promise.all([...this.docWork]); }

  private hosts() {
    const now = this.now(), quiet = this.cfg.lostAfterSec * 1000;
    for (const h of this.db.all<HostRow>("SELECT * FROM hosts WHERE state IN ('ok','refused','asleep')")) {
      // Silence counts from this coordinator's start: while it was down no agent could reach it.
      const from = Math.max(h.seen, this.started), silent = now - from;
      if (silent <= quiet) continue;
      const mac = (JSON.parse(h.hb) as Heartbeat).probe.os === "darwin";
      const next = mac && silent < this.cfg.asleepLostSec * 1000 ? "asleep" : "lost";
      if (next !== h.state)
        this.db.setHost(h.name, { state: next, since: now, reason: next === "asleep" ? "no heartbeat, host is asleep" : `no heartbeat since ${new Date(from).toISOString()}` });
    }
    for (const t of this.db.all<ThreadRow>("SELECT * FROM threads WHERE state='running' AND host IN (SELECT name FROM hosts WHERE state='lost')")) {
      if (t.once && now - Math.max(this.db.host(t.host!)!.seen, this.started) <= ONCE_LOST_MS) continue;
      // A reconnecting agent then holds a stale epoch and is told to stop. A start that was never answered nor heard of has no
      // session to resume, so it is made again on any host; a run-once one may have run, so it ends.
      const none = !t.once && this.db.turn(t.id, t.turns)?.error === NO_ANSWER && !this.heard(t);
      this.db.tx(() => (none ? this.unstarted(t, `${NO_ANSWER}, then lost contact with ${t.host}`) : this.vanished(t)));
    }
    for (const t of this.db.all<ThreadRow>(
      "SELECT * FROM threads WHERE state='running' AND IFNULL(reason,'')<>'host-asleep' AND host IN (SELECT name FROM hosts WHERE state='asleep')")) {
      this.db.setThread(t.id, { reason: "host-asleep" });
      this.reports.add(t.id, "turn", { reason: "host-asleep" });
    }
  }

  // A foreground Bash call waiting on work outside the turn's cgroup (a docker container) shows neither events nor CPU,
  // so a call that sets a timeout holds the stall off until that deadline (at most the turn's runtime). One without a
  // timeout does not: its default is the whole runtime, and a hung wait (on a lock file nobody makes) then held the
  // turn and its unread messages for hours. Returns the open calls as JSON {tool_use id: deadline ms}, or null.
  // shortcut: a tool_use line cut at 8000 characters (a long heredoc) does not parse, so that call is not counted and
  // the turn can stall during it as before; have the agent send such lines uncut if that turns out to matter.
  private openCalls(calls: string | null, lines: string[]): string | null {
    if (!lines.some((l) => l.includes('"tool_use') || l.includes('"tool_result"'))) return calls;
    const open: Record<string, number> = calls ? JSON.parse(calls) : {};
    for (const l of lines) {
      // A tool_result line is often cut, but its ids come before the output.
      if (l.includes('"tool_result"')) for (const m of l.matchAll(/"tool_use_id":"([^"]+)"/g)) delete open[m[1]!];
      if (!l.includes('"tool_use"')) continue;
      let content: unknown;
      try { content = JSON.parse(l).message?.content; } catch { continue; }
      for (const c of Array.isArray(content) ? content : [])
        if (c?.type === "tool_use" && c.name === "Bash" && !c.input?.run_in_background && Number(c.input?.timeout) > 0)
          open[c.id] = this.now() + Math.min(Number(c.input.timeout), this.cfg.runtimeMaxSec * 1000);
    }
    return Object.keys(open).length ? JSON.stringify(open) : null;
  }

  private async stalls() {
    const cut = this.now() - this.cfg.stallMin * 60_000;
    for (const t of this.db.all<ThreadRow>(
      `SELECT t.* FROM threads t JOIN turns u ON u.thread=t.id AND u.n=t.turns
       WHERE t.state='running' AND COALESCE(t.runner,'')<>'command' AND u.ended IS NULL AND u.paused_at IS NULL AND u.frozen=0 AND u.last_activity<?
         AND NOT EXISTS (SELECT 1 FROM json_each(u.calls) WHERE value>=?) AND t.host IN (SELECT name FROM hosts WHERE state='ok')`, cut, cut)) {
      if (this.frozen(t.id)) continue;   // frozen: its session stays resumable; the agent's runtime limit still ends it
      await this.kill(t, "stalled");
      this.finish(t.id, "stalled", `stalled: no events and no CPU for ${this.cfg.stallMin} min`, this.stoppedTurn(t));
    }
  }

  private doctors() {
    const now = this.now();
    for (const h of this.db.all<HostRow>("SELECT * FROM hosts WHERE state='ok'"))
      for (const [id, repo] of Object.entries(this.repos())) {
        const key = `${h.name}|${id}`, d = this.db.get<{ ok: number; at: number }>("SELECT ok,at FROM doctor WHERE host=? AND repo=?", h.name, id);
        // A failure is re-checked sooner than a pass so a fixed host is not shut out for a day.
        if (!repo.doctor || (d && now - d.at < (d.ok ? DAY : 600_000))) continue;
        if (this.docKeys.has(key)) continue;
        this.docKeys.add(key);
        const p: Promise<unknown> = this.agent.doctor(h.name, { repoId: id, repoUrl: repo.url, command: repo.doctor, defaultRef: repo.defaultRef })
          .then((res) => this.db.run("INSERT OR REPLACE INTO doctor(host,repo,ok,output,at) VALUES(?,?,?,?,?)", h.name, id, res.ok ? 1 : 0, res.output, this.now()))
          .catch(() => {})
          .finally(() => { this.docKeys.delete(key); this.docWork.delete(p); });
        this.docWork.add(p);
      }
  }

  // A reason string when thread t cannot start on host s now, else how well it would run there and the memory it would leave.
  // back: memory counted as free on top of what the host has now (what its running turns would give back).
  private fit(t: Pick<ThreadRow, "repo" | "requires" | "runner" | "billing" | "account" | "caller" | "max_load" | "once" | "no_push" | "verdict" | "max_sec" | "size" | "mem_min" | "mem_burst">, est: Est, s: Slot, back = 0, followUp = false): Fit | string {
    const h = s.row, hb = s.hb, p = hb.probe, f = this.cfg.floors;
    if (h.state !== "ok") return h.reason ? `${h.state}: ${h.reason}` : h.state;
    if (s.drain) return "draining";
    if (s.older) return `going back to ${s.older}`;
    const runner = t.runner ?? "claude";
    // A command starts only when its longest time, and 5 min to prepare its worktree, still end before the off window.
    const off = runner === "command" && s.sched ? commandOff(s.sched, this.now(), t.max_sec ?? this.cfg.runtimeMaxSec) : s.off;
    if (off) return off;
    if (s.reserve !== null && t.caller !== s.reserve) return `reserved for ${s.reserve}`;
    const repo = this.repo(t.repo), need: string[] = [...JSON.parse(t.requires).filter((l: string) => l !== SINCE), ...(repo?.requires ?? [])];   // no repo: launch fails the thread
    const labels = this.labelsFor(t.repo, h.name, [h.name, ...(hb.labels ?? this.hostCfg(h.name)?.labels ?? [])]);
    // A thread runs only on a host whose runner is ready: a pi thread needs pi, everything else needs the claude login.
    if (runner === "pi") { if (!p.piOk) return p.piError ?? "pi not ready"; }
    else if (runner === "claude") { if (!p.loginOk && !hb.accounts?.length) return p.loginError ?? "claude not logged in"; }
    else if (!p.runners?.includes(runner)) return (runner === "codex" && p.codexError) || `no ${runner} runner here`;
    if (t.verdict && !p.runners) return "agent too old for a verdict job";
    if (this.account(t, hb.accounts) === null) {
      const held = (runner === "codex" ? [CODEX] : runner !== "pi" && hb.accounts?.length ? hb.accounts : [""]).map((a) => `${a === CODEX ? "Codex login" : a || "host login"} until ${new Date(this.holdOf(a)).toISOString()}`);
      return `usage-limit hold: ${held.join(", ")}`;
    }
    if (t.once && !hb.turns) return "agent older than 0.4.88, which could run it twice";   // see launch(): its lost start is made again
    if (t.no_push && !hb.turns) return "agent older than 0.4.88, which would push";
    const missing = need.filter((l) => !labels.includes(l));
    if (missing.length) return `lacks label ${missing.join(",")}`;
    const doc = repo?.doctor ? s.doctors.get(t.repo) : undefined;
    if (repo?.doctor && !doc) return "doctor not run yet";
    if (doc && !doc.ok) return `doctor failed: ${doc.output.trim().split("\n").pop()!.slice(0, 160)}`;
    // Trim only optional padding, per candidate. Add back WD usage to estimate idle
    // capacity so concurrent jobs still wait for their share of the host.
    const idleMb = p.memAvailMb + s.currentMb;
    const ceiling = Math.min(idleMb - f.memReserveMb, Math.floor((p.memTotalMb || Infinity) * 0.9),
      (p.memTotalMb || Infinity) - f.memReserveMb);
    // Padding cannot cost a job its hold. Pinned follow-ups get no hold, so let them use available slack.
    const room = p.memAvailMb + back - s.reserved;
    const mb = Math.max(est.minMb ?? est.mb, Math.min(est.mb, ceiling, back || followUp ? room - f.memReserveMb - (back ? 0 : growthRoom(s.growth)) : Infinity));
    // Before what passes with time (load, disk, a full host), which would hide it: no wait helps, so it is not in BUSY.
    const least = Math.max(mb, est.leastCapMb ?? 0);
    if (p.memTotalMb && least + f.memReserveMb > p.memTotalMb) return `needs ${least}+${f.memReserveMb} MB, the host has ${p.memTotalMb} MB`;
    if (runner === "command" && p.memTotalMb && least > Math.floor(p.memTotalMb * 0.9)) return `needs ${least} MB, the host has ${p.memTotalMb} MB and caps a command at 90% of it`;
    // Checked whatever back is, so a thread waiting only for a quieter host holds none.
    if (t.max_load != null && (p.load1 ?? 0) > t.max_load) return `load ${+(p.load1 ?? 0).toFixed(1)} > ${t.max_load}`;
    // shortcut: an agent before 0.4.76 reports no bytes, so it is held to the percentage alone; drop this when no host runs one.
    if (p.diskFreeBytes == null || !p.diskTotalBytes) {
      if (p.diskFreePct < f.diskFreePct) return `disk ${p.diskFreePct}% free, floor ${f.diskFreePct}%`;
    } else {
      const floorGb = diskFloor(p, f) / 1e9, freeGb = p.diskFreeBytes / 1e9;
      if (freeGb < floorGb) return `disk ${+freeGb.toFixed(1)} GB free, floor ${+floorGb.toFixed(1)} GB`;   // before full: it won't clear
    }
    if (s.max !== null && s.run >= s.max) return `full ${s.run}/${s.max}`;
    // Memory promised to running turns and not used yet (their estimate less their peak so far) is not free, whatever
    // the last probe says: a build that peaks twenty minutes in must not find its memory handed to another thread.
    const freeMb = room - mb;
    // Memory is checked first, but a host short of CPU too says both: else the thread seems to wait for memory alone.
    const cpuShort = back ? null : this.cpuShort(est, s), andCpu = cpuShort ? `, and ${cpuShort}` : "";
    if (freeMb < f.memReserveMb) return `memory ${room} MB free, needs ${mb}+${f.memReserveMb}${andCpu}`;
    // An automatic command keeps a cold build's cap (or what the idle host has) even when its history is small: the same
    // recipe peaks at 1.5 GB with its compiles cached and at 8 GB without. Room for one such growth stays free per host,
    // and for what one more job released (growthRoom), this start's own growth included, so on an idle host it only needs its
    // cap. A hold looks past it, as it ends with the running turns.
    const capMb = runner === "command" && t.mem_min != null && !t.mem_burst ? Math.max(least, Math.min(coldMb(t.size), ceiling)) : mb;
    const growth = growthRoom([...s.growth, starting({ mb, capMb })]);
    if (!back && freeMb < f.memReserveMb + growth) return `memory ${room} MB free, needs ${mb}+${f.memReserveMb}+${growth} as room to grow${andCpu}`;
    if (!p.cores) return { mb, capMb, score: 0, freeMb };
    if (cpuShort) return cpuShort;
    // A host takes its next start only after a heartbeat newer than its last one, so one tick cannot pile a queue onto a
    // host that looked idle a moment ago.
    if (p.cpuPressure && !back && s.last >= h.seen) return "waiting for a heartbeat after its last start";
    return { mb, capMb, score: ((p.cpuScore ?? 1) * Math.max(0.05, 1 - (p.load1 ?? 0) / p.cores)) / (1 + s.run), freeMb };
  }

  // Why host s has no CPU for a start now, else null. CPU, as in Kubernetes, is requested: a start needs its request to fit in
  // the cores beside the requests of the turns already here (paused ones too). Pressure and load then guard against requests
  // set too low, and the score in fit() ranks hosts by single-core speed times the idle share, split over the turns there. A
  // hold looks past all of it: the requests and the load end with the running turns, like their memory.
  private cpuShort(est: Est, s: Slot): string | null {
    const p = s.hb.probe, f = this.cfg.floors, load = p.load1 ?? 0, cp = p.cpuPressure;
    if (!p.cores) return null;
    const ask = Math.min(est.cpu, p.cores);
    if (s.cpu + ask > p.cores) return `cpu ${s.cpu} of ${p.cores} cores requested, needs ${ask}`;
    // With CPU pressure, paused turns resume before anything new starts.
    if (cp && s.paused) return `${s.paused} paused turn${s.paused > 1 ? "s" : ""} resume first`;
    if (cp && overloaded(p, cp.avg10, f.pressureStart)) return `cpu pressure ${Math.round(cp.avg10)}%, starts below ${f.pressureStart}%`;
    if (!cp && load > p.cores * f.loadPerCore) return `cpu load ${load} on ${p.cores} cores, limit ${+(p.cores * f.loadPerCore).toFixed(1)}`;
    return null;
  }

  // Only the original blockers can give room back. Crediting later borrowers
  // on every heartbeat would let each new arrival spend the same spare twice.
  private holdFor(t: ThreadRow, est: Est, slots: Slot[], prior?: Anchor): Hold | null {
    // fit() leaves the room to grow out of a hold, so a job that must get its whole cap is held for, and expected, as if charged it.
    if (est.leastCapMb) est = { ...est, mb: est.leastCapMb, minMb: est.leastCapMb };
    let best: Hold | null = null;
    for (const s of slots) {
      const saved = prior?.host === s.row.name ? prior : undefined;
      const remaining = saved?.baseline.filter(k => s.releases.has(k));
      const baseline = remaining?.length ? remaining : [...s.releases.keys()];
      const active = baseline.flatMap(k => s.releases.get(k) ?? []);
      const back = active.reduce((a, u) => a + u.mb, 0);
      if (!active.length) continue;
      const f = this.fit(t, est, { ...s, run: s.run-active.length }, Math.max(1, back));
      // A time-bounded loan or a transient shortage can temporarily hide the fit.
      if (saved && typeof f === "string" && /^(memory |full )/.test(f)) {
        const all = [...s.releases.values()].reduce((sum, u) => sum + u.mb, 0);
        if (all > 0 && typeof this.fit(t, est, { ...s, run: s.run-s.releases.size }, all) !== "string")
          return { ...saved, spare: 0, growth: [], cores: 0, slots: 0, expected: undefined };
      }
      if (typeof f === "string") continue;
      // Its start needs the room fit() keeps for growth: its own and that of turns still running then.
      const growth = [starting(f), ...[...s.releases].filter(([k]) => !baseline.includes(k)).map(([, r]) => r)];
      const spare = Math.max(0, f.freeMb - this.cfg.floors.memReserveMb - growthRoom(growth));
      if (!saved && best && best.spare >= spare) continue;
      const slotsLeft = s.max === null ? Infinity : s.max - s.run - 1;
      const cores = (s.hb.probe.cores || Infinity) - s.cpu + active.reduce((a,u) => a + u.cpu, 0) - est.cpu;
      best = { host: s.row.name, thread: t.id, baseline, spare, growth, slots: slotsLeft, cores, loans: saved?.loans };
      if (saved) break;
    }
    if (!best) return null;
    const chosen = best;
    const s = slots.find(s => s.row.name === chosen.host)!;
    const ends = chosen.baseline.map(k => {
      const u = s.releases.get(k)!;
      return { ...u, ...this.expectedEnd(u.thread, u.started) };
    }).sort((a,b) => a.at-b.at);
    // A loan must end before even the first release. A start can require several.
    if (ends[0]!.at > this.now()) {
      const earliest = Math.min(...ends.map(u => u.early));
      if (earliest > this.now()) best.lendUntil = earliest;
      let back = 0, cpu = s.cpu, run = s.run;
      for (const u of ends) {
        back += u.mb;
        cpu -= u.cpu;
        run--;
        const cores = s.hb.probe.cores || Infinity;
        if (cpu + Math.min(cores, est.cpu) <= cores && back > 0 &&
            typeof this.fit(t, est, { ...s, run }, back) !== "string") {
          best.expected = u.at;
          break;
        }
      }
    }
    return best;
  }

  private expectedEnd(id: string, started: number) {
    const t = this.db.thread(id);
    if (t?.runner !== "command") return { at: 0, early: 0 };
    const runs = this.db.all<{ ms:number }>(
      `SELECT u.ended-u.started ms FROM turns u JOIN threads x ON x.id=u.thread
       WHERE x.repo=? AND x.runner='command' AND x.size IS ? AND x.mem_group IS ?
       AND (x.mem_group IS NOT NULL OR x.mem_key=?) AND u.kind='exited' AND u.exit_code=0
       AND u.is_error=0 AND u.ended>u.started ORDER BY u.ended DESC LIMIT 20`, t.repo,t.size,t.mem_group,t.mem_key);
    // The median informs the display. Only the shortest observation can justify a loan.
    const times = runs.map(r => r.ms);
    return runs.length < 5 ? { at: 0, early: 0 } :
      { at: started + median(times), early: started + Math.min(...times) };
  }

  // Why t may start nowhere, whatever the hosts' room.
  private kept(t: { id: string; repo: string }) { return this.frozen(t.id) ? "frozen" : this.paused(t.repo) ? "project paused" : null; }

  private anchor(): Anchor | null {
    return JSON.parse(this.db.meta("backfill") ?? "null");
  }

  private waiting(saved: Anchor | null) {
    const rows = this.db.all<ThreadRow>("SELECT * FROM threads WHERE state='queued' ORDER BY priority DESC, created, rowid");
    const follow = this.db.all<ThreadRow & { first: number }>(
      "SELECT t.*, MIN(s.created) first FROM sends s JOIN threads t ON t.id=s.thread WHERE t.state='idle' GROUP BY s.thread ORDER BY MIN(s.id)");
    const sinceSend = new Map(follow.map(t => [t.id,t.first]));
    rows.unshift(...follow);
    const mixed = new Set(rows.map(t => t.repo)).size > 1;
    const now = this.now(), since = now - 3600000;
    const cost = new Map(mixed ? this.db.all<{repo:string; cost:number}>(
      `SELECT t.repo, SUM((COALESCE(u.ended,?)-MAX(u.started,?)) *
       (COALESCE(u.est_cpu,1)+COALESCE(u.est_mb,0)/4096.0)) cost FROM turns u JOIN threads t ON t.id=u.thread
       WHERE u.ended IS NULL OR u.ended>? GROUP BY t.repo`, now,since,since).map(r => [r.repo,r.cost] as const) : []);
    // Charge one core or 4 GiB equally. Age wins across five-minute bands.
    const sinceOf = (t: ThreadRow) => sinceSend.get(t.id) ?? t.created;
    const age = (t: ThreadRow) => Math.floor((now-sinceOf(t))/300000);
    return rows.sort((a,b) => b.priority-a.priority ||
      Number(b.id === saved?.thread)-Number(a.id === saved?.thread) || age(b)-age(a) ||
      (cost.get(a.repo) ?? 0)-(cost.get(b.repo) ?? 0) || sinceOf(a)-sinceOf(b));
  }

  // Plan once for both kinds of work. A follow-up can only use its original host.
  plan(base?: Map<string, Slot>) {
    const est = this.estimates(), slots = [...(base ?? this.snapshot(est)).values()].map(s => ({ ...s })), now = this.now();
    const saved = this.anchor();
    let hold: Hold | null = null;
    const short = (t:ThreadRow, h:Hold) => t.runner === "command" && !!h.lendUntil &&
      now + (t.max_sec ?? this.cfg.runtimeMaxSec) * 1000 + 60000 <= h.lendUntil;
    const step = (t: ThreadRow, only?: string | null): Placed => {
      // A host that takes no start of this thread, though it sends heartbeats, gets the next one only when no other host fits.
      const shy = t.turns ? this.db.all<{ host: string }>("SELECT host FROM turns WHERE thread=? AND kind='never-started'", t.id).map((u) => u.host) : [];
      const target = est(t), why: Record<string, string> = {}, kept = this.kept(t);
      let best: (Fit & { s: Slot }) | null = null;
      for (const s of slots) {
        if (only !== undefined && s.row.name !== only) continue;
        if (kept) { why[s.row.name] = kept; continue; }
        const f = this.fit(t, target, s, 0, only !== undefined);
        if (typeof f === "string" || (s.row.name === hold?.host &&
            (lent(f, hold) > hold.spare || hold.slots < 1 || target.cpu > hold.cores) &&
            !(s.hb.probe.os === "linux" && short(t,hold)))) { why[s.row.name] = typeof f === "string" ? f : `held for ${hold!.thread}`; continue; }
        const near = best && Math.abs(f.score - best.score) <= 0.05 * Math.max(f.score, best.score);
        const last = shy.includes(s.row.name), was = best && shy.includes(best.s.row.name);
        if (!best || (was && !last)) best = { ...f, s };
        else if (last && !was) continue;
        else if (near ? f.freeMb > best.freeMb : f.score > best.score) best = { ...f, s };
      }
      const s = best?.s ?? null, e = best ? { ...target, mb: best.mb, capMb: best.capMb } : target;
      if (s) Object.assign(s, { run: s.run + 1, reserved: s.reserved + e.mb, growth: [...s.growth, starting(e)], cpu: s.cpu + e.cpu, last: now });
      if (s && s.row.name === hold?.host) {
        const mb = lent(best!, hold);
        if (mb > hold.spare || hold.slots < 1 || e.cpu > hold.cores)
          (hold.loans ??= []).push(t.id);
        hold.spare -= mb;
        hold.growth = [...hold.growth, starting(best!)];
        hold.slots--;
        hold.cores -= e.cpu;
      }
      return { t, est: e, host: s, why, holds: null };
    };
    const ordered: Placed[] = [];
    for (const t of this.waiting(saved)) {
      const pinned = t.state === "idle";
      const p = step(t, pinned ? t.host : undefined);
      if (!p.host && !hold && !this.kept(t)) {
        const candidates = pinned ? slots.filter(s => s.row.name === t.host) : slots;
        hold = this.holdFor(t, p.est, candidates, saved?.thread === t.id ? saved : undefined);
        p.holds = hold?.host ?? null;
        if (hold?.expected && hold.expected > now) p.expectedStartAt = hold.expected;
      }
      ordered.push(p);
    }
    const followUps = ordered.filter(p => p.t.state === "idle");
    const queued = ordered.filter(p => p.t.state === "queued");
    // Only allocate bursts once every ordinary start has been booked.
    for (const {t, host:s, est:e} of queued) {
      if (!s || !t.mem_burst || s.hb.probe.os !== "linux" || hold?.host === s.row.name) continue;
      const room = placeable(s, this.cfg.floors.memReserveMb);
      e.burst = Math.max(0, Math.min(t.mem_burst, room, Math.floor(s.hb.probe.memTotalMb * 0.9)-e.mb));
      s.reserved += e.burst;
    }
    const anchor: Anchor | undefined = hold ? { host: hold.host, thread: hold.thread, baseline: hold.baseline,
      loans: hold.loans, lendUntil: hold.lendUntil } : undefined;
    return { followUps, queued, ordered, anchor };
  }

  holdOf(a: string) { return Number(this.db.meta(holdKey(a)) ?? 0); }
  // The account a turn of t bills on a host with these account tokens: "" is the host's own login. A session-billed claude
  // turn uses the host's tokens when it has any: the thread's last account while that is free, else the free one used least
  // recently. null: every account it could use is held by a usage limit. An api-billed turn pays per token and is never held.
  account(t: Pick<ThreadRow, "runner" | "billing" | "account">, accounts: string[] = []): string | null {
    if (t.runner === "command") return "";
    if (t.runner === "codex") return this.now() >= this.holdOf(CODEX) ? CODEX : null;
    if (t.billing === "api") return "";
    const mine = t.runner === "pi" ? [] : accounts;
    const free = (mine.length ? mine : [""]).filter((a) => this.now() >= this.holdOf(a));
    if (t.account && free.includes(t.account)) return t.account;
    const used = (a: string) => Number(this.db.meta(`used:${a}`) ?? 0);
    return free.sort((a, b) => used(a) - used(b))[0] ?? null;
  }

  private async place() {
    for (const t of this.db.all<ThreadRow>(`SELECT * FROM threads t WHERE state='idle' AND EXISTS(SELECT 1 FROM sends WHERE thread=t.id)
        AND (host IS NULL OR host NOT IN (SELECT name FROM hosts))`)) if (!this.frozen(t.id)) this.finish(t.id, "lost", "host removed before the follow-up could start");
    // The whole plan is made before the first launch; a start that fails keeps its room until the next tick's snapshot.
    const p = this.plan(), retried = new Set<string>();
    const prior = this.anchor();
    const chosen = p.ordered.find(x => x.t.id === prior?.thread && x.host);
    const save = (a?: Anchor) => {
      const record = JSON.stringify(a ?? null);
      if ((this.db.meta("backfill") ?? "null") !== record) this.db.setMeta("backfill",record);
    };
    if (!chosen) save(p.anchor);
    for (const { t, est, host: s } of p.ordered) {
      if (!s || retried.has(s.row.name) || this.db.host(s.row.name)?.state !== "ok" || this.db.meta(`drain:${s.row.name}`) || this.goingBack(s.row.name)) continue;
      // A start takes seconds: another release, freeze, pause or reservation since the plan was made counts too.
      if ((JSON.parse(this.db.host(s.row.name)!.hb) as Heartbeat).agentVersion !== s.hb.agentVersion) continue;
      const holder = this.db.meta(`reserve:${s.row.name}`);
      if (this.kept(t) || (holder && holder !== t.caller) || this.account(t, s.hb.accounts) === null) continue;   // or a usage limit
      // Messages sent while it was queued join its first turn; an idle thread without any was released meanwhile.
      const sends = this.db.all<{ id: number; text: string; created: number }>("SELECT id,text,created FROM sends WHERE thread=? ORDER BY id", t.id);
      if (t.state === "idle" && !sends.length) continue;
      if (await this.launch(t, s, sends, est) === "retry") retried.add(s.row.name);   // an unreachable agent: don't wait out its timeout again this tick
    }
    if (chosen && this.db.thread(chosen.t.id)?.state !== chosen.t.state) save(p.anchor);
  }

  private async cleanup() {
    const now = this.now();
    for (const t of this.db.all<ThreadRow>(
      "SELECT * FROM threads WHERE state='idle' AND idle_at+COALESCE(ttl_hours,?)*3600000<? AND NOT EXISTS(SELECT 1 FROM sends WHERE thread=threads.id)", TTL_HOURS, now))
      if (!this.frozen(t.id)) this.finish(t.id, "done", "ttl");
    // A done or cancelled thread is released at once: the agent pushes its unique work first or keeps the worktree. One cut
    // short waits for its ttl, unless its caller released it (released=2, retried whatever the ttl). Any host that
    // heartbeats takes a release, one refused for a full disk most of all; normal admission stays with fit().
    for (const t of this.db.all<ThreadRow>(
      "SELECT * FROM threads WHERE released<>1 AND host IS NOT NULL AND state IN ('done','failed','lost','stalled','cancelled')")) {
      const f = this.releaseFailed.get(t.id), st = this.db.host(t.host!)?.state;
      if (CUT.includes(t.state) && t.final_at! + (t.ttl_hours ?? TTL_HOURS) * 3600_000 >= now && this.resumable(t)) continue;
      if ((st === "ok" || st === "refused") && !(f && now - f.at < RELEASE_RETRY_MS)) await this.free(t);
    }
    this.db.run("DELETE FROM usage WHERE at<?", now - 30 * DAY);
    if (this.db.run("DELETE FROM events WHERE thread IN (SELECT id FROM threads WHERE final_at<?)", now - EVENTS_KEEP).changes)
      this.db.raw.exec("PRAGMA incremental_vacuum");
  }

  private waits() {
    const now = this.now(), late = this.db.all<ThreadRow>(
      "SELECT * FROM threads WHERE state='queued' AND created<? AND NOT EXISTS(SELECT 1 FROM reports WHERE thread=threads.id)", now - QUEUE_WAIT_MS);
    if (!late.length) return;
    // A wait that ends as running turns end is wd working: only one no host can clear by itself is reported. While one
    // host is just busy, others that lack a label or sit under the disk floor do not matter, since the busy one will take it.
    for (const { t, why } of this.plan().queued.filter((p) => !p.host && late.some((l) => l.id === p.t.id)))
      if (!Object.values(why).some((w) => BUSY.test(w))) this.reports.add(t.id, "turn", { reason: `queued ${Math.round((now - t.created) / 60_000)} min: ${whyText(why)}` });
  }

  // Once a minute, for `wd usage`: the hosts that did not take the first queued thread that waits, by the category of their
  // reason (account hold, host state, floor, ...). A host only busy with running turns is left out: that is capacity used;
  // so is one the thread could never run on (it lacks a required label).
  // why NULL: nothing queued waits.
  private sample() {
    const now = this.now(), last = this.db.get<{ at: number | null }>("SELECT MAX(at) at FROM usage")!.at ?? 0;
    if (now - last < SAMPLE_MS) return;
    const base = this.snapshot(), wait = this.plan(base).queued.find((p) => !p.host);
    const why = wait && Object.fromEntries(Object.entries(wait.why)
      .filter(([h, w]) => !/^lacks label/.test(w) && !(BUSY.test(w) && base.get(h)!.run > 0)).map(([h, w]) => [h, category(w)]));
    this.db.run("INSERT OR REPLACE INTO usage(at,why) VALUES(?,?)", now, why ? JSON.stringify(why) : null);
  }

  // Read-only: the plan the next tick follows, phrased as why each waiting entry has not started.
  queue(hosts: HostView[]): QueueView {
    const now = this.now(), until = this.holdOf(""), base = this.snapshot(), p = this.plan(base);
    const accountHolds = Object.fromEntries(this.db.all<{ k: string; v: string }>("SELECT k,v FROM meta WHERE k LIKE 'hold:%'")
      .filter((m) => Number(m.v) > now).map((m) => [m.k.slice(5), Number(m.v)]));
    const entry = (t: ThreadRow, since: number, waiting: string | null) => ({ id: t.id, caller: t.caller, repo: t.repo, tag: t.tag, title: titleOf(t), runner: t.runner ?? "claude" as const, host: t.host, since, waiting });
    const queued = p.queued.map(({ t, est, host, why, holds, expectedStartAt }) =>
      ({ ...entry(t, t.created, host ? null : whyText(why)), priority: !!t.priority, estimateMb: est.mb, memorySource: est.memorySource, memorySamples: est.memorySamples, memoryReason: t.mem_reason ?? undefined, holds, expectedStartAt, prompt: t.prompt.slice(0, 500) }));
    const followUps = this.db.all<ThreadRow & { count: number; first: number }>(
      "SELECT t.*, COUNT(*) count, MIN(s.created) first FROM sends s JOIN threads t ON t.id=s.thread GROUP BY s.thread ORDER BY MIN(s.id)").map((t) => {
      const f = p.followUps.find((x) => x.t.id === t.id), waiting = t.state === "queued" ? "joins the first turn" : t.state === "running"
        ? (this.db.all<{ id: number }>("SELECT id FROM sends WHERE thread=?", t.id).some((x) => this.offered.get(x.id)?.ok) ? "delivered, not read yet: claude reads it after its current tool call" : "current turn still running")
        : f?.host ? null : `host ${t.host}: ${f?.why[t.host ?? ""] ?? "unknown"}`;
      const texts = this.db.all<{ text: string }>("SELECT text FROM sends WHERE thread=? ORDER BY id", t.id).map((x) => x.text.slice(0, 500));
      return { ...entry(t, t.first, waiting), count: t.count, texts, holds: f?.holds ?? undefined, expectedStartAt: f?.expectedStartAt };
    });
    const idle = this.db.all<ThreadRow>("SELECT * FROM threads WHERE state='idle' AND NOT EXISTS(SELECT 1 FROM sends WHERE thread=threads.id) ORDER BY idle_at DESC")
      .map((t) => ({ id: t.id, caller: t.caller, repo: t.repo, tag: t.tag, host: t.host, since: t.idle_at ?? t.updated, turns: t.turns, lastMessage: t.last_message?.slice(0, 600) ?? null }));
    const silentCallers = this.db.all<{ caller: string; n: number; oldest: number }>(
      "SELECT caller, COUNT(*) n, MIN(created) oldest FROM reports WHERE acked IS NULL GROUP BY caller HAVING MIN(created)<? ORDER BY oldest", now - SILENT_MS)
      .map((r) => ({ caller: r.caller, unacked: r.n, oldestUnackedReportSec: Math.round((now - r.oldest) / 1000), listening: this.reports.listening(r.caller) }));
    const repoIds = Object.keys(this.repos()).sort(), elig = Object.fromEntries(repoIds.map((r) => [r, this.eligibility(r, base)]));
    const running = this.db.all<ThreadRow & { started: number; est_mb: number; mem_max: number; cpu_rate: number; mem_peak: number; paused_at: number | null }>(
      "SELECT t.*, u.started, u.est_mb, u.mem_max, u.cpu_rate, u.mem_peak, u.paused_at FROM threads t JOIN turns u ON u.thread=t.id AND u.n=t.turns WHERE t.state='running' ORDER BY u.started");
    const memory = (s?: Slot) => s && { reservedMb: s.reserved, currentMb: s.currentMb, chargedMb: [...s.releases.values()].reduce((n, r) => n + r.mb, 0),
      memReserveMb: this.cfg.floors.memReserveMb, growthMb: growthRoom(s.growth), placeableMb: placeable(s, this.cfg.floors.memReserveMb) };
    return {
      notices: this.notices(), freeze: this.freeze(), holdUntil: now < until ? until : null, accountHolds, queued, followUps, idle, silentCallers,
      hosts: hosts.map((h) => ({ ...h, ...memory(base.get(h.name)), threads: running.filter((t) => t.host === h.name)
        .map((t) => ({ id: t.id, caller: t.caller, repo: t.repo, tag: t.tag, title: titleOf(t), runner: t.runner ?? "claude" as const, turn: t.turns, startedAt: t.started,
          activity: steps(this.db, t.id, t.turns, { n: 1, results: false }).steps[0] ?? null,
          chargedMb: base.get(h.name)?.releases.get(turnKey({ thread: t.id, epoch: t.epoch, turn: t.turns }))?.mb, requestMb: t.est_mb, memoryReason: t.mem_reason ?? undefined, capMb: t.mem_max,
          currentMb: base.get(h.name)?.hb.units.find(u => u.thread === t.id && u.epoch === t.epoch && u.turn === t.turns)?.memMb,
          cpu: Math.round(t.cpu_rate * 10) / 10, memPeakMb: t.mem_peak, paused: !!t.paused_at })),
        repos: Object.fromEntries(repoIds.map((r) => [r, h.name in elig[r] ? elig[r][h.name] : "never seen"])) })),
    };
  }

  // Per host, why a new thread of this repo could not start there now, null when it could: the host as it is, before
  // the queue's planned starts are counted.
  eligibility(repo: string, base = this.snapshot()): Record<string, string | null> {
    const t = { repo, caller: "", requires: "[]", size: null, mem_min: null, mem_burst: null, runner: "claude" as const, billing: null, account: null, max_load: null, once: null, no_push: null, verdict: null, max_sec: null }, est = this.estimate(t), paused = this.paused(repo);
    return Object.fromEntries([...base.values()].map((s) => { const f = this.fit(t, est, s); return [s.row.name, paused ? "project paused" : typeof f === "string" ? f : null]; }));
  }

  views(caller: string | null) {
    const rows = caller
      ? this.db.all<ThreadRow>("SELECT * FROM threads WHERE caller=? ORDER BY created DESC LIMIT 500", caller)
      : this.db.all<ThreadRow>("SELECT * FROM threads ORDER BY created DESC LIMIT 500");
    return rows.map(threadView);
  }
}
