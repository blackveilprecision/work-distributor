// Optional client on the T3 machine. WD owns reports, T3 owns thread state.
import { createHash } from "node:crypto";
import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { call, loadCfg, qs, type Cfg } from "../../src/cli/client";
import type { Report } from "../../src/shared/types";

export function inbox(thread: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9:_.-]+$/.test(thread)) throw Error("Missing or invalid T3 thread id");
  return "t3-" + createHash("sha256").update(thread).digest("hex").slice(0, 32);
}

type View = Record<string, unknown>;
function monitorOnly(t: View) {
  const tasks = t.pendingBackgroundTasks;
  if (t.status !== "waiting" || t.waitingForInput !== false || t.blockedOnThreadWait !== false ||
      !Array.isArray(tasks) || tasks.length === 0 || !Array.isArray(t.pullRequests)) return false;
  const watches = new Set(t.pullRequests.filter(pr => pr?.watching === true)
    .map(pr => `pull-request-watch:${pr.host}/${pr.repository}#${pr.number}`));
  // Consume each match once so duplicate task IDs fail closed.
  return tasks.every(task => task?.kind === "monitor" && task.awaited === true && watches.delete(task.taskId));
}

export function idle(t: View, id: string) {
  const monitor = monitorOnly(t);
  return t.threadId === id && (t.status === "completed" || monitor) && t.activeRunId === null &&
    !t.waitingForInput && !t.blockedOnThreadWait &&
    typeof t.latestRunId === "string" && !!t.latestRunId &&
    t.archived === false && t.snoozed === false && t.settled === false &&
    typeof t.title === "string" && !/(^|[^a-z0-9])(retired|held|hold|paused)($|[^a-z0-9])/i.test(t.title) &&
    t.pendingRequestCount === 0 && !Object.entries(t).some(([k,v]) =>
      !(monitor && k === "pendingBackgroundTasks") && /pending|queued/i.test(k) && (Array.isArray(v) ? v.length : !!v));
}

// Only locally generated stage names and numeric status belong in listener logs.
class Failure extends Error {}
const reason = (e: unknown, fallback: string) => e instanceof Failure ? e.message : fallback;

async function t3(args: string[], input?: string, timeout = input ? 15000 : 45000) {
  const stage = input ? "T3 send" : args[0] === "list" ? "T3 list" : "T3 show";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const start = performance.now();
  try {
    const p = Bun.spawn(["t3", "thread", ...args], {
      stdin: input ? Buffer.from(input) : "ignore", stdout: input ? "ignore" : "pipe", stderr: "ignore",
    });
    const reader = p.stdout?.getReader();
    const output = async () => {
      const decoder = new TextDecoder();
      let text = "";
      while (reader) {
        const chunk = await reader.read();
        if (chunk.done) break;
        text += decoder.decode(chunk.value, { stream: true });
      }
      return text + decoder.decode();
    };
    // A launcher can exit while a descendant still holds the pipe open.
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Failure(stage + " timeout after " + timeout + "ms"));
        void reader?.cancel().catch(() => {});
        try { if (p.exitCode === null && !p.signalCode) p.kill("SIGKILL"); } catch { /* already exited */ }
      }, timeout);
    });
    const [code, text] = await Promise.race([Promise.all([p.exited, output()]), deadline]);
    const ms = Math.round(performance.now() - start);
    if (code !== 0 || p.signalCode) throw new Failure(stage + " exit " + code + " after " + ms + "ms");
    if (ms >= 15000) console.error(stage, "slow", ms, "ms");
    if (!input) {
      try { return JSON.parse(text); }
      catch { throw new Failure(stage + " invalid JSON"); }
    }
  } catch (e) { throw new Failure(reason(e, stage + " unavailable")); }
  finally { clearTimeout(timer); }
}

const key = (r: Report) => [r.id, r.createdAt, r.thread].join(":");

// Unknown fields could carry work. Only suppress notices with the known empty payload.
const noticeFields = new Set("caller thread tag kind state host isError message branch head pushed turnCostUsd turnSeconds reason truncated id createdAt".split(" "));
function emptyNotice(r: Report) {
  return r.isError === false &&
    r.message === null && r.truncated === false && r.pushed === false && r.turnCostUsd === 0 && r.turnSeconds === 0 &&
    typeof r.thread === "string" && !!r.thread && Number.isSafeInteger(r.createdAt) && typeof r.branch === "string" &&
    [r.tag, r.head, r.host].every(v => v === null || typeof v === "string") &&
    Object.keys(r).every(k => noticeFields.has(k));
}

function progress(r: Report) {
  return r.kind === "turn" && (r.state === "queued" || r.state === "running") && emptyNotice(r) &&
    typeof r.reason === "string" && /^(queued [0-9]+ min: |account |rate-limit: |host-asleep$)/.test(r.reason);
}

