// The agent's HTTP side (start, stop, release, doctor, probe), the heartbeat loop and the restart recovery.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { COMMAND_LIMIT_SEC, RUNNERS, type Deliver, type DoctorRequest, type DoctorResult, type Heartbeat, type HeartbeatReply, type Release, type StartTurn, type StopTurn, type TurnEnd, turnKey, type UnitStatus } from "../shared/types";
import { type AgentConfig, lastChars, loginPath, post, run } from "./config";
import { watchdogSample, accountNames, launch, readMeta, turnDir, userLine, quotaArgs, weightArgs } from "./launch";
import { probe } from "./probe";
import { SWEEP_EVERY_MS, sweepOrphans, trimCaches, trimming } from "./sweep";
import { type Active, type Ctx, deliverTurnEnd, type Preparing, stopStale, tailTurn } from "./tail";
import { ensureMirror, git, prepareWorktree, releaseWorktree, resolveRef, wtPath } from "./workspace";

import { replaceBinary, wantUpdate } from "./update";
import { knowsWatchdog, VERSION } from "../shared/version";

function track(ctx: Ctx, meta: ReturnType<typeof readMeta>, launched = false): Active {
  const a: Active = { meta, launched, cpuMs: 0, memMb: 0, memPeakMb: 0, running: true, stale: false, done: Promise.resolve() };
  ctx.active.set(meta.key, a);
  a.done = tailTurn(ctx, a).catch((e) => console.error(`tail ${meta.key} crashed:`, e));
  return a;
}

class Refused extends Error {}

// Accepting a start is quick: it checks, then prepares and launches in the background, because a first clone can take
// minutes and the coordinator would give up long before and start the same thread again. A failure there comes back as
// a launch-failed turn-end. One thread runs one turn at a time: the coordinator only sends a newer epoch once it has given
// up on the older one (its reply was lost), so the older turn, live or being prepared, is stopped and gone before the
// newer one is prepared. A start that is no newer is refused.
async function start(ctx: Ctx, s: StartTurn): Promise<void> {
  const { cfg } = ctx, key = turnKey(s), dir = turnDir(cfg, key);
  if (ctx.active.has(key) || ctx.preparing.has(key) || existsSync(join(dir, "meta.json"))) return;   // a retried start of a turn we already have
  if (s.runner && !RUNNERS.includes(s.runner)) throw new Refused(`unknown runner ${String(s.runner).slice(0, 40)}`);   // never run as claude instead
  const live = [...ctx.active.values()].filter((a) => a.meta.s.thread === s.thread && (a.running || a.stale));
  for (const a of live) if (!a.stale && a.meta.s.epoch >= s.epoch) throw new Refused(`thread ${s.thread} already has a live turn (epoch ${a.meta.s.epoch})`);
  const older = [...ctx.preparing.values()].filter((p) => p.s.thread === s.thread);
  for (const p of older) if (!p.stale && p.s.epoch >= s.epoch) throw new Refused(`thread ${s.thread} is already being prepared (epoch ${p.s.epoch})`);
  if (s.resume && !existsSync(wtPath(cfg, s.thread))) throw new Refused(`worktree for ${s.thread} is gone, cannot resume`);   // not a 500: a retry would hold up the host's other starts
  for (const p of older) p.stale = true;
  // Both: a tail that crashed is done with its processes still running.
  const gone = [...older.map((p) => p.done), ...live.flatMap((a) => [stopStale(a), a.done])];
  const me: Preparing = { s, stale: false, done: Promise.resolve() };
  let failed: string | null = null;
  ctx.preparing.set(key, me);
  me.done = (async () => {
    try {
      await Promise.all(gone);
      // One of the older starts may have come up meanwhile and outlived its stop: nothing may run beside it.
      await Promise.all([...ctx.active.values()].filter((a) => a.meta.s.thread === s.thread && (a.running || a.stale)).map(stopStale));
      await trimming.get(s.thread);
      if (me.stale) return;
      const wt = await prepareWorktree(cfg, s);
      if (me.stale) return;
      const a = track(ctx, await launch(cfg, s, wt), true);
      // Stopped while it was being launched. A stop that fails leaves the turn to the heartbeat; its directory must stay.
      if (me.stale) await stopStale(a).catch((e) => console.error("wd agent:", (e as Error).message));
    } catch (e) {
      rmSync(dir, { recursive: true, force: true });
      failed = (e as Error).message;
    }
  })();
  // Reported outside done: a release or a newer start waits for the worktree, not for the coordinator to answer.
  void me.done.then(async () => { if (failed !== null && !me.stale) await failStart(ctx, s, failed); }).finally(() => ctx.preparing.delete(key));
}

