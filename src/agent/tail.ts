// Follows one turn's out.jsonl from a persisted byte offset and reports it to the coordinator. The offset moves only
// to what the coordinator committed, so events are applied exactly once across agent restarts and coordinator outages.
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type EventsAck, type EventsBatch, MESSAGE_MAX, type StartTurn, STALL_CPU, type TurnEnd } from "../shared/types";
import { type AgentConfig, envFromFile, lastChars, post, sleep } from "./config";
import { commandRuntime, closeInput, endOf, status, stopTurn, surelyEnded, sweep, type TurnMeta } from "./launch";
import { noteTurnResult } from "./probe";
import { baseOf, pushWork, uncommitted, type Pushed } from "./workspace";
import { parseCodex, parseResult } from "../shared/result";

export interface Active {
  meta: TurnMeta; launched: boolean;   // by this agent process, not found after a restart
  cpuMs: number; memMb: number; memPeakMb: number; running: boolean; stale: boolean; done: Promise<void>; paused?: boolean; cpuQuota?: number;
  stopping?: Promise<void>;   // the stop of a stale turn: it stays active until its processes are gone
  pushed?: string;   // the HEAD the last periodic push put on the thread's branch
  blind?: boolean;   // no answer about its processes for BLIND_MS: the heartbeat reports it
}
// How long systemctl or ps may give no answer about a turn before the host is reported (and refused) for it.
export const BLIND_MS = 5 * 60_000;
// A start whose worktree is being set up. stale: stopped, released or replaced meanwhile, so it must not launch.
export interface Preparing { s: StartTurn; stale: boolean; done: Promise<void> }
export interface Ctx { cfg: AgentConfig; active: Map<string, Active>; preparing: Map<string, Preparing>; closed: boolean }

// Its epoch is dead: nothing of this turn may be committed, pushed or reported any more. Resolves once its processes are
// gone; throws when they are not, and the next stop tries again.
export function stopStale(a: Active): Promise<void> {
  a.stale = true;
  return (a.stopping ??= (async () => {
    await stopTurn(a.meta, "stale");
    for (let i = 0; ; i++) {
      const st = await status(a.meta);
      if (!st.running && !st.unknown) break;
      if (i === 25) {
        // Its tail ends with a failed stop: only the heartbeat reports it now, and the coordinator repeats the stop of a
        // turn the heartbeat calls running, also when it had been seen to end before.
        a.blind = st.unknown; a.running = true;
        throw new Error(`turn ${a.meta.key} is still running after its stop`);
      }
      await sleep(200);
    }
    a.running = a.blind = false;
  })().catch((e) => { a.stopping = undefined; throw e; }));
}

const parse = (t: string) => { try { return JSON.parse(t); } catch { return null; } };
const CHUNK = 1 << 20, BUDGET = 8 << 20, KEEP = 8000, MAX_BATCH_LINES = 500, MAX_BATCH_BYTES = 1 << 20;
// head: type, subtype and task_id of a line longer than KEEP, which the tail loop needs and its cut text cannot give
export interface Line { at: number; text: string; result?: string; head?: { type?: string; subtype?: string; task_id?: string } }