function routineExpiry(r: Report) {
  return r.kind === "final" && r.state === "done" && r.reason === "ttl" && emptyNotice(r);
}

// A burst of finished jobs wakes the lead once. Only a clean success may wait: an explicit command exit of zero and
// no errors, warnings or unknown fields. Agent replies may include questions. Anything else is delivered at once.
const BURST_MS = 45_000;
const RETRY_MS = 25_000;
const resultFields = new Set([...noticeFields, ..."load pausedSec pauses usageLimit exitCode verdict".split(" ")]);
function routineResult(r: Report) {
  return r.kind === "final" && r.state === "done" &&
    r.isError === false && r.reason === null && (r.message === null || typeof r.message === "string") &&
    r.truncated === false && r.usageLimit == null && r.verdict == null && r.exitCode === 0 &&
    Object.keys(r).every(k => resultFields.has(k));
}

// What the watcher does next: `at` re-checks when a deferred burst is due, `retry` on a later keepalive (busy lead, hold or
// failed check). Without either, nothing changes until the next report.
export type Next = { at?: number; retry?: boolean };
type Batch = { reports: Report[]; runs: Set<string>; run: string };
export type Opts = { now?: () => number; window?: number; signal?: AbortSignal; first?: Map<string, number> };

function sync(path: string) {
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function receipts(dir: string) {
  const seen = new Set<string>(), runs = new Set<string>();
  let n = 0;
  for (;;) {
    const path = join(dir, "batch-" + ++n);
    if (!existsSync(path)) return { seen, runs, path };
    let batch;
    try { batch = JSON.parse(readFileSync(path, "utf8")); }
    catch { throw Error("Unreadable delivery receipt: " + path); }
    if (!batch.sent) {
      console.error("Unconfirmed delivery. Reconcile before resuming:", path, batch.ids);
      return { seen, runs, path: null };
    }
    runs.add(batch.run);
    for (const item of batch.keys) seen.add(item);
  }
}

// The CLI summary identifies awaited tasks. Show carries the active run and approval count.
export async function readThread(thread: string, read: (args: string[]) => any = t3) {
  const t: View = (await read(["show", "--json", "--messages", "1", thread])).thread;
  if (t.status !== "waiting") return t;
  if (t.threadId !== thread || typeof t.projectId !== "string" || typeof t.updatedAt !== "string") return {};
  const rows: View[] = await read(["list", "--json", "--project", t.projectId]);
  const row = rows.find(r => r.threadId === thread && r.projectId === t.projectId);
  if (!row || row.status !== t.status || row.latestRunId !== t.latestRunId ||
      row.updatedAt !== t.updatedAt || row.snoozed !== false || row.settled !== false) return {};
  return { ...row, ...t };
}

export async function deliver(thread: string, dir: string, pending: () => Promise<Report[]>,
  show: () => View | Promise<View> = () => readThread(thread),
  send: (text: string) => unknown = text => t3(["send", thread, "-"], text),
  { now = Date.now, window = BURST_MS, signal, first = new Map<string, number>() }: Opts = {}): Promise<Next> {
  const caller = inbox(thread);
  const hold = join(dir, "hold");
  const fresh = async (): Promise<{ batch?: Batch; next: Next }> => {
    const rows = await pending();
    if (!rows.length) { first.clear(); return { next: {} }; }
    const ledger = receipts(dir);
    if (!ledger.path) return { next: { retry: true } };
    const reports = rows.filter(r => r.caller === caller &&
      Number.isSafeInteger(r.id) && r.id > 0 &&
      !progress(r) &&
      !ledger.seen.has(key(r)));
    const results = reports.filter(routineResult);
    const urgent = reports.some(r => !routineExpiry(r) && !routineResult(r));
    for (const k of first.keys()) if (!results.some(r => key(r) === k)) first.delete(k);
    if (!urgent && !results.length) return { next: {} };
    // The window starts at the first eligible report, whichever of the report's own time and this listener's first
    // sight is earlier, and is never extended: a busy lead or a restart does not delay a due report again.
    const t = now();
    let due = Infinity;
    for (const r of results) {
      const k = key(r);
      if (!first.has(k)) first.set(k, t);
      due = Math.min(due, Math.min(first.get(k)!, Number.isSafeInteger(r.createdAt) ? r.createdAt : Infinity) + window);
    }
    if (!urgent && due > t) return { next: { at: due } };
    return { batch: { reports, runs: ledger.runs, run: ledger.path }, next: {} };
  };
  if (existsSync(hold)) return { retry: true };
  const start = await fresh();
  if (!start.batch) return start.next;
  const before = await show();
  if (!idle(before, thread)) return { retry: true };
  // Re-read after checking T3. A concurrent foreground consumer may already have handled it.
  const again = await fresh();
  if (!again.batch) return again.next;
  const { reports, runs, run } = again.batch;
  const current = await show();
  if (signal?.aborted || !idle(current, thread) || before.latestRunId !== current.latestRunId || existsSync(hold)) return { retry: true };
  // Claim the next slot of the exact history used to filter this batch. Even two
  // different views of the latest run cannot both claim the same pending report.
  const version = String(current.latestRunId);
  if (runs.has(version)) return { retry: true };
  const temp = join(dir, crypto.randomUUID());
  const ids = reports.map(r => r.id);
  const batch = { ids, keys: reports.map(key), run: version };
  try {
    writeFileSync(temp, JSON.stringify(batch), { mode: 0o600 });
    sync(temp);
    try { linkSync(temp, run); }
    catch (e: any) { if (e.code === "EEXIST") return { retry: true }; throw e; }
  } finally { rmSync(temp, { force: true }); }
  sync(dir);
  const text = `WD reports ${ids.join(", ")} are pending. Read wd reports --caller ${caller}. Respect existing holds and approvals. Acknowledge each report with wd ack --caller ${caller} ID only after handling it.`;
  try { await send(text); }
  catch (e) {
    // T3 might have accepted the message before the client timed out.
    console.error(reason(e, "T3 send failed"), "Unconfirmed T3 delivery. Check the thread and the WD inbox before retrying.", ids);
    return { retry: true };
  }
  try {
    writeFileSync(temp, JSON.stringify({ ...batch, sent: true }), { mode: 0o600 });
    sync(temp);
    renameSync(temp, run);
    sync(dir);
  } finally { rmSync(temp, { force: true }); }
  console.log("Notified T3 of WD reports", ids);
  return {};
}

// A failed inbox or T3 check must not take down the WD subscription.
export async function checkDelivery(check: () => Promise<Next | void>): Promise<Next> {
  try { return await check() ?? {}; }
  catch (e) {
    console.error(reason(e, "Local delivery check failed"), "Retrying on a later keepalive.");
    return { retry: true };
  }
}

// An SSE chunk made only of comments is a keepalive. A report, or part of one, is anything else.
export const isKeepalive = (chunk: string) => /^(?::[^\n]*\n|\n)+$/.test(chunk);

// Serializes checks. Events that arrive during one share a single follow-up. A keepalive repeats the check only after a
// busy lead, a hold or a failure, and not within RETRY_MS of the last one. A deferred burst has its own timer.
export function pump(check: () => Promise<Next | void>, now = Date.now,
  after = (ms: number, fn: () => void) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); }) {
  let stopped = false, busy = false, queued = false, next: Next = {}, last = -Infinity, cancel = () => {};
  const run = async () => {
    if (stopped) return;
    if (busy) { queued = true; return; }
    busy = true;
    try {
      do {
        queued = false; cancel(); last = now();
        next = await checkDelivery(check);
        if (stopped) return;
        if (next.at !== undefined) cancel = after(Math.max(0, next.at - now()), () => { void run(); });
      } while (queued);
    } finally { busy = false; }
  };
  return {
    report: run,
    keepalive() { if (!busy && next.retry && now() - last >= RETRY_MS) void run(); },
    stop() { stopped = true; cancel(); },
  };
}