async function failStart(ctx: Ctx, s: StartTurn, msg: string) {
  const te: TurnEnd = { host: ctx.cfg.name, thread: s.thread, epoch: s.epoch, turn: s.turn, exitCode: null, kind: "launch-failed", stderrTail: lastChars(msg), result: null, head: null, pushed: false, pushError: null, memPeakMb: 0, runner: s.runner ?? "claude" };
  await deliverTurnEnd(ctx, te, 40);
}

// Stopped by the coordinator or a heartbeat.
async function stop(ctx: Ctx, st: StopTurn) {
  for (const p of ctx.preparing.values()) if (p.s.thread === st.thread && p.s.epoch === st.epoch) p.stale = true;
  for (const a of ctx.active.values()) if (a.meta.s.thread === st.thread && a.meta.s.epoch === st.epoch) await stopStale(a);
}

// A message for the running turn goes into its input, and claude reads it after its current tool call. Refused once the
// tailer has closed that input (checked and written with no await between, so a message is either in before the close or
// refused), and for a pi turn, a stale one or one with under 10% of its runtime left: the coordinator keeps it for a follow-up.
function deliver(ctx: Ctx, d: Deliver) {
  const a = [...ctx.active.values()].find((a) => a.meta.s.thread === d.thread && a.meta.s.epoch === d.epoch && a.meta.s.turn === d.turn);
  const input = a ? join(a.meta.dir, "in.jsonl") : "";
  if (!a || a.stale || !a.running || !existsSync(input) || existsSync(join(a.meta.dir, "closed")) || Date.now() - a.meta.startedAt > a.meta.s.runtimeMaxSec * 900)
    throw new Refused(`turn ${d.thread}-${d.epoch}-${d.turn} takes no more messages`);
  if (!readFileSync(input, "utf8").includes(`"uuid":${JSON.stringify(d.uuid)}`)) appendFileSync(input, userLine(d.uuid, d.text));   // a retry is added once
}

async function release(ctx: Ctx, r: Release) {
  const { cfg } = ctx;
  for (const p of [...ctx.preparing.values()].filter((p) => p.s.thread === r.thread)) { p.stale = true; await p.done; }
  for (const a of [...ctx.active.values()].filter((a) => a.meta.s.thread === r.thread)) { await stopStale(a); await a.done; ctx.active.delete(a.meta.key); }   // a crashed tail does not take itself off
  await releaseWorktree(cfg, r.thread);
  const turns = join(cfg.dataDir, "turns");
  if (existsSync(turns)) for (const n of readdirSync(turns)) if (new RegExp(`^${r.thread}-\\d+-\\d+$`).test(n)) rmSync(join(turns, n), { recursive: true, force: true });
}

async function doctor(cfg: AgentConfig, r: DoctorRequest): Promise<DoctorResult> {
  try {
    const mirror = await ensureMirror(cfg, r.repoId, r.repoUrl);
    // By name: the branch the mirror's HEAD points to is as old as the clone, and a fetch moves only origin's.
    const commit = await resolveRef(cfg, mirror, r.defaultRef ?? ((await git(cfg, mirror, ["symbolic-ref", "-q", "HEAD"])).out.replace("refs/heads/", "") || "HEAD"));
    const wt = join(cfg.dataDir, "doctor", r.repoId.replaceAll("/", "__"));
    rmSync(wt, { recursive: true, force: true });
    mkdirSync(join(cfg.dataDir, "doctor"), { recursive: true });
    const w = await git(cfg, mirror, ["worktree", "add", "-q", "--detach", wt, commit]);
    if (!w.ok) return { ok: false, output: lastChars(`worktree: ${w.err}`) };
    try {
      const c = await run(["/bin/sh", "-c", r.command], { cwd: wt, timeout: 600_000, env: { ...process.env, PATH: cfg.path ?? process.env.PATH } });
      return { ok: c.ok, output: lastChars([c.out, c.err].filter(Boolean).join("\n")) };
    } finally {
      await git(cfg, mirror, ["worktree", "remove", "--force", wt]);
      rmSync(wt, { recursive: true, force: true });
    }
  } catch (e) {
    return { ok: false, output: lastChars((e as Error).message) };
  }
}

// The turns on disk whose end the coordinator has not taken yet.
function unendedTurns(cfg: AgentConfig): string[] {
  const turns = join(cfg.dataDir, "turns");
  return existsSync(turns) ? readdirSync(turns).filter((n) => !existsSync(join(turns, n, "ended")) && existsSync(join(turns, n, "meta.json"))) : [];
}
// Every turn this host answers for. Read from disk, not from memory: a turn whose record cannot be read or whose tail crashed
// must not look gone while its processes may run.
const heldTurns = (ctx: Ctx) => [...new Set([...ctx.preparing.keys(), ...unendedTurns(ctx.cfg)])];

