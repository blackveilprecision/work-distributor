// Optional client on the T3 machine. WD owns reports, T3 owns thread state.
import { createHash } from "node:crypto";
import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { call, loadCfg, qs, t3Caller as inbox, type Cfg } from "../../src/cli/client";
import type { Report } from "../../src/shared/types";

export { inbox };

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
  send: (text: string) => unknown = text => t3(["send", thread, "-"], text)) {
  const caller = inbox(thread);
  const hold = join(dir, "hold");
  const fresh = async () => {
    const rows = await pending();
    if (!rows.length) return;
    const ledger = receipts(dir);
    if (!ledger.path) return;
    const reports = rows.filter(r => r.caller === caller &&
      Number.isSafeInteger(r.id) && r.id > 0 &&
      !progress(r) &&
      !ledger.seen.has(key(r)));
    if (reports.some(r => !routineExpiry(r))) return { reports, runs: ledger.runs, run: ledger.path };
  };
  if (existsSync(hold) || !(await fresh())) return;
  const before = await show();
  if (!idle(before, thread)) return;
  // Re-read after checking T3. A concurrent foreground consumer may already have handled it.
  const batchView = await fresh();
  if (!batchView) return;
  const { reports, runs, run } = batchView;
  const now = await show();
  if (!idle(now, thread) || before.latestRunId !== now.latestRunId || existsSync(hold)) return;
  // Claim the next slot of the exact history used to filter this batch. Even two
  // different views of the latest run cannot both claim the same pending report.
  const version = String(now.latestRunId);
  if (runs.has(version)) return;
  const temp = join(dir, crypto.randomUUID());
  const ids = reports.map(r => r.id);
  const batch = { ids, keys: reports.map(key), run: version };
  try {
    writeFileSync(temp, JSON.stringify(batch), { mode: 0o600 });
    sync(temp);
    try { linkSync(temp, run); }
    catch (e: any) { if (e.code === "EEXIST") return; throw e; }
  } finally { rmSync(temp, { force: true }); }
  sync(dir);
  const text = `WD reports ${ids.join(", ")} are pending. Read wd reports --caller ${caller}. Respect existing holds and approvals. Acknowledge each report with wd ack --caller ${caller} ID only after handling it.`;
  try { await send(text); }
  catch (e) {
    // T3 might have accepted the message before the client timed out.
    console.error(reason(e, "T3 send failed"), "Unconfirmed T3 delivery. Check the thread and the WD inbox before retrying.", ids);
    return;
  }
  try {
    writeFileSync(temp, JSON.stringify({ ...batch, sent: true }), { mode: 0o600 });
    sync(temp);
    renameSync(temp, run);
    sync(dir);
  } finally { rmSync(temp, { force: true }); }
  console.log("Notified T3 of WD reports", ids);
}

// A failed inbox or T3 check must not take down the WD subscription.
export async function checkDelivery(check: () => Promise<void>) {
  try { await check(); }
  catch (e) { console.error(reason(e, "Local delivery check failed"), "Retrying on the next event or keepalive."); }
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
  while (!signal.aborted) {
    try {
      const res = await fetch(cfg.url + "/reports/stream" + query, {
        headers: { authorization: "Bearer " + cfg.token, accept: "text/event-stream" },
        redirect: "error", signal,
      });
      if (!res.ok || !res.body) throw new Failure("WD stream HTTP " + res.status);
      console.log("Listening for", caller);
      // Backlog, live reports and keepalives all trigger the same durable inbox check.
      for await (const _ of res.body) {
        if (signal.aborted) return;
        await checkDelivery(() => deliver(thread, dir, pending));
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