export async function watch(cfg: Cfg, thread: string, dir: string, signal: AbortSignal) {
  const caller = inbox(thread);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  receipts(dir);
  const query = qs({caller});
  const pending = async () => {
    try { return await call(cfg, "GET", "/reports" + query); }
    catch { throw new Failure("WD inbox unavailable"); }
  };
  const first = new Map<string, number>();
  const checks = pump(() => deliver(thread, dir, pending, undefined, undefined, { first, signal }));
  signal.addEventListener("abort", () => checks.stop());
  const decoder = new TextDecoder();
  while (!signal.aborted) {
    try {
      const res = await fetch(cfg.url + "/reports/stream" + query, {
        headers: { authorization: "Bearer " + cfg.token, accept: "text/event-stream" },
        redirect: "error", signal,
      });
      if (!res.ok || !res.body) throw new Failure("WD stream HTTP " + res.status);
      console.log("Listening for", caller);
      // Backlog and live reports trigger the durable inbox check without waiting for the one before.
      for await (const chunk of res.body) {
        if (signal.aborted) return;
        if (isKeepalive(decoder.decode(chunk, { stream: true }))) checks.keepalive();
        else void checks.report();
      }
    } catch (e) {
      if (!signal.aborted) console.error(reason(e, "WD stream unavailable"), "Reconnecting.");
    }
    if (!signal.aborted) await Bun.sleep(5000);
  }
}

if (import.meta.main) {
  const thread = process.env.T3CODE_THREAD_ID ?? "";
  const caller = inbox(thread);
  const cfg = loadCfg();
  const dir = join(homedir(), ".local", "state", "wd-t3", caller);
  console.log("State:", dir);
  await watch(cfg, thread, dir, new AbortController().signal);
}