function liveRuntime(a: Active) {
  const dir = a.meta.dir;
  if (!a.meta.watchdog || a.stale || !a.running || a.blind || existsSync(join(dir, "exit")) || existsSync(join(dir, "reason"))) return;
  return watchdogSample(a.meta);
}

async function beat(ctx: Ctx) {
  const { cfg } = ctx;
  const p = await probe(cfg).catch((e) => ({
    os: process.platform === "linux" ? "linux" : "darwin", cores: 0, memTotalMb: 0, memAvailMb: 0, diskFreePct: 0,
    claudeVersion: null, loginOk: false, loginError: null, loginExpiresAt: null, problems: [`probe failed: ${(e as Error).message}`],
  } as const));
  const blind = [...ctx.active.values()].filter((a) => a.blind).length;
  const problems = blind ? [...p.problems, `${blind} running turn(s) cannot be checked: ${process.platform === "linux" ? "systemctl --user show" : "ps"} gives no answer`] : p.problems;
  const units: UnitStatus[] = [...ctx.active.values()].map((a) => ({ thread: a.meta.s.thread, epoch: a.meta.s.epoch, turn: a.meta.s.turn, running: a.running, extendable: liveRuntime(a), cpuMs: Math.round(a.cpuMs), memMb: Math.round(a.memMb), memPeakMb: Math.round(a.memPeakMb), paused: !!a.paused, pushed: a.pushed, cpuQuota: a.cpuQuota }));
  const hb: Heartbeat = { host: cfg.name, agentVersion: VERSION, probe: { ...p, problems } as Heartbeat["probe"], units, turns: heldTurns(ctx), labels: cfg.labels, maxThreads: cfg.maxThreads, accounts: accountNames(cfg), disabledAccounts: accountNames(cfg, ".token.disabled") };
  const r = await post(cfg, "/agent/heartbeat", hb);
  // The coordinator names turns whose epoch is stale or whose thread was cancelled; they die here.
  if (r.status !== 200) return;
  const reply = r.body as HeartbeatReply | null;
  for (const st of reply?.stop ?? []) stop(ctx, st).catch((e) => console.error("wd agent:", (e as Error).message));   // the next heartbeat's reply names it again
  for (const e of reply?.extend ?? []) {
    const a = ctx.active.get(turnKey(e)), r = a && liveRuntime(a);
    if (ctx.closed || !a || !r || a.meta.s.thread !== e.thread || a.meta.s.epoch !== e.epoch || a.meta.s.turn !== e.turn ||
        r.elapsedMs >= r.maxSec * 1000 || !Number.isSafeInteger(e.maxSec) || e.maxSec <= r.maxSec || e.maxSec > COMMAND_LIMIT_SEC) continue;
    const path = join(a.meta.dir, "extend");
    try {
      writeFileSync(path + ".tmp", e.maxSec + "\n");
      renameSync(path + ".tmp", path);
    } catch (err) { console.error("wd agent: extension pending", a.meta.key, err); }
  }
  // CPU weight (pause, resume) and quota of an overloaded host's turns (Linux units only): the coordinator resends until a
  // heartbeat reports the new state.
  const set = <T extends StopTurn>(list: T[] | undefined, args: (a: Active, st: T) => string[]) => {
    for (const st of list ?? []) for (const a of ctx.active.values())
      if (a.meta.s.thread === st.thread && a.meta.s.epoch === st.epoch && a.meta.mode === "systemd" && a.running && !a.stale)
        void run(args(a, st), { timeout: 20_000 }).then((r) => { if (!r.ok) console.error(`wd agent: set-property ${a.meta.unit}: ${r.err}`); });
  };
  set(reply?.pause, (a) => weightArgs(a.meta.unit!, true, a.meta.s.cpuWeight));
  set(reply?.resume, (a) => weightArgs(a.meta.unit!, false, a.meta.s.cpuWeight));
  set(reply?.quota, (a, st) => quotaArgs(a.meta.unit!, st.cores));
  if (reply?.diskFloorBytes && !trim) trim = trimCaches(ctx, reply.diskFloorBytes, !!reply.frozen).catch((e) => console.error("wd agent: cache trim:", e)).finally(() => { trim = null; });
  // In the background: heartbeats go on while the binary downloads, or a slow download gets the host marked lost.
  const safe = () => !ctx.closed && !ctx.preparing.size && (knowsWatchdog(reply?.update ?? "") || ![...ctx.active.values()].some(a => a.meta.watchdog));
  if (!updating && safe() && wantUpdate(reply?.update)) {
    const v = reply!.update!;
    updating = replaceBinary(v, process.execPath, process.platform, process.arch, undefined, safe).then((installed) => {
      if (!installed || !safe()) return;
      console.error(`wd agent: updated ${VERSION} -> ${v}; exiting for the service manager to restart it`);
      process.exit(0);
    }, (e) => console.error(`wd agent: update to ${v} failed (retrying in 1 to 10 minutes):`, (e as Error).message)).finally(() => { updating = null; });
  }
}
let updating: Promise<void> | null = null, trim: Promise<unknown> | null = null;

