// Mirror, worktrees, pushing and build output. All git runs with a fixed env so a host's own git config
// or askpass prompts can never hang a turn.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { StartTurn } from "../shared/types";
import { type AgentConfig, run, type Ran } from "./config";
import { readMeta } from "./launch";
import { forbidden, readRecipe } from "./recipe";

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
// LANGUAGE: git's messages are matched below, and a host may have it translated.
const gitEnv = { ...process.env, LANGUAGE: "en", GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes" };
// The worktree's own git identity (repo, global or system config) authors the commit saveLeftovers makes, as it does the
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

export async function resolveRef(cfg: AgentConfig, dir: string, ref: string): Promise<string> {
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

// kept: a rule, not a failure, stopped the push, so a later try would not go better.
export interface Pushed { head: string | null; pushed: boolean; pushError: string | null; kept?: boolean }
// Bigger files are build output or data more often than work, and every saved one stays in the mirror.
export const BIG_FILE = 50 * 1024 * 1024;
// Stages every leftover except untracked cache directories (one holding a CACHEDIR.TAG, such as cargo's target/) and
// untracked files over BIG_FILE: a repo that does not ignore its build output would otherwise fill the mirror with it.
// Tagged directories are not walked (they hold tens of thousands of files).
async function stageLeftovers(cfg: AgentConfig, wt: string, must: (args: string[]) => Promise<string>): Promise<void> {
  await must(["add", "-u"]);
  const skipped: string[] = [];
  const walk = (rel: string) => {
    if (existsSync(join(wt, rel, "CACHEDIR.TAG"))) return void skipped.push(rel);
    let ents;
    try { ents = readdirSync(join(wt, rel), { withFileTypes: true }); } catch { return; }   // a name that is not UTF-8: git adds it whole, or fails
    if (ents.some((e) => e.name === ".git")) return;   // a nested repository is added whole, as a gitlink
    for (const e of ents) {
      if (e.isDirectory()) walk(`${rel}${e.name}/`);
      else if (e.isFile() && (statSync(join(wt, rel, e.name), { throwIfNoEntry: false })?.size ?? 0) > BIG_FILE) skipped.push(rel + e.name);
    }
  };
  // --directory lists a wholly untracked directory as one entry, so a cache directory costs one existsSync, not a listing.
  for (const p of (await git(cfg, wt, ["ls-files", "-o", "--exclude-standard", "--directory", "-z"])).out.split("\0").filter(Boolean)) {
    if (p.endsWith("/")) walk(p);
    else if ((statSync(join(wt, p), { throwIfNoEntry: false })?.size ?? 0) > BIG_FILE) skipped.push(p);
  }
  await must(["add", "-A", "--", ".", ...skipped.map((x) => `:(exclude,literal)${x}`)]);
}
// Whatever status.showUntrackedFiles a host sets.
const STATUS = ["status", "--porcelain", "--untracked-files=normal"];
// What git status warns it could not read: a directory, or a file in one it may list but not enter.
const UNREADABLE = /^(?:warning: could not open directory '(.*?)\/?': .*?|(?!warning: )(.*?): Permission denied)$/gms;
// Keeps what the worker left uncommitted, as stageLeftovers picks it, as a commit on top of HEAD under
// refs/wd/left/<name>/<tree> in this host's mirror: named by content, so a later save never replaces an earlier one. Never pushed and on no branch: what a worker did not commit may be there on purpose (a private
// input, a secret), and only the worker can tell. Throws when it cannot, so the caller keeps the worktree.
// shortcut: these refs are never pruned; drop old ones here once they take up real space in a mirror.
// shortcut: a submodule or a repository nested in the worktree is saved only as the commit it is on, so its own unpushed
// commits and new files go with the worktree (edits to files it tracks keep the worktree); save inside each one here once
// a repo that threads work on uses submodules.
export async function saveLeftovers(cfg: AgentConfig, wt: string, name: string): Promise<void> {
  // git exits 0 and only warns about what it may not read (a permissions test's directory, a chmod -R 644), so that is
  // opened up first; what still cannot be read keeps the worktree.
  await run(["find", wt, "(", "-type", "d", "!", "-perm", "-700", "-o", "-type", "f", "!", "-perm", "-400", ")", "-exec", "chmod", "u+rwX", "{}", ";"], { timeout: 300_000 });
  const must = async (args: string[]) => {
    const r = await git(cfg, wt, args);
    if (!r.ok || /could not open directory|permission denied/i.test(r.err)) throw new Error(`kept ${wt}: uncommitted changes could not be saved: git ${args[0]} failed${r.err ? `: ${r.err.slice(-800)}` : ""}`);
    return r.out;
  };
  if (!(await must(STATUS))) return;
  await stageLeftovers(cfg, wt, must);
  await must(["diff", "--quiet", "--ignore-submodules=untracked"]);   // fails on what add cannot stage: changes inside a submodule
  const tree = await must(["write-tree"]);
  if (tree === (await must(["rev-parse", "HEAD^{tree}"]))) return;   // only paths stageLeftovers leaves out
  const commit = await must([...(await ident(cfg, wt)), "commit-tree", tree, "-p", "HEAD", "-m", "wd: uncommitted work, kept on this host"]);
  await must(["update-ref", `refs/wd/left/${name}/${tree.slice(0, 12)}`, commit]);
}
// The paths the worker did not commit, for the turn's report: the first ten and how many more.
export async function uncommitted(cfg: AgentConfig, wt: string): Promise<string | undefined> {
  if (!existsSync(wt)) return undefined;
  const r = await git(cfg, wt, [...STATUS, "--no-renames", "-z"]);
  if (!r.ok) return `unknown, git status failed: ${r.err.slice(-300)}`;
  const p = [...r.out.split("\0").filter(Boolean).map((l) => l.replace(/^.?. /, "")), ...[...r.err.matchAll(UNREADABLE)].map((m) => `${m[2] ?? `${m[1]}/`} (unreadable)`)];
  return p.length ? `${p.slice(0, 10).join(", ")}${p.length > 10 ? ` and ${p.length - 10} more` : ""}` : undefined;
}
// The commit the worktree started from, noted beside it when it is made.
export const baseOf = (wt: string) => (existsSync(wt + ".base") ? readFileSync(wt + ".base", "utf8").trim() : "");
// A thread keeps one branch and one noPush, so any of its turns has them.
function turnOf(cfg: AgentConfig, thread: string): StartTurn | null {
  const turns = join(cfg.dataDir, "turns");
  for (const n of existsSync(turns) ? readdirSync(turns) : [])
    if (n.replace(/-\d+-\d+$/, "") === thread) try { return readMeta(join(turns, n)).s; } catch { /* no meta.json: another turn may have one */ }
  return null;
}
// The branches a job's work is never pushed to: the default branch as the coordinator has it, and as origin had it when the
// mirror was made.
async function defaults(cfg: AgentConfig, s: Pick<StartTurn, "defaultRef">, wt: string): Promise<string[]> {
  const c = await git(cfg, wt, ["rev-parse", "--git-common-dir"]);
  const head = c.ok ? readFileSync(join(resolve(wt, c.out), "HEAD"), "utf8").match(/^ref: refs\/heads\/(.+)/)?.[1] : undefined;
  return [s.defaultRef, head].filter((x): x is string => !!x);
}
export const recipeOf = async (cfg: AgentConfig, s: Pick<StartTurn, "defaultRef">, wt: string) => {
  for (const main of await defaults(cfg, s, wt))   // the first that origin has
    if ((await git(cfg, wt, ["rev-parse", "-q", "--verify", `refs/remotes/origin/${main}`])).ok) return readRecipe(cfg, wt, main);
  return null;
};
// Why wd's own rules keep these commits and what they build on off origin, or null.
async function refusal(cfg: AgentConfig, s: StartTurn, wt: string, tips: string[]): Promise<string | null> {
  const { branch } = s, main = (await defaults(cfg, s, wt)).find((m) => m === branch || m === `${branch}-head`);
  if (main) return `${main} is the repo's default branch, which wd pushes no job to`;
  const recipe = await recipeOf(cfg, s, wt);
  if (!recipe) return null;
  // Not less the base: a thread can start from a commit kept on this host (refs/wd/left), which no push has checked.
  const c = await git(cfg, wt, ["rev-list", ...tips, "--not", "--remotes=origin"]);
  if (!c.ok) throw new Error(`the commits could not be listed: ${c.err.slice(-300)}`);
  const why = await forbidden(cfg, wt, recipe, c.out.split("\n").filter(Boolean));
  return why && `${why}. Take it out of that commit: deleting it in a later one leaves it in the history`;
}
// Pushes only commits, and only when the branch is ahead of where it started.
export async function pushWork(cfg: AgentConfig, s: StartTurn): Promise<Pushed> {
  const { thread, branch } = s, wt = wtPath(cfg, thread);
  if (!existsSync(wt)) return { head: null, pushed: false, pushError: "worktree missing" };
  const head = (await git(cfg, wt, ["rev-parse", "HEAD"])).out || null;
  const ahead = await git(cfg, wt, ["rev-list", "--count", `${baseOf(wt)}..${head}`]);
  if (!head || !ahead.ok) return { head, pushed: false, pushError: `the worktree's commits could not be read: ${ahead.err.slice(-800)}` };
  if (!Number(ahead.out)) return { head, pushed: false, pushError: null };
  if (s.noPush) return { head, pushed: false, pushError: null, kept: true };
  // Checked and pushed by their hashes: the worker may commit meanwhile, and what it adds waits for the next push.
  const ref = async (r: string) => (await git(cfg, wt, ["rev-parse", "-q", "--verify", r])).out;
  const local = await ref(`refs/heads/${branch}`);
  let no: string | null;
  try { no = await refusal(cfg, s, wt, [head, ...(local ? [local] : [])]); } catch (e) { return { head, pushed: false, pushError: `not pushed, the commits could not be checked: ${(e as Error).message}` }; }
  if (no) return { head, pushed: false, pushError: `not pushed: ${no}`, kept: true };
  // Pushes only fast-forward: with a lease alone, a periodic push rewound the branch to an old HEAD once a commit made
  // outside this worktree had reached origin and the tracking ref. A worker may commit on a branch of its own. HEAD goes
  // to the thread's branch unless that would drop commits the branch has (locally or on origin) and HEAD lacks: then
  // HEAD goes beside it as <branch>-head, or nowhere when origin already has it, and the report says so.
  const within = async (r: string, of: string) => !r || r === of || (await git(cfg, wt, ["merge-base", "--is-ancestor", r, of])).ok;
  const onBranch = (await git(cfg, wt, ["symbolic-ref", "-q", "HEAD"])).out === `refs/heads/${branch}`;
  const last = await ref(`refs/remotes/origin/${branch}`);
  if ((await within(last, head)) && (onBranch || (await within(local, head)))) {
    // A push can land and still fail on the way back (a TLS error as the connection closes), or fail on a blip; two
    // more tries cover both, and one that already landed comes back up to date.
    const push = () => git(cfg, wt, ["push", "origin", `${head}:refs/heads/${branch}`], true);
    let p = await push();
    for (let i = 0; i < 2 && !p.ok; i++) { await Bun.sleep(5000); p = await push(); }
    return { head, pushed: p.ok, pushError: p.ok ? null : p.err.slice(-1000) };
  }
  if (last && (await within(head, last))) return { head, pushed: false, pushError: `origin's ${branch} is ahead of HEAD; nothing pushed` };
  if (!onBranch && local && (await within(last, local))) await git(cfg, wt, ["push", "origin", `${local}:refs/heads/${branch}`], true);
  const q = await git(cfg, wt, ["push", "--force", "origin", `${head}:refs/heads/${branch}-head`], true);
  const why = onBranch ? `has diverged from origin's ${branch}` : `is not on ${branch} and lacks some of its commits`;
  return { head, pushed: false, pushError: `HEAD ${why}; HEAD ${q.ok ? `was pushed to ${branch}-head` : `failed to push: ${q.err.slice(-800)}`}` };
}

// Unique work is saved before a worktree is removed: leftovers outside cache directories on this host (a stalled turn left 4
// edited files behind), and commits no origin branch has on the thread's branch, whatever branch the worker left checked out
// (its HEAD on main must not push main). Work that cannot be saved keeps the worktree: this throws, and the release fails
// visibly and is retried.
async function saveWork(cfg: AgentConfig, thread: string, wt: string) {
  await saveLeftovers(cfg, wt, thread);
  // Commits since the worktree's base: one rewritten out of origin's history is not the thread's work.
  const base = baseOf(wt), s = turnOf(cfg, thread);
  const unpushed = async () => {
    const r = await git(cfg, wt, ["rev-list", "--count", "HEAD", "--not", "--remotes=origin", ...(base ? [base] : [])]);
    if (!r.ok) throw new Error(`kept ${wt}: its commits could not be read: ${r.err.slice(-800)}`);
    return Number(r.out);
  };
  if (!(await unpushed())) return;
  const p: Partial<Pushed> = s ? await pushWork(cfg, s) : { pushError: "no turn on this host names the thread's branch" };
  const n = await unpushed();
  // Commits wd's rules keep off origin stay on this host, like leftovers; no later try would push them.
  if (n && p.kept && p.head) {
    const r = await git(cfg, wt, ["update-ref", `refs/wd/left/${thread}/${p.head.slice(0, 12)}`, p.head]);
    if (r.ok) return;
    p.pushError = `could not be kept on a ref: ${r.err.slice(-300)}`;
  }
  if (n) throw new Error(`kept ${wt}: ${n} commit(s) not on origin: ${p.pushError ?? "not pushed"}`);
}

export async function releaseWorktree(cfg: AgentConfig, thread: string): Promise<void> {
  const wt = wtPath(cfg, thread);
  if (existsSync(wt) && readdirSync(wt).length) {
    // The worktree knows its mirror, so a release needs no repo id. Without a .git, git would answer for a repository further up.
    const c = existsSync(join(wt, ".git")) ? await git(cfg, wt, ["rev-parse", "--git-common-dir"]) : null;
    if (!c?.ok) throw new Error(`kept ${wt}: it is no git worktree any more, so its work cannot be saved${c ? `: ${c.err.slice(-800)}` : ""}`);
    await saveWork(cfg, thread, wt);
    // Moved out of wt/ in one step: a removal cut short half way would leave a worktree whose missing files look like the
    // worker's deletions to the next try.
    const gone = join(trashDir(cfg), `${thread}-${Date.now()}`);
    mkdirSync(trashDir(cfg), { recursive: true });
    renameSync(wt, gone);
    await git(cfg, resolve(wt, c.out), ["worktree", "prune"]);
    await discard(gone);
  }
  rmSync(wt, { recursive: true, force: true });
  rmSync(wt + ".base", { force: true });
}

// Worktrees being removed, their work saved. What a stopped agent left here, the sweep removes.
export const trashDir = (cfg: AgentConfig) => join(cfg.dataDir, "trash");
export async function discard(path: string): Promise<void> {
  const del = () => rm(path, { recursive: true, force: true });
  // Go's module cache, for one, is read-only directories, which cannot be emptied as they are.
  await del().catch(async () => { await run(["chmod", "-R", "u+rwX", path]); await del(); }).catch((e) => console.error(`wd agent: ${path} not removed:`, (e as Error).message));
}
