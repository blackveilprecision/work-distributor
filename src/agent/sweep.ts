// Orphan sweep: what is left on disk for threads the coordinator no longer holds (a release that never arrived, a thread
// lost with its host, an agent that crashed mid-turn). The coordinator's list is the only authority: without it, nothing
// is removed. A thread with a turn that may still run is never touched, and neither is anything younger than a day, which
// also covers a start the coordinator has claimed but this agent has not been told about yet.
import { existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, statfsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { AgentThreads } from "../shared/types";
import { get } from "./config";
import { readMeta, status } from "./launch";
import type { Ctx } from "./tail";
import { discard, git, releaseWorktree, saveLeftovers, trashDir } from "./workspace";

export const SWEEP_EVERY_MS = 6 * 3600_000;
const OLD_MS = 24 * 3600_000;
const ls = (dir: string) => (existsSync(dir) ? readdirSync(dir) : []);
const threadOf = (turnKey: string) => turnKey.replace(/-\d+-\d+$/, "");
const mtime = (p: string) => { try { return statSync(p).mtimeMs; } catch { return 0; } };
const old = (p: string) => { const m = mtime(p); return m > 0 && Date.now() - m > OLD_MS; };

// True when a turn of this thread is tailed, being prepared, or has a live process (an unreadable meta counts as live).
const claimed = (ctx: Ctx, thread: string) =>
  [...ctx.active.values()].some((a) => a.meta.s.thread === thread) || [...ctx.preparing.values()].some((p) => p.s.thread === thread);
async function busy(ctx: Ctx, thread: string): Promise<boolean> {
  if (claimed(ctx, thread)) return true;
  const turns = join(ctx.cfg.dataDir, "turns");
  for (const n of ls(turns)) {
    const dir = join(turns, n);
    if (threadOf(n) !== thread || !existsSync(join(dir, "meta.json")) || existsSync(join(dir, "ended"))) continue;
    try { const st = await status(readMeta(dir)); if (st.running || st.unknown) return true; } catch { return true; }
  }
  return false;
}

// True when a process works in dir. Without /proc (macOS, where ps shows no working directory) any running turn counts.
function inUse(ctx: Ctx, dir: string, proc = "/proc"): boolean {
  if (!existsSync(proc)) return ctx.active.size > 0 || ctx.preparing.size > 0;
  const dirs = [dir];
  try { const real = realpathSync(dir); if (real !== dir) dirs.push(real); } catch {}
  for (const d of readdirSync(proc)) {
    if (!/^\d+$/.test(d)) continue;
    try { const cwd = readlinkSync(`${proc}/${d}/cwd`); if (dirs.some((w) => cwd === w || cwd.startsWith(w + "/"))) return true; } catch {}
  }
  return false;
}

// Claude Code puts the worktrees of isolated agents and workflow steps in .claude/worktrees of the main checkout, which
// for a thread's worktree is the shared mirror, so a thread's release never sees them, and nothing records which thread
// made one (they held 20 GB of build output on one host). One untouched for a day with no process in it outlives the
// turn that made it: its leftovers are saved in the mirror, where its branch stays too, and it is removed. Anything
// else a session left there goes after a day too.
async function sweepAgentWorktrees(ctx: Ctx, mirror: string, did: (what: string) => void) {
  const dir = join(mirror, ".claude", "worktrees");
  for (const n of ls(dir)) {
    const p = join(dir, n);
    const link = existsSync(join(p, ".git")) ? readFileSync(join(p, ".git"), "utf8").match(/^gitdir: (.+)$/m)?.[1] : undefined;
    const admin = link ? resolve(p, link.trim()) : null;
    if (![p, ...(admin ? [join(admin, "index"), join(admin, "logs", "HEAD")] : [])].filter((f) => existsSync(f)).every(old)) continue;
    if (admin) {
      if (inUse(ctx, p)) continue;
      try { await saveLeftovers(ctx.cfg, p, n); } catch (e) { console.error(`wd agent: orphan sweep: ${(e as Error).message}`); continue; }
      if (!(await git(ctx.cfg, p, ["symbolic-ref", "-q", "HEAD"])).ok) await git(ctx.cfg, p, ["branch", "-f", `wd-swept/${n}`]);
      await git(ctx.cfg, mirror, ["worktree", "remove", "--force", p]);
    }
    rmSync(p, { recursive: true, force: true });
    did(`agent worktree ${p}`);
  }
}

// Returns what it removed, one line each (also logged).
export async function sweepOrphans(ctx: Ctx): Promise<string[]> {
  const { cfg } = ctx, removed: string[] = [];
  const r = await get(cfg, `/agent/threads?host=${encodeURIComponent(cfg.name)}`);
  const list = (r.body as AgentThreads | null)?.threads;
  if (r.status !== 200 || !Array.isArray(list)) return removed;
  const live = new Set(list);
  for (const n of ls(trashDir(cfg))) await discard(join(trashDir(cfg), n));
  const orphan = async (thread: string, path: string) => !live.has(thread) && old(path) && !(await busy(ctx, thread));
  const did = (what: string) => { removed.push(what); console.log(`wd agent: orphan sweep removed ${what}`); };

  const wt = join(cfg.dataDir, "wt");
  for (const n of ls(wt)) {
    const path = join(wt, n);
    if (n.endsWith(".base") && existsSync(path.slice(0, -5))) continue;   // goes with its worktree
    const thread = n.endsWith(".base") ? n.slice(0, -5) : n;
    if (!(await orphan(thread, path))) continue;
    try { await releaseWorktree(cfg, thread); } catch (e) { console.error(`wd agent: orphan sweep: ${(e as Error).message}`); continue; }   // also removes a lone .base file
    did(`worktree ${thread}`);
  }
  const turns = join(cfg.dataDir, "turns");
  for (const n of ls(turns)) {
    if (existsSync(join(wt, threadOf(n)))) continue;   // a worktree kept for its unsaved work needs it to name the branch
    if (!(await orphan(threadOf(n), join(turns, n)))) continue;   // busy() has ruled out a live process, ended marker or not
    rmSync(join(turns, n), { recursive: true, force: true });
    did(`turn dir ${n}`);
  }
  // A worktree being added would look half-made to prune, so it waits for the next sweep.
  const repos = join(cfg.dataDir, "repos");
  if (!ctx.preparing.size) for (const n of ls(repos).filter((n) => n.endsWith(".git"))) {
    await sweepAgentWorktrees(ctx, join(repos, n), did);
    await git(cfg, join(repos, n), ["worktree", "prune"]);
  }
  return removed;
}

// A start of a thread whose caches are being trimmed waits for the trim (server.ts), so no build runs in a target/ being removed.
export const trimming = new Map<string, Promise<unknown>>();
const TRIM_AT = 1.1, TRIM_TO = 1.5;   // trim near the coordinator's disk floor, until this far over it

// Under (or near) the disk floor, the build caches (untracked directories with a CACHEDIR.TAG, such as cargo's target/) and
// the $TMPDIR scratch (.wd-tmp) of worktrees with no turn go, least recently used first, until the disk is well over the
// floor. Sources, commits and the branch stay, so a follow-up still resumes there and only builds cold. Frozen (wd freeze):
// .wd-tmp stays, it may hold a turn's only logs. Returns what it removed, one line each (also logged).
export async function trimCaches(ctx: Ctx, floor: number, frozen = false): Promise<string[]> {
  const { cfg } = ctx, wt = join(cfg.dataDir, "wt"), removed: string[] = [];
  const free = () => { const f = statfsSync(cfg.dataDir); return f.bavail * f.bsize; };
  if (free() >= floor * TRIM_AT) return removed;
  const used = (thread: string) => Math.max(mtime(join(wt, thread)), ...ls(join(cfg.dataDir, "turns")).filter((n) => threadOf(n) === thread).map((n) => mtime(join(cfg.dataDir, "turns", n))));
  for (const thread of ls(wt).filter((n) => !n.endsWith(".base")).sort((a, b) => used(a) - used(b))) {
    if (free() >= floor * TRIM_TO) break;
    if ((await busy(ctx, thread)) || claimed(ctx, thread)) continue;   // claimed again: a start may have come in meanwhile
    const dir = join(wt, thread), work = (async () => {
      // shortcut: only wholly untracked directories that carry the tag themselves are found; walk them if a cache hides deeper.
      for (const p of (await git(cfg, dir, ["ls-files", "-o", "--directory", "-z"])).out.split("\0"))
        if (p.endsWith("/") && existsSync(join(dir, p, "CACHEDIR.TAG"))) { await rm(join(dir, p), { recursive: true, force: true }); removed.push(`${thread}/${p}`); }
      if (!frozen && ls(join(dir, ".wd-tmp")).length) { await rm(join(dir, ".wd-tmp"), { recursive: true, force: true }); mkdirSync(join(dir, ".wd-tmp")); removed.push(`${thread}/.wd-tmp/`); }
    })();
    trimming.set(thread, work);
    try { await work; } finally { trimming.delete(thread); }
  }
  if (removed.length) console.log(`wd agent: disk under the floor, removed build caches: ${removed.join(", ")}`);
  return removed;
}