export async function startAgent(cfg: AgentConfig) {
  mkdirSync(cfg.dataDir, { recursive: true });
  cfg.path ??= await loginPath();
  const ctx: Ctx = { cfg, active: new Map(), preparing: new Map(), closed: false };
  // Resume tailing every turn that never wrote `ended`: its process may well have kept running while we were down.
  for (const n of unendedTurns(cfg)) {
    try { track(ctx, readMeta(turnDir(cfg, n))); } catch (e) { console.error(`wd agent: turn ${n} has no readable meta.json:`, (e as Error).message); }   // one bad file must not keep the agent down
  }

  const [hostname, port] = [cfg.listen.slice(0, cfg.listen.lastIndexOf(":")), Number(cfg.listen.slice(cfg.listen.lastIndexOf(":") + 1))];
  const json = (o: unknown, status = 200) => Response.json(o, { status });
  const server = Bun.serve({
    hostname, port, maxRequestBodySize: 2 ** 32,   // the database copy can outgrow Bun's 128 MB
    async fetch(req) {
      if (req.headers.get("authorization") !== `Bearer ${cfg.token}`) return json({ error: "unauthorized" }, 401);
      const path = new URL(req.url).pathname;
      try {
        if (req.method === "GET" && path === "/probe") return json(await probe(cfg, Infinity));   // asked for (doctor, install): wait for the real checks
        if (req.method !== "POST") return json({ error: "not found" }, 404);
        // The coordinator's own copy of its database and settings (coord/backup.ts): both hold tokens.
        const copy = path.match(/^\/backup\/(wd\.sqlite|coord\.json)$/)?.[1];
        if (copy) {
          const dir = join(cfg.dataDir, "coord"), tmp = join(dir, `${copy}.new`);
          mkdirSync(dir, { recursive: true, mode: 0o700 });
          rmSync(tmp, { force: true });
          writeFileSync(tmp, "", { mode: 0o600 });
          await Bun.write(tmp, new Response(req.body));
          renameSync(tmp, join(dir, copy));
          return json({ ok: true });
        }
        const b: any = await req.json().catch(() => null);
        if (!b || typeof b !== "object") return json({ error: "json body required" }, 400);
        if (path === "/start") {
          for (const k of ["thread", "repoUrl", "repoId", "ref", "branch", "sessionId", "prompt"]) if (typeof b[k] !== "string") return json({ error: `start: ${k} must be a string` }, 400);
          await start(ctx, b as StartTurn);
          return json({ ok: true });
        }
        if (path === "/deliver") {
          for (const k of ["thread", "uuid", "text"]) if (typeof b[k] !== "string") return json({ error: `deliver: ${k} must be a string` }, 400);
          deliver(ctx, b as Deliver);
          return json({ ok: true });
        }
        if (path === "/stop") { await stop(ctx, b); return json({ ok: true }); }
        if (path === "/release") { await release(ctx, b); return json({ ok: true }); }
        if (path === "/doctor") return json(await doctor(cfg, b));
        return json({ error: "not found" }, 404);
      } catch (e) {
        return json({ error: (e as Error).message }, e instanceof Refused ? 409 : 500);
      }
    },
  });

  // Each runs again a while after its last run ends. The timers are unref'd so a stopped agent exits at once, not after a sleep.
  const every = (label: string, ms: number, fn: () => Promise<unknown>) => void (async () => {
    while (!ctx.closed) {
      await fn().catch((e) => console.error(`${label}:`, e));
      await new Promise<void>((r) => setTimeout(r, ms).unref());
    }
  })();
  every("heartbeat", cfg.heartbeatSec * 1000, () => beat(ctx));
  every("orphan sweep", SWEEP_EVERY_MS, () => sweepOrphans(ctx));   // the first sweep waits for the turns above to be tailed again

  // Closing leaves turns running: they are detached on purpose, and the next agent picks their tails up.
  return { port: server.port, ctx, close: async () => { ctx.closed = true; await server.stop(true); } };
}
