// Mirror, worktrees, pushing and build output. All git runs with a fixed env so a host's own git config
// or askpass prompts can never hang a turn.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { StartTurn } from "../shared/types";
import { type AgentConfig, run, type Ran } from "./config";

const flat = (repoId: string) => repoId.replaceAll("/", "__");
export const mirrorPath = (cfg: AgentConfig, repoId: string) => join(cfg.dataDir, "repos", flat(repoId) + ".git");
export const wtPath = (cfg: AgentConfig, thread: string) => join(cfg.dataDir, "wt", thread);

// The token is read by a one-shot helper on the command line, so it is never written to any git config (the worker, being
// the same user, could still read the token file itself). The empty
// first helper clears whatever the host configured (a keyring that is gone after a reboot).
export function authArgs(cfg: AgentConfig): string[] {
  if (!cfg.gitTokenFile) return [];
  const helper = `!f() { echo username=x-access-token; echo "password=$(cat '${cfg.gitTokenFile}')"; }; f`;
  return ["-c", "credential.helper=", "-c", `credential.helper=${helper}`];
}
const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes" };
// The worktree's own git identity (repo, global or system config) authors the end-of-turn commit, as it does the
// worker's commits; wd's is only a fallback for a host with none, where git would refuse to commit.
const ident = async (cfg: AgentConfig, wt: string) => {
  const has = async (k: string) => !!(await git(cfg, wt, ["config", "--get", k])).out.trim();
  return [...(await has("user.name")) ? [] : ["-c", "user.name=wd"], ...(await has("user.email")) ? [] : ["-c", "user.email=wd@localhost"]];
};
export const git = (cfg: AgentConfig, cwd: string, args: string[], auth = false, timeout = 300_000): Promise<Ran> =>
  run(["git", ...(auth ? authArgs(cfg) : []), ...args], { cwd, env: gitEnv, timeout });

// One git operation at a time per repo mirror: two threads starting together must not fetch or clone at once.
const chains = new Map<string, Promise<unknown>>();
function exclusive<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const next = (chains.get(key) ?? Promise.resolve()).then(fn, fn);
  chains.set(key, next.catch(() => {}));
  return next;
}

const NETWORK = /Could not resolve host|Failed to connect|timed out|Connection reset|Empty reply from server|recv error|SSL_read|unexpected eof|early EOF/i;
export function ensureMirror(cfg: AgentConfig, repoId: string, url: string): Promise<string> {
  const dir = mirrorPath(cfg, repoId);
  return exclusive(dir, async () => {
    if (!existsSync(dir)) {
      mkdirSync(join(cfg.dataDir, "repos"), { recursive: true });
      const c = await git(cfg, cfg.dataDir, ["clone", "--mirror", url, dir], true, 900_000);   // 277 MB took 5 min over wifi
      if (!c.ok) throw new Error(`clone ${url} failed: ${c.err}`);
      // A mirror config would make every push a mirror push and every fetch overwrite the work branches; keep the
      // origin branches under refs/remotes/origin so the push lease has something to compare with.
      await git(cfg, dir, ["config", "--unset", "remote.origin.mirror"]);
      await git(cfg, dir, ["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"]);
    }
    let f = await git(cfg, dir, ["fetch", "--prune", "origin"], true);
    // A dropped connection failed whole launches (7 in a week, all of them TLS cuts, DNS or timeouts) where the same
    // fetch a moment later works: it gets one more try. An auth or not-found error would only fail again.
    if (!f.ok && NETWORK.test(f.err)) { await Bun.sleep(5_000); f = await git(cfg, dir, ["fetch", "--prune", "origin"], true); }
    if (!f.ok) throw new Error(`fetch failed: ${f.err}`);
    return dir;
  });
}

async function resolveRef(cfg: AgentConfig, dir: string, ref: string): Promise<string> {
  for (const name of [`refs/remotes/origin/${ref}`, ref]) {
    const r = await git(cfg, dir, ["rev-parse", "--verify", "-q", `${name}^{commit}`]);
    if (r.ok) return r.out;
  }
  throw new Error(`ref ${ref} not found`);
}

// A fresh turn gets a new worktree on the work branch; a resume reuses the existing one.
export async function prepareWorktree(cfg: AgentConfig, s: StartTurn): Promise<string> {
  const wt = wtPath(cfg, s.thread);
  if (existsSync(wt)) return wt;
  if (s.resume) throw new Error(`worktree for ${s.thread} is gone, cannot resume`);
  const mirror = await ensureMirror(cfg, s.repoId, s.repoUrl);
  const base = await resolveRef(cfg, mirror, s.ref);
  mkdirSync(join(cfg.dataDir, "wt"), { recursive: true });
  const w = await git(cfg, mirror, ["worktree", "add", "-q", "-B", s.branch, wt, base]);
  if (!w.ok) throw new Error(`worktree add failed: ${w.err}`);
  writeFileSync(wt + ".base", base);
  mkdirSync(join(wt, ".wd-tmp"), { recursive: true });
  const ex = resolve(wt, (await git(cfg, wt, ["rev-parse", "--git-path", "info/exclude"])).out);
  mkdirSync(dirname(ex), { recursive: true });
  const cur = existsSync(ex) ? readFileSync(ex, "utf8") : "";   // shared by every worktree of the mirror: add the line once
  if (!cur.split("\n").includes(".wd-tmp")) writeFileSync(ex, cur + (cur && !cur.endsWith("\n") ? "\n" : "") + ".wd-tmp\n");
  await initSubmodules(cfg, wt);
  return wt;
}