// Complete lines after `offset`, of any length: a partial line is held until its newline arrives (or, with `final`,
// until the file ends), and only then truncated to KEEP chars. `next` always sits at a line start, so a restart
// re-reads a half-written line whole. A result line is kept in full, since the turn's outcome is parsed from it.
export function readLines(file: string, offset: number, final: boolean): { lines: Line[]; next: number } {
  const lines: Line[] = [];
  let fd: number;
  try { fd = openSync(file, "r"); } catch { return { lines, next: offset }; }
  const make = (at: number, buf: Buffer): Line => {
    // Real claude does not put "type" first, so the line is parsed; result lines are small, giant lines are tool output.
    // A result line goes to the coordinator whole too: a stalled turn's report takes its cost and text from it.
    // A pi run's outcome lives in its last "turn_end" event (final message, usage, stop reason).
    let isResult = false;
    if (buf.length < 1_000_000) {
      // codex ends with turn.completed or turn.failed.
      const t = ["result", "turn_end", "turn.completed", "turn.failed"].find((t) => buf.includes(`"type":"${t}"`));
      if (t) try { isResult = JSON.parse(buf.toString()).type === t; } catch {}
    }
    // 4 bytes per char is the most a UTF-8 char takes, so decoding KEEP*4 bytes always covers KEEP chars.
    if (isResult) return { at, text: buf.toString(), result: buf.toString() };
    const line: Line = { at, text: buf.subarray(0, KEEP * 4).toString().slice(0, KEEP) };
    // A Workflow's task_started carries its whole script, so it is often longer than KEEP.
    // shortcut: a line of 1 MB or more gets no head (seen only for tool output), parse it in a streaming way if that changes.
    if (buf.length > KEEP && buf.length < 1_000_000) {
      const j = parse(buf.toString());
      if (j && typeof j === "object") line.head = { type: j.type, subtype: j.subtype, task_id: j.task_id };
      // codex writes a command's whole output ahead of its exit code: cut the output, not the end of the line.
      if (String(j?.type).startsWith("item.") && j.item) {
        const { aggregated_output: out, text } = j.item;
        if (typeof out === "string") j.item.aggregated_output = out.slice(-2000);
        if (typeof text === "string") j.item.text = text.slice(0, 6000);
        line.text = JSON.stringify(j).slice(0, KEEP);
      }
    }
    return line;
  };
  try {
    const size = fstatSync(fd).size;
    let pos = offset, start = offset, read = 0, held: Buffer[] = [];
    while (pos < size && (read < BUDGET || held.length)) {
      const chunk = Buffer.alloc(Math.min(CHUNK, size - pos));
      const n = readSync(fd, chunk, 0, chunk.length, pos);
      if (n === 0) break;
      let from = 0;
      for (let nl = chunk.indexOf(10); nl !== -1 && nl < n; nl = chunk.indexOf(10, from)) {
        lines.push(make(start, Buffer.concat([...held, chunk.subarray(from, nl)])));
        held = [];
        from = nl + 1;
        start = pos + from;
      }
      if (from < n) held.push(chunk.subarray(from, n));
      pos += n;
      read += n;
    }
    if (final && pos >= size && held.length) { lines.push(make(start, Buffer.concat(held))); start = pos; }
    return { lines, next: start };
  } finally {
    closeSync(fd);
  }
}

const PIECE = 1000, SKIP = 4 << 20;
// A command's output is not lines of JSON: each piece between newlines or \r (a progress bar) goes as one event, bytes
// that are not UTF-8 as replacement characters. A long piece is cut, and a log that runs far ahead is skipped to near
// its end: the file on the host has all of it.
export function readOutput(file: string, offset: number, final: boolean): { lines: Line[]; next: number } {
  const lines: Line[] = [];
  let fd: number;
  try { fd = openSync(file, "r"); } catch { return { lines, next: offset }; }
  const add = (at: number, text: string) => lines.push({ at, text: JSON.stringify({ type: "output", text }) });
  try {
    const size = fstatSync(fd).size;
    let pos = offset, from = 0;
    if (size - offset > SKIP) { pos = size - CHUNK; add(offset, `… ${pos - offset} bytes of output not sent`); }
    const buf = Buffer.alloc(Math.max(0, Math.min(CHUNK, size - pos)));
    const n = readSync(fd, buf, 0, buf.length, pos);
    while (from < n) {
      let end = from;
      while (end < n && end - from < PIECE && buf[end] !== 10 && buf[end] !== 13) end++;
      const sep = end < n && (buf[end] === 10 || buf[end] === 13);
      if (!sep && end - from < PIECE && !(final && pos + n >= size)) break;   // the rest of it is still to come
      if (!sep) for (let k = 0; k < 3 && (buf[end]! & 0xc0) === 0x80; k++) end--;   // not inside a character
      if (end > from) add(pos + from, buf.toString("utf8", from, end));
      from = sep ? end + 1 : end;
    }
    if (!lines.length && from) add(offset, "");   // only blank lines: the offset must still move
    if (lines[0]) lines[0].at = offset;   // blank lines ahead of it count too: the coordinator takes no batch that leaves a gap
    return { lines, next: pos + from };
  } finally {
    closeSync(fd);
  }
}

// The end of a command's output, as much as a report's message takes. where: the whole file, while the host keeps it.
function outputTail(file: string, where: string | null): string {
  let fd: number;
  try { fd = openSync(file, "r"); } catch { return ""; }
  try {
    const size = fstatSync(fd).size, buf = Buffer.alloc(Math.min(size, MESSAGE_MAX * 4));
    readSync(fd, buf, 0, buf.length, size - buf.length);
    const text = buf.toString("utf8"), note = where ? `[earlier output is in ${where}]\n` : "[earlier output cut]\n";
    return size > buf.length || text.length > MESSAGE_MAX ? note + text.slice(note.length - MESSAGE_MAX) : text;
  } finally {
    closeSync(fd);
  }
}

