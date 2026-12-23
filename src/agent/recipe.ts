// What a repo's .wd/recipe.json on its default branch says about pushes. A repo without that file has no rules.
import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type AgentConfig, run } from "./config";
import { git } from "./workspace";

export interface Recipe {
  files?: {
    add?: string[];       // folders new files may be added in; absent: anywhere
    guarded?: string[];   // globs, in any case, of files no commit may add (images, part files) ...
    allowed?: string[];   // ... except these
    private?: string[];   // folders on a host, "~/" allowed, no file of which may reach a commit under any name
  };
}
const RECIPE = ".wd/recipe.json";

// Read from origin's branch, not from the worktree, where a job could change it. A recipe that cannot be read or has a rule
// this version does not know throws: nothing is pushed on a guess.
export async function readRecipe(cfg: AgentConfig, dir: string, branch: string): Promise<Recipe | null> {
  const ref = `refs/remotes/origin/${branch}`;
  const has = await git(cfg, dir, ["ls-tree", "--full-tree", "--name-only", ref, "--", RECIPE]);
  if (has.ok && !has.out) return null;
  const f = await git(cfg, dir, ["cat-file", "blob", `${ref}:${RECIPE}`]);
  if (!f.ok) throw new Error(`${RECIPE} could not be read: ${(has.err || f.err).slice(-300)}`);
  let r: Recipe;
  try { r = JSON.parse(f.out); } catch (e) { throw new Error(`${RECIPE} on ${branch} is no JSON: ${(e as Error).message}`); }
  for (const [k, v] of Object.entries(r?.files ?? {}))
    if (!["add", "guarded", "allowed", "private"].includes(k) || !Array.isArray(v) || v.some((x) => typeof x !== "string" || !x)) throw new Error(`${RECIPE} on ${branch}: files.${k} is not a list wd knows`);
  return r;
}

interface Change { path: string; blob: string; link: boolean; added: boolean }   // link: a submodule's commit, not a file
// What one commit puts in the tree. Of a merge, only what no parent has: the rest came with the parents.
async function changes(cfg: AgentConfig, wt: string, commit: string): Promise<Change[]> {
  const must = async (args: string[]) => { const r = await git(cfg, wt, args); if (!r.ok) throw new Error(`commit ${commit.slice(0, 12)} could not be read: ${r.err.slice(-300)}`); return r.out; };
  const parents = Math.max(1, (await must(["rev-list", "--parents", "-n1", commit])).split(" ").length - 1);
  // Each entry: ":<mode> <mode> <blob> <blob> <status>", then the path; a merge lists them once per parent.
  const raw = (await must(["diff-tree", "-r", "-m", "--root", "--no-commit-id", "--no-renames", "--no-abbrev", "-z", commit])).split("\0");
  const seen = new Map<string, Change & { n: number }>();
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const [, mode, , blob, status] = raw[i].split(" "), path = raw[i + 1];
    if (status === "D") continue;
    const c = seen.get(path) ?? { path, blob, link: mode === "160000", added: true, n: 0 };
    seen.set(path, { ...c, added: c.added && status === "A", n: c.n + 1 });
  }
  return [...seen.values()].filter((c) => c.n === parents);
}

// Why these commits may not be pushed, or null. Every commit counts, not only the last: a file added and deleted again is
// still in the history.
export async function forbidden(cfg: AgentConfig, wt: string, recipe: Recipe, commits: string[]): Promise<string | null> {
  const f = recipe.files;
  if (!f || !commits.length) return null;
  const globs = (l?: string[]) => (l ?? []).map((g) => new Bun.Glob(g.toLowerCase()));
  const guarded = globs(f.guarded), allowed = globs(f.allowed), add = f.add?.map((d) => d.replace(/\/*$/, "/"));
  const blobs = new Map<string, string>();   // blob -> where it was first put
  for (const c of commits)
    for (const x of await changes(cfg, wt, c)) {
      const at = `commit ${c.slice(0, 12)} adds ${x.path}`, p = x.path.toLowerCase();
      if (!x.link) blobs.set(x.blob, blobs.get(x.blob) ?? at);
      if (!x.added) continue;
      if (guarded.some((g) => g.match(p)) && !allowed.some((g) => g.match(p))) return `${at}, which the recipe's guarded files do not allow`;
      if (add && !add.some((d) => x.path.startsWith(d))) return `${at}, outside the folders the recipe allows new files in`;
    }
  if (!f.private?.length || !blobs.size) return null;
  const sizes = new Set<number>();
  for (const b of blobs.keys()) {
    const r = await git(cfg, wt, ["cat-file", "-s", b]);
    if (!r.ok) throw new Error(`${blobs.get(b)}, which could not be read: ${r.err.slice(-300)}`);
    sizes.add(Number(r.out));
  }
  sizes.delete(0);   // every empty file is the same file
  try {
    for (const d of f.private) {
      const dir = d.replace(/^~(?=\/|$)/, process.env.HOME ?? homedir());
      if (!existsSync(dir)) continue;   // this host has no such folder
      for (const e of readdirSync(dir, { recursive: true, withFileTypes: true })) {
        const path = join(e.parentPath, e.name);
        if (!e.isFile() || !sizes.has(statSync(path).size)) continue;
        const h = await run(["git", "hash-object", "--no-filters", path], { timeout: 300_000 });
        if (!h.ok) throw new Error(h.err);
        const at = blobs.get(h.out);
        if (at) return `${at}, an exact copy of a private file`;   // not which: this text leaves the host
      }
    }
  } catch (e) {
    console.error("wd agent: private files not compared:", (e as Error).message);   // names the file, so it stays here
    throw new Error("the private files on this host could not all be compared: its agent's log says why");
  }
  return null;
}
