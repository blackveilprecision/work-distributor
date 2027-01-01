import { createHash } from "node:crypto";
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { RepoCfg } from "./config";
import type { Ending, Load, Pause, Runner, StartStamp, ThreadState, ThreadView, Verdict } from "../shared/types";

// Preserve the entire recipe except revision pins and scratch directory names.
// Never evaluate the shell or store a second copy of the script.
export function commandKey(prompt: string) {
  const recipe = prompt
    .replace(/(\b(?:HEAD|BASE|REF|REV|SHA|COMMIT|CANDIDATE)=["']?|--(?:ref|rev|commit|detach)[= ]["']?|git checkout (?:-q )?["']?)[a-f0-9]{40}(?=["'\s;]|$)/gi, "$1<revision>")
    .replace(/(mktemp -d ["']?(?:\$HOME\/\.cache|\/tmp|\$TMPDIR)\/)[\w.-]*X{6,}(?=["'\s)]|$)/g, "$1<scratch>");
  return createHash("sha256").update(recipe).digest("hex");
}

export interface ThreadRow {
  id: string; caller: string; repo: string; ref: string; branch: string; tag: string | null;
  prompt: string; model: string | null; runner: Runner | null; billing: "api" | "session" | null; effort: string | null; account: string | null; requires: string; size: string | null; priority: number; ttl_hours: number | null;
  once: number | null; hold_mem: number | null; no_push: number | null;   // 1: SubmitRequest.once, holdMemory, noPush
  verdict: number | null;   // 1: SubmitRequest.verdict
  mem_burst?: number | null; mem_reason?: string | null;
  mem_mb: number | null; mem_group: string | null; mem_key: string | null; mem_min: number | null; max_sec: number | null;   // command jobs: memory, maxTime
  max_load: number | null;   // the max_per_host and max_running columns are unused
  state: ThreadState; host: string | null; epoch: number; turns: number; head: string | null; cost: number;
  last_message: string | null; reason: string | null; session_id: string; released: number;   // 1: worktree gone; 2: a cut-short thread's release was asked for, not confirmed
  created: number; updated: number; idle_at: number | null; final_at: number | null;
}
export interface TurnRow {
  command_start: StartStamp | null; confirmed_sec: number | null; requested_sec: number | null;
  thread: string; n: number; epoch: number; host: string; started: number; ended: number | null; kind: string | null;
  cost: number; mem_peak: number; result: string | null; est_mb: number; mem_max: number;
  last_activity: number; cpu_ms: number; committed: number;
  // cpu_rate: cores used between the last two heartbeats; cpu_at: the
  // last heartbeat's time. cpu_max: the quota it started with, twice its request, at least 8 for heavy and half the host's cores for a command (0: none).
  cpu_rate: number; cpu_at: number | null; cpu_max: number;
  paused_at: number | null; frozen: number;   // paused by the coordinator (overload) since; frozen: the agent reports the unit paused (lowest CPU weight)
  calls: string | null;   // JSON {tool_use id: deadline ms}: the turn's open Bash calls (Scheduler.openCalls)
  est_cpu: number | null;  // the CPU request (cores) the turn started with; null for turns started before 0.4.59
  load_min: number | null; load_max: number | null; load_sum: number; load_n: number;   // the host's load1 over the heartbeats during the turn
  exit_code: number | null; is_error: number | null; error: string | null; head: string | null; pushed: number | null; push_error: string | null; runner: string | null;   // see Ending
  verdict: string | null;   // JSON Verdict of a verdict job's valid answer
  taken: string | null;   // JSON of the sends rows its prompt took; they go back when it never started (Scheduler.unstarted)
}
export interface HostRow { name: string; hb: string; seen: number; state: string; reason: string | null; since: number }

const SCHEMA = `
CREATE TABLE IF NOT EXISTS threads(id TEXT PRIMARY KEY, caller TEXT NOT NULL, repo TEXT, ref TEXT, branch TEXT, tag TEXT,
  prompt TEXT, model TEXT, runner TEXT, billing TEXT, effort TEXT, requires TEXT, size TEXT, priority INTEGER DEFAULT 0, ttl_hours REAL, state TEXT,
  host TEXT, epoch INTEGER DEFAULT 0, turns INTEGER DEFAULT 0, head TEXT, cost REAL DEFAULT 0, last_message TEXT, reason TEXT,
  session_id TEXT, released INTEGER DEFAULT 0, created INTEGER, updated INTEGER, idle_at INTEGER, final_at INTEGER, account TEXT,
  max_per_host INTEGER, max_running INTEGER, max_load REAL, once INTEGER, hold_mem INTEGER, no_push INTEGER, verdict INTEGER, mem_mb INTEGER, max_sec INTEGER, mem_group TEXT, mem_min INTEGER, mem_key TEXT);
CREATE INDEX IF NOT EXISTS threads_state ON threads(state);
CREATE TABLE IF NOT EXISTS turns(thread TEXT, n INTEGER, epoch INTEGER, host TEXT, started INTEGER, ended INTEGER, kind TEXT,
  cost REAL DEFAULT 0, mem_peak INTEGER DEFAULT 0, result TEXT, est_mb INTEGER, mem_max INTEGER, last_activity INTEGER,
  cpu_ms INTEGER DEFAULT 0, committed INTEGER DEFAULT 0, cpu_rate REAL DEFAULT 0, cpu_at INTEGER,
  paused_at INTEGER, frozen INTEGER DEFAULT 0, cpu_max REAL DEFAULT 0, calls TEXT, est_cpu REAL,
  load_min REAL, load_max REAL, load_sum REAL DEFAULT 0, load_n INTEGER DEFAULT 0,
  exit_code INTEGER, is_error INTEGER, error TEXT, head TEXT, pushed INTEGER, push_error TEXT, runner TEXT, taken TEXT, verdict TEXT, PRIMARY KEY(thread, n));
-- Overload pauses (Scheduler.pace), one row per interval, ended NULL while paused; the turn's end closes an open one.
CREATE TABLE IF NOT EXISTS pauses(thread TEXT, turn INTEGER, started INTEGER, ended INTEGER);
CREATE INDEX IF NOT EXISTS pauses_turn ON pauses(thread, turn);
CREATE TRIGGER IF NOT EXISTS pauses_end AFTER UPDATE OF ended ON turns WHEN NEW.ended IS NOT NULL AND OLD.ended IS NULL
  BEGIN UPDATE pauses SET ended=NEW.ended WHERE thread=NEW.thread AND turn=NEW.n AND ended IS NULL; END;
CREATE TABLE IF NOT EXISTS events(thread TEXT, turn INTEGER, "offset" INTEGER, next_offset INTEGER, line TEXT, at INTEGER,
  PRIMARY KEY(thread, turn, "offset"));
CREATE TABLE IF NOT EXISTS reports(id INTEGER PRIMARY KEY AUTOINCREMENT, caller TEXT, thread TEXT, body TEXT, created INTEGER,
  acked INTEGER, attempts INTEGER DEFAULT 0, next_try INTEGER DEFAULT 0);
CREATE INDEX IF NOT EXISTS reports_caller ON reports(caller, acked);
CREATE TABLE IF NOT EXISTS sends(id INTEGER PRIMARY KEY AUTOINCREMENT, thread TEXT, text TEXT, created INTEGER);
CREATE TABLE IF NOT EXISTS hosts(name TEXT PRIMARY KEY, hb TEXT, seen INTEGER, state TEXT, reason TEXT, since INTEGER);
CREATE TABLE IF NOT EXISTS doctor(host TEXT, repo TEXT, ok INTEGER, output TEXT, at INTEGER, PRIMARY KEY(host, repo));
CREATE TABLE IF NOT EXISTS callers(name TEXT PRIMARY KEY, webhook TEXT);
CREATE TABLE IF NOT EXISTS reg_hosts(name TEXT PRIMARY KEY, url TEXT, token TEXT);
CREATE TABLE IF NOT EXISTS reg_repos(id TEXT PRIMARY KEY, spec TEXT);
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);
-- wd usage: once a minute, the hosts that did not take the first waiting queued thread, by reason category (Scheduler.sample).
CREATE TABLE IF NOT EXISTS usage(at INTEGER PRIMARY KEY, why TEXT);
-- Covering indexes for estimate(), which place() runs for every queued thread each tick: read from the tables, its
-- columns sit behind each thread's prompt and each turn's result, and it read megabytes a call.
DROP INDEX IF EXISTS threads_repo;
CREATE INDEX IF NOT EXISTS threads_repo_runner ON threads(repo, size, id, runner);
CREATE INDEX IF NOT EXISTS turns_done ON turns(thread, ended, started, mem_peak, cpu_ms);
`;

// The coordinator process is the only writer; every other part goes through the API.
export class Db {
  raw: Database;
  constructor(path: string, public now: () => number = Date.now) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.raw = new Database(path);
    this.raw.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA journal_size_limit=67108864;");
    // Cleanup deletes old events; incremental auto-vacuum gives their pages back to the disk. An older file switches with one VACUUM.
    // journal_size_limit: a checkpointed WAL is cut back to 64 MB, instead of staying as big as its largest write (that VACUUM).
    if ((this.raw.query("PRAGMA auto_vacuum").get() as { auto_vacuum: number }).auto_vacuum !== 2) this.raw.exec("PRAGMA auto_vacuum=INCREMENTAL; VACUUM;");
    this.raw.exec(SCHEMA);
    try { this.raw.exec("ALTER TABLE turns ADD COLUMN calls TEXT"); } catch {}   // a database from before 0.4.57
    try { this.raw.exec("ALTER TABLE turns ADD COLUMN est_cpu REAL"); } catch {}   // a database from before 0.4.59
    for (const c of ["threads ADD COLUMN max_per_host INTEGER", "threads ADD COLUMN max_running INTEGER", "threads ADD COLUMN max_load REAL",
      "turns ADD COLUMN load_min REAL", "turns ADD COLUMN load_max REAL", "turns ADD COLUMN load_sum REAL DEFAULT 0", "turns ADD COLUMN load_n INTEGER DEFAULT 0"])
      try { this.raw.exec(`ALTER TABLE ${c}`); } catch {}   // a database from before 0.4.73
    for (const c of ["threads ADD COLUMN once INTEGER", "threads ADD COLUMN hold_mem INTEGER", "threads ADD COLUMN no_push INTEGER", "turns ADD COLUMN exit_code INTEGER", "turns ADD COLUMN is_error INTEGER",
      "turns ADD COLUMN error TEXT", "turns ADD COLUMN head TEXT", "turns ADD COLUMN pushed INTEGER", "turns ADD COLUMN push_error TEXT", "turns ADD COLUMN runner TEXT", "turns ADD COLUMN taken TEXT"])
      try { this.raw.exec(`ALTER TABLE ${c}`); } catch {}   // a database from before 0.4.88
    for (const c of ["threads ADD COLUMN verdict INTEGER", "threads ADD COLUMN mem_mb INTEGER", "threads ADD COLUMN max_sec INTEGER", "turns ADD COLUMN verdict TEXT"])
      try { this.raw.exec(`ALTER TABLE ${c}`); } catch {}   // a database from before 0.4.90
    if (!this.raw.query("SELECT 1 FROM pragma_table_info('threads') WHERE name='mem_group'").get())
      this.raw.exec("ALTER TABLE threads ADD COLUMN mem_group TEXT");
    if (!this.raw.query("SELECT 1 FROM pragma_table_info('threads') WHERE name='mem_min'").get())
      this.raw.exec("ALTER TABLE threads ADD COLUMN mem_min INTEGER");
    if (!this.raw.query("SELECT 1 FROM pragma_table_info('threads') WHERE name='mem_key'").get())
      this.raw.exec("ALTER TABLE threads ADD COLUMN mem_key TEXT");
    this.tx(() => {
      for (const row of this.all<{ id: string; prompt: string }>("SELECT id,prompt FROM threads WHERE runner='command' AND mem_key IS NULL AND prompt IS NOT NULL"))
        this.run("UPDATE threads SET mem_key=? WHERE id=?", commandKey(row.prompt), row.id);
    });
    for (const column of ["mem_burst INTEGER", "mem_reason TEXT"]) {
      if (!this.raw.query("SELECT 1 FROM pragma_table_info('threads') WHERE name=?").get(column.split(" ")[0]!))
        this.raw.exec("ALTER TABLE threads ADD COLUMN " + column);
    }
    for (const c of ["command_start", "confirmed_sec", "requested_sec"])
      try { this.raw.exec(`ALTER TABLE turns ADD COLUMN ${c} INTEGER`); } catch {}
    // Before 0.4.65 every thread stored its TTL, 24 by default; NULL now means the default, which is 6 hours. SQLite cannot change a column's
    // default, and a stored 24 cannot be told from an explicit one, so those rows (explicit ones too) take the new default once.
    if ((this.raw.query("PRAGMA user_version").get() as { user_version: number }).user_version === 0) {
      this.raw.exec("UPDATE threads SET ttl_hours=NULL WHERE ttl_hours=24; PRAGMA user_version=1");
    }
  }
  all<T>(sql: string, ...p: any[]): T[] { return this.raw.query(sql).all(...p) as T[]; }
  get<T>(sql: string, ...p: any[]): T | null { return (this.raw.query(sql).get(...p) as T) ?? null; }
  run(sql: string, ...p: any[]) { return this.raw.query(sql).run(...p); }
  tx<T>(f: () => T): T { return this.raw.transaction(f)(); }

  private set(table: string, key: string, id: any, f: Record<string, any>) {
    const ks = Object.keys(f);
    if (ks.length) this.run(`UPDATE ${table} SET ${ks.map((k) => `${k}=?`).join(",")} WHERE ${key}=?`, ...ks.map((k) => f[k]), id);
  }
  thread(id: string) { return this.get<ThreadRow>("SELECT * FROM threads WHERE id=?", id); }
  setThread(id: string, f: Record<string, any>) { this.set("threads", "id", id, { ...f, updated: this.now() }); }
  host(name: string) { return this.get<HostRow>("SELECT * FROM hosts WHERE name=?", name); }
  setHost(name: string, f: Record<string, any>) { this.set("hosts", "name", name, f); }
  turn(thread: string, n: number) { return this.get<TurnRow>("SELECT * FROM turns WHERE thread=? AND n=?", thread, n); }
  meta(k: string) { return this.get<{ v: string }>("SELECT v FROM meta WHERE k=?", k)?.v ?? null; }
  setMeta(k: string, v: string) { this.run("INSERT OR REPLACE INTO meta(k,v) VALUES(?,?)", k, v); }
  // Hosts and repos registered through the API; the scheduler merges them with the ones in coord.json (see Scheduler.hostCfg / repo).
  regHosts() { return Object.fromEntries(this.all<{ name: string; url: string; token: string }>("SELECT * FROM reg_hosts").map((h) => [h.name, { url: h.url, token: h.token }])); }
  regRepos() { return Object.fromEntries(this.all<{ id: string; spec: string }>("SELECT * FROM reg_repos").map((r) => [r.id, JSON.parse(r.spec) as RepoCfg])); }
}

export function threadView(t: ThreadRow): ThreadView {
  return {
    id: t.id, caller: t.caller, repo: t.repo, ref: t.ref, branch: t.branch, tag: t.tag, state: t.state, host: t.host,
    epoch: t.epoch, turns: t.turns, head: t.head, costUsd: t.cost, lastMessage: t.last_message, reason: t.reason,
    createdAt: t.created, updatedAt: t.updated,
  };
}

export const verdictOf = (db: Db, thread: string): Verdict | undefined => {
  const v = db.get<{ verdict: string }>("SELECT verdict FROM turns WHERE thread=? AND verdict IS NOT NULL ORDER BY n DESC LIMIT 1", thread);
  return v ? JSON.parse(v.verdict) : undefined;
};
const bool = (n: number | null) => (n === null ? null : !!n);
export const endings = (db: Db, thread: string): Ending[] =>
  db.all<TurnRow>("SELECT * FROM turns WHERE thread=? AND ended IS NOT NULL ORDER BY n", thread).map((u) => ({
    turn: u.n, host: u.host, startedAt: u.started, endedAt: u.ended!, kind: u.kind!, exitCode: u.exit_code, isError: bool(u.is_error), error: u.error,
    head: u.head, pushed: bool(u.pushed), pushError: u.push_error, runner: u.runner,
  }));

const tenth = (n: number) => Math.round(n * 10) / 10;
export const loadOf = (u: Pick<TurnRow, "load_min" | "load_max" | "load_sum" | "load_n"> | null): Load | null =>
  u?.load_n ? { min: tenth(u.load_min!), mean: tenth(u.load_sum / u.load_n), max: tenth(u.load_max!) } : null;
export function pausesOf(db: Db, thread: string, turn: number): { pausedSec?: number; pauses?: Pause[] } {
  const pauses = db.all<{ start: number; end: number | null }>(`SELECT started start, ended "end" FROM pauses WHERE thread=? AND turn=? ORDER BY started`, thread, turn)
    .map((p) => ({ start: p.start, end: p.end ?? db.now() }));
  return pauses.length ? { pausedSec: pauses.reduce((s, p) => s + p.end - p.start, 0) / 1000, pauses } : {};
}