// codex writes its login's limits into the session file.
// shortcut: no real limit was ever seen, so what counts as one (a window at 100 %, or rate_limit_reached_type) is read
// off the fields; check it against the first real one.
export function codexLimit(home: string, id: string): TurnEnd["usageLimit"] {
  if (!/^[\w-]+$/.test(id)) return;
  let text = "";
  try {
    const dir = join(home, "sessions");
    for (const f of new Bun.Glob(`*/*/*/rollout-*-${id}.jsonl`).scanSync({ cwd: dir })) text = readFileSync(join(dir, f), "utf8");
  } catch { return; }
  for (const line of text.split("\n").reverse()) {
    if (!line.includes('"rate_limits"')) continue;
    const j = parse(line), r = j?.payload?.rate_limits ?? j?.rate_limits;
    if (!r) continue;
    const full = [r.primary, r.secondary].filter((w) => w?.used_percent >= 100), at = Math.max(0, ...full.map((w) => Number(w.resets_at) * 1000 || 0));
    // One that has reset since is an earlier turn's, not why this one failed.
    if (full.length ? at && at <= Date.now() : !r.rate_limit_reached_type) return;
    return { resetsAt: at || null };
  }
}

const num = (file: string) => (existsSync(file) ? Number(readFileSync(file, "utf8")) || 0 : 0);

// "ok": everything read was committed or the coordinator asked for a resend; "retry": coordinator down or refusing;
// "stale": a 409, the epoch is dead.
async function sendLines(ctx: Ctx, a: Active, lines: Line[], next: number, offset: { v: number }): Promise<"ok" | "retry" | "stale"> {
  const { s, dir } = a.meta;
  for (let i = 0; i < lines.length; ) {
    let j = i, bytes = 0;
    while (j < lines.length && j - i < MAX_BATCH_LINES && (bytes += lines[j].text.length) < MAX_BATCH_BYTES) j++;
    j = Math.max(j, i + 1);
    const end = j < lines.length ? lines[j].at : next;
    const body: EventsBatch = { host: ctx.cfg.name, thread: s.thread, epoch: s.epoch, turn: s.turn, offset: lines[i].at, lines: lines.slice(i, j).map((l) => l.text), nextOffset: end };
    const r = await post(ctx.cfg, "/agent/events", body);
    if (r.status === 409) return "stale";
    const committed = (r.body as EventsAck | null)?.committed;
    if (r.status !== 200 || typeof committed !== "number") return "retry";
    offset.v = committed;
    writeFileSync(join(dir, "offset"), String(committed));
    if (committed < end) return "ok";
    i = j;
  }
  return "ok";
}


// Delivered until the coordinator answers; any 4xx (a 409 stale epoch included) means it will never take it. False when
// the agent closed or the tries ran out first. A turn that went stale meanwhile needs no answer.
export async function deliverTurnEnd(ctx: Ctx, te: TurnEnd, tries = Infinity, a?: Active): Promise<boolean> {
  for (let wait = ctx.cfg.tailMs, i = 0; i < tries; wait = Math.min(wait * 2, 30_000), i++) {
    if (ctx.closed) return false;
    const r = await post(ctx.cfg, "/agent/turn-end", te);
    if (r.status >= 200 && r.status < 500 || a?.stale) return true;
    await sleep(wait);
  }
  return false;
}