// Each submodule is cloned with the host's mirror of its repo (named and fetched as a thread's repo is) as reference, so
// a thread downloads only what the mirror lacks, and the agent, which has the credentials, does the download. A failure
// is only logged: the worker can still init the submodule itself.
async function initSubmodules(cfg: AgentConfig, wt: string) {
  if (!existsSync(join(wt, ".gitmodules"))) return;
  const urls = (await git(cfg, wt, ["config", "-f", ".gitmodules", "--get-regexp", "^submodule\\..*\\.url$"])).out;
  for (const [, name, url] of urls.matchAll(/^submodule\.(.+)\.url (.+)$/gm)) {
    // shortcut: a relative url (../x.git) is left to the worker; resolve it against the repo's url once a repo uses one.
    if (url!.startsWith(".")) continue;
    try {
      const mirror = await ensureMirror(cfg, url!.replace(/\.git\/?$/, "").split(/[/:]/).slice(-2).join("/"), url!);
      const path = (await git(cfg, wt, ["config", "-f", ".gitmodules", `submodule.${name}.path`])).out;
      const u = await git(cfg, wt, ["submodule", "update", "--init", "--reference", mirror, "--", path], true, 900_000);
      if (!u.ok) throw new Error(u.err);
    } catch (e) {
      console.error(`submodule ${name} of ${wt} left to the worker: ${(e as Error).message}`);
    }
  }
}

export interface Pushed { head: string | null; pushed: boolean; pushError: string | null; skipped?: string }
// GitHub refuses files over 100 MB and warns at 50 MB.
export const BIG_FILE = 50 * 1024 * 1024;
// Stages every leftover except untracked cache directories (one holding a CACHEDIR.TAG, such as cargo's target/) and
// untracked files over BIG_FILE: a repo that does not ignore its build output would otherwise commit it and the push
// would be refused. Returns the paths left out. Tagged directories are not walked (they hold tens of thousands of files).
async function stageLeftovers(cfg: AgentConfig, wt: string): Promise<string[]> {
  await git(cfg, wt, ["add", "-u"]);
  const skipped: string[] = [];
  const walk = (rel: string) => {
    if (existsSync(join(wt, rel, "CACHEDIR.TAG"))) return void skipped.push(rel);
    let ents;
    try { ents = readdirSync(join(wt, rel), { withFileTypes: true }); } catch { return; }
    if (ents.some((e) => e.name === ".git")) return;   // a nested repository is added whole, as a gitlink
    for (const e of ents) {
      if (e.isDirectory()) walk(`${rel}${e.name}/`);
      else if (e.isFile() && statSync(join(wt, rel, e.name)).size > BIG_FILE) skipped.push(rel + e.name);
    }
  };
  // --directory lists a wholly untracked directory as one entry, so a cache directory costs one existsSync, not a listing.
  for (const p of (await git(cfg, wt, ["ls-files", "-o", "--exclude-standard", "--directory", "-z"])).out.split("\0").filter(Boolean)) {
    if (p.endsWith("/")) walk(p);
    else if ((statSync(join(wt, p), { throwIfNoEntry: false })?.size ?? 0) > BIG_FILE) skipped.push(p);
  }
  await git(cfg, wt, ["add", "-A", "--", ".", ...skipped.map((x) => `:(exclude,literal)${x}`)]);
  return skipped;
}
// Commits what the worker left uncommitted, as stageLeftovers picks it. Returns the paths left out.
export async function commitLeftovers(cfg: AgentConfig, wt: string, message: string): Promise<string[]> {
  if (!(await git(cfg, wt, ["status", "--porcelain"])).out) return [];
  const skipped = await stageLeftovers(cfg, wt);
  await git(cfg, wt, [...(await ident(cfg, wt)), "commit", "-q", "--no-verify", "-m", message]);
  return skipped;
}
// Pushes only when the branch is ahead of where it started. At the end of a turn leftovers are committed first; during
// a turn nothing is committed, because the worker is using git at that moment.
export async function pushWork(cfg: AgentConfig, thread: string, branch: string, commit: boolean): Promise<Pushed> {
  const wt = wtPath(cfg, thread);
  if (!existsSync(wt)) return { head: null, pushed: false, pushError: "worktree missing" };
  const skipped = commit ? await commitLeftovers(cfg, wt, "wd: uncommitted work at end of turn") : [];
  const head = (await git(cfg, wt, ["rev-parse", "HEAD"])).out || null;
  const base = existsSync(wt + ".base") ? readFileSync(wt + ".base", "utf8").trim() : "";
  const ahead = Number((await git(cfg, wt, ["rev-list", "--count", `${base}..HEAD`])).out || 0);
  const note = skipped.length ? `${skipped.slice(0, 10).join(", ")}${skipped.length > 10 ? ` and ${skipped.length - 10} more` : ""}` : undefined;
  if (!head || ahead === 0) return { head, pushed: false, pushError: null, skipped: note };
  // Pushes only fast-forward: with a lease alone, a periodic push rewound the branch to an old HEAD once a commit made
  // outside this worktree had reached origin and the tracking ref. A worker may commit on a branch of its own. HEAD goes
  // to the thread's branch unless that would drop commits the branch has (locally or on origin) and HEAD lacks: then
  // HEAD goes beside it as <branch>-head, or nowhere when origin already has it, and the report says so.
  const ref = async (r: string) => (await git(cfg, wt, ["rev-parse", "-q", "--verify", r])).out;
  const within = async (r: string, of: string) => !r || r === of || (await git(cfg, wt, ["merge-base", "--is-ancestor", r, of])).ok;
  const onBranch = (await git(cfg, wt, ["symbolic-ref", "-q", "HEAD"])).out === `refs/heads/${branch}`;
  const local = await ref(`refs/heads/${branch}`), last = await ref(`refs/remotes/origin/${branch}`);
  if ((await within(last, head)) && (onBranch || (await within(local, head)))) {
    // A push can land and still fail on the way back (a TLS error as the connection closes), or fail on a blip; two
    // more tries cover both, and one that already landed comes back up to date.
    let p = await git(cfg, wt, ["push", "origin", `HEAD:refs/heads/${branch}`], true);
    for (let i = 0; i < 2 && !p.ok; i++) { await Bun.sleep(5000); p = await git(cfg, wt, ["push", "origin", `HEAD:refs/heads/${branch}`], true); }
    return { head, pushed: p.ok, pushError: p.ok ? null : p.err.slice(-1000), skipped: note };
  }
  if (last && (await within(head, last))) return { head, pushed: false, pushError: `origin's ${branch} is ahead of HEAD; nothing pushed`, skipped: note };
  if (!onBranch && local && (await within(last, local))) await git(cfg, wt, ["push", "origin", branch], true);
  const q = await git(cfg, wt, ["push", "--force", "origin", `HEAD:refs/heads/${branch}-head`], true);
  const why = onBranch ? `has diverged from origin's ${branch}` : `is not on ${branch} and lacks some of its commits`;
  return { head, pushed: false, pushError: `HEAD ${why}; HEAD ${q.ok ? `was pushed to ${branch}-head` : `failed to push: ${q.err.slice(-800)}`}`, skipped: note };
}