export async function tailTurn(ctx: Ctx, a: Active): Promise<void> {
  const { cfg } = ctx, { meta } = a, { dir, s } = meta;
  const out = join(dir, "out.jsonl"), offset = { v: num(join(dir, "offset")) };
  const sentFile = join(dir, "turnend.json");
  let backoff = cfg.tailMs, lastPush = Date.now(), pushing: Promise<unknown> | null = null;
  // resultAt is set while nothing but neutral lines (tool_progress, command_lifecycle, ...) has followed a result. acked:
  // the input uuids results listed; open: background tasks started and not yet notified. Kept in seen.json for a restart.
  const seenFile = join(dir, "seen.json"), input = join(dir, "in.jsonl"), closed = join(dir, "closed");
  const seen = (existsSync(seenFile) && parse(readFileSync(seenFile, "utf8"))) || { result: false, acked: [], open: [] };
  let resultAt: number | null = seen.result ? Date.now() : null;
  const acked = new Set<string>(seen.acked), open = new Set<string>(seen.open);
  const closedAt = () => (existsSync(closed) ? statSync(closed).mtimeMs : null);
  // The coordinator's stall clock, as near as the agent sees it: lines other than tool_progress, CPU use and a pause restart it.
  let quietAt = Date.now(), cpuSeen = a.cpuMs, cpuAt = Date.now();
  let sureAt = Date.now(), wasLive = a.launched;   // the last clear answer about its processes; whether it certainly ran under this agent

  if (!existsSync(sentFile)) for (;;) {
    if (ctx.closed) return;
    if (a.stale) break;   // stopped for a dead epoch: nothing more is sent
    const st = await status(meta), now = Date.now();
    // A look that gave no answer changes nothing: the last known state stands.
    if (!st.unknown) {
      if (st.paused || st.cpuMs - cpuSeen >= STALL_CPU * (now - cpuAt)) quietAt = now;
      cpuSeen = st.cpuMs; cpuAt = now;
      a.running = st.running; wasLive ||= st.running; a.cpuMs = st.cpuMs; a.paused = st.paused; a.cpuQuota = st.cpuQuota; a.memMb = st.memMb; a.memPeakMb = Math.max(a.memPeakMb, st.memMb);
      sureAt = now;
    }
    const blind = now - sureAt > (cfg.blindMs ?? BLIND_MS);
    if (blind && !a.blind) console.error(`wd agent: turn ${meta.key}: no answer from ${meta.mode === "systemd" ? "systemctl --user show" : "ps"} about its processes for ${Math.round((now - sureAt) / 1000)} s`);
    a.blind = blind;
    // Blind, a turn still ends once it has certainly ended, or nobody would hear of it until the host is repaired.
    const ended = st.unknown ? surelyEnded(dir) : !st.running, gone = ended && (!st.unknown || blind);
    if (gone) a.running = false;
    // Up, also without an answer: its runtime limit holds and its input is closed. For a turn found after
    // a restart not before one look found it running: its pid may be another process's by now.
    const up = !ended && wasLive;
    // A turn has ended with its runner, in time then. What it left in the background keeps a process group (macOS) up;
    // systemd ends that itself, and its reason (out of memory) must stand.
    if (up && existsSync(join(dir, "exit"))) { if (meta.mode === "pgroup") await stopTurn(meta, "finished"); }
    // The watchdog owns its monotonic deadline, including while publishing an extension.
    else if (up && !meta.watchdog && Date.now() - meta.startedAt > s.runtimeMaxSec * 1000) await stopTurn(meta, "timeout");
    // A stream-json run waits for input after each result. Its input is closed once a result is 2 tail periods old, no
    // background task is open and every message written to it was listed in a result (when results list them at all: a
    // CLI that never does is closed without). One that does not exit 30 s later, or a session that stays up 5 min after
    // a result whatever its input, is stopped as a normal exit. One waiting on a background task is silent too.
    const done = up && resultAt !== null && !open.size;
    if (done && existsSync(input) && closedAt() === null && Date.now() - resultAt! >= 2 * cfg.tailMs
      && readFileSync(input, "utf8").split("\n").filter(Boolean).every((l) => !acked.size || acked.has(JSON.parse(l).uuid))) closeInput(dir);
    // A session that answered and waits only on background tasks with no events and no CPU (a backgrounded command left
    // open) would be stopped as stalled with its answer: it ends as finished at 90% of the coordinator's stall window.
    const idle = st.running && resultAt !== null && open.size > 0 && !!s.stallSec && now - quietAt > s.stallSec * 900;
    if (idle || st.running && done && (now - resultAt! > cfg.doneQuietSec * 1000 || now - (closedAt() ?? Infinity) > 30_000)) { resultAt = null; await stopTurn(meta, "finished"); }
    if (!gone && !pushing && Date.now() - lastPush > cfg.pushEverySec * 1000) {
      lastPush = Date.now();
      pushing = pushWork(cfg, s).then((w) => { if (w.pushed && w.head) a.pushed = w.head; }).finally(() => { pushing = null; });
    }
    // Read after the liveness check: once the process is gone nothing more can be appended.
    const { lines, next } = (s.runner === "command" ? readOutput : readLines)(out, offset.v, gone);
    for (const l of lines) {
      const j = l.result ? parse(l.result) : l.head ?? parse(l.text);
      if (j?.type !== "tool_progress") quietAt = Date.now();
      if (l.result) { writeFileSync(join(dir, "result.json"), l.result); resultAt = Date.now(); for (const u of j?.user_message_uuids ?? []) acked.add(u); continue; }
      // claude writes these after a result while it waits for input; they are not more work
      const neutral = j?.type === "tool_progress" || j?.type === "command_lifecycle" || (j?.type === "system" && !["init", "task_started", "task_notification"].includes(j.subtype));
      if (!neutral) resultAt = null;
      if (j?.type === "system" && j.subtype === "task_started") open.add(j.task_id);
      if (j?.type === "system" && j.subtype === "task_notification") open.delete(j.task_id);
    }
    if (lines.length) writeFileSync(seenFile, JSON.stringify({ result: resultAt !== null, acked: [...acked], open: [...open] }));
    const before = offset.v;
    const r = lines.length ? await sendLines(ctx, a, lines, next, offset) : "ok";
    if (r === "stale") { await stopStale(a); break; }
    if (r === "retry") { await sleep(backoff); backoff = Math.min(backoff * 2, 30_000); continue; }
    backoff = cfg.tailMs;
    const size = existsSync(out) ? statSync(out).size : 0;
    if (gone && offset.v >= size) break;
    if (!lines.length || offset.v >= size || offset.v === before) await sleep(cfg.tailMs);
  }
  await pushing;

  if (!a.stale) {
    if (!existsSync(sentFile)) {
      await sweep(meta);
      const end = await endOf(meta);
      const raw = existsSync(join(dir, "result.json")) ? readFileSync(join(dir, "result.json"), "utf8") : null;
      let result = raw ? parseResult(raw) : null, usageLimit: TurnEnd["usageLimit"];
      if (s.runner === "command") result = { isError: end.exitCode !== 0, text: outputTail(out, end.exitCode === 0 ? null : `${out} on ${cfg.name}`), totalCostUsd: 0, durationMs: Date.now() - meta.startedAt };
      else if (s.runner === "codex") {
        // From the whole file: this agent may have started after the answer was written.
        // shortcut: it and the session file are read into memory, read them in pieces if a turn's ever reach hundreds of MB.
        const c = parseCodex(existsSync(out) ? readFileSync(out, "utf8") : "");
        result = c.result;
        if (!result || result.isError) usageLimit = codexLimit(envFromFile(cfg.envFile).CODEX_HOME ?? join(process.env.HOME ?? "", ".codex"), c.threadId ?? (s.resume ? s.sessionId : ""));
      } else noteTurnResult(result);
      const err = existsSync(join(dir, "err.log")) ? readFileSync(join(dir, "err.log"), "utf8") : "";
      const noOutput = !existsSync(out) || statSync(out).size === 0;
      // 126/127 is bash failing to start claude; any other failure with no output at all never got going either.
      const kind = end.kind === "exited" && !result && (end.exitCode === 126 || end.exitCode === 127 || (end.exitCode !== 0 && noOutput)) ? "launch-failed" : end.kind;
      const w: Pushed = await pushWork(cfg, s);
      // A verdict is about the commit the job was given, wherever the reviewer has moved HEAD since; and only an exit code of
      // the runner's own counts against it, not that of a stop after its answer.
      const stopped = s.verdict && existsSync(join(dir, "reason")) && readFileSync(join(dir, "reason"), "utf8") === "finished";
      const te: TurnEnd = { runtime: commandRuntime(meta), host: cfg.name, thread: s.thread, epoch: s.epoch, turn: s.turn, exitCode: stopped ? null : end.exitCode, kind, stderrTail: lastChars(err) || (kind === "launch-failed" ? "the turn never started" : ""), result, head: s.verdict ? baseOf(meta.wt) || null : w.head, pushed: w.pushed, pushError: w.pushError, skippedNote: await uncommitted(cfg, meta.wt), memPeakMb: Math.round(a.memPeakMb), runner: s.runner ?? "claude", usageLimit };
      writeFileSync(sentFile, JSON.stringify(te));   // a restart resends this instead of pushing again
    }
    if (!(await deliverTurnEnd(ctx, JSON.parse(readFileSync(sentFile, "utf8")), Infinity, a))) return;
  }
  if (a.stale) await stopStale(a);
  writeFileSync(join(dir, "ended"), String(Date.now()));
  ctx.active.delete(meta.key);
}