// Unique work goes to the thread's branch before a worktree is removed, as at the end of a turn: leftovers outside cache
// directories are committed, and commits no origin branch has are pushed (a stalled turn left 4 edited files behind).
// Work that cannot be saved keeps the worktree: this throws, and the release fails visibly and is retried.
async function saveWork(cfg: AgentConfig, thread: string, wt: string) {
  await commitLeftovers(cfg, wt, "wd: uncommitted work at release");
  if ((await git(cfg, wt, ["status", "--porcelain", "--untracked-files=no"])).out) throw new Error(`kept ${wt}: uncommitted changes could not be committed`);
  // Commits since the worktree's base: one rewritten out of origin's history is not the thread's work.
  const base = existsSync(wt + ".base") ? [readFileSync(wt + ".base", "utf8").trim()] : [];
  const unpushed = async () => Number((await git(cfg, wt, ["rev-list", "--count", "HEAD", "--not", "--remotes=origin", ...base])).out || 0);
  if (!(await unpushed())) return;
  // A detached HEAD goes to the default branch name; pushWork never rewinds a branch.
  const p = await pushWork(cfg, thread, (await git(cfg, wt, ["symbolic-ref", "-q", "--short", "HEAD"])).out || `wd/${thread}`, false);
  const n = await unpushed();
  if (n) throw new Error(`kept ${wt}: ${n} commit(s) not on origin: ${p.pushError ?? "not pushed"}`);
}

export async function releaseWorktree(cfg: AgentConfig, thread: string): Promise<void> {
  const wt = wtPath(cfg, thread);
  // The worktree knows its mirror, so a release needs no repo id.
  const common = existsSync(wt) ? (await git(cfg, wt, ["rev-parse", "--git-common-dir"])).out : "";
  const mirror = common ? resolve(wt, common) : null;
  if (mirror) await saveWork(cfg, thread, wt);
  if (mirror) await git(cfg, mirror, ["worktree", "remove", "--force", wt]);
  rmSync(wt, { recursive: true, force: true });
  rmSync(wt + ".base", { force: true });
  if (mirror) await git(cfg, mirror, ["worktree", "prune"]);
}
