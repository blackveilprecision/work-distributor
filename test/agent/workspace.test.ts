import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentConfig } from "../../src/agent/config";
import { ensureMirror, mirrorPath, prepareWorktree, releaseWorktree, wtPath } from "../../src/agent/workspace";
import type { StartTurn } from "../../src/shared/types";
import { sh } from "./harness";

let root = "", server: ReturnType<typeof Bun.serve> | null = null;
afterEach(() => { server?.stop(true); server = null; rmSync(root, { recursive: true, force: true }); });

// origin served over dumb HTTP from a local bare repo, so a fetch can meet a connection that is not there yet
function setup() {
  root = mkdtempSync(join(tmpdir(), "wd-ws-"));
  const origin = join(root, "origin.git"), seed = join(root, "seed");
  sh(root, "git", "init", "-q", "--bare", "-b", "main", origin);
  sh(root, "git", "clone", "-q", origin, seed);
  sh(seed, "git", "commit", "-q", "--allow-empty", "-m", "one");
  sh(seed, "git", "push", "-q", "origin", "HEAD:main");
  const cfg = { dataDir: join(root, "data") } as AgentConfig;
  const port = (() => { const s = Bun.serve({ port: 0, fetch: () => new Response("") }); const p = s.port!; s.stop(true); return p; })();
  const serve = (found: boolean) => (server = Bun.serve({ port, fetch: (req) => {
    const f = join(origin, new URL(req.url).pathname.replace(/^\/r\.git/, ""));
    return found && existsSync(f) ? new Response(Bun.file(f)) : new Response("not found", { status: 404 });
  } }));
  return { origin, seed, cfg, url: `http://127.0.0.1:${port}/r.git`, serve };
}

test("a fetch that meets a dropped connection is tried once more and gets the new commit", async () => {
  const { origin, seed, cfg, url, serve } = setup();
  const mirror = await ensureMirror(cfg, "o/r", origin);
  sh(mirror, "git", "remote", "set-url", "origin", url);
  sh(seed, "git", "commit", "-q", "--allow-empty", "-m", "two");
  sh(seed, "git", "push", "-q", "origin", "HEAD:main");
  sh(origin, "git", "update-server-info");
  setTimeout(() => serve(true), 1000);   // the first try finds nothing listening ("Failed to connect")
  expect(await ensureMirror(cfg, "o/r", origin)).toBe(mirrorPath(cfg, "o/r"));
  expect(sh(mirror, "git", "rev-parse", "refs/remotes/origin/main")).toBe(sh(seed, "git", "rev-parse", "HEAD"));
}, 30_000);

test("a fetch that fails for another reason (repository not found) is not tried again", async () => {
  const { origin, cfg, url, serve } = setup();
  const mirror = await ensureMirror(cfg, "o/r", origin);
  sh(mirror, "git", "remote", "set-url", "origin", url);
  serve(false);
  const t = Date.now();
  await expect(ensureMirror(cfg, "o/r", origin)).rejects.toThrow(/fetch failed: .*not found/);
  expect(Date.now() - t).toBeLessThan(4000);   // under the 5 s pause before a second try
}, 30_000);

test("a thread's submodules are cloned with the host's mirror of their repo as reference; one that fails is left to the worker", async () => {
  const { origin, seed, cfg } = setup();
  const sub = join(root, "o", "sub.git"), subSeed = join(root, "sub-seed");
  mkdirSync(join(root, "o"));
  sh(root, "git", "init", "-q", "--bare", "-b", "main", sub);
  sh(root, "git", "clone", "-q", sub, subSeed);
  writeFileSync(join(subSeed, "a.txt"), "sub\n");
  sh(subSeed, "git", "add", "a.txt");
  sh(subSeed, "git", "commit", "-q", "-m", "sub one");
  sh(subSeed, "git", "push", "-q", "origin", "HEAD:main");
  sh(sub, "git", "update-server-info");
  // served over dumb HTTP, as a remote submodule is: git refuses file:// submodules by default
  server = Bun.serve({ port: 0, fetch: (req) => { const f = join(root, new URL(req.url).pathname); return existsSync(f) ? new Response(Bun.file(f)) : new Response("not found", { status: 404 }); } });
  const base = `http://127.0.0.1:${server.port}`, head = sh(subSeed, "git", "rev-parse", "HEAD");
  writeFileSync(join(seed, ".gitmodules"), `[submodule "vendor/sub"]\n\tpath = vendor/sub\n\turl = ${base}/o/sub.git\n[submodule "gone"]\n\tpath = vendor/gone\n\turl = ${base}/o/gone.git\n`);
  sh(seed, "git", "update-index", "--add", "--cacheinfo", `160000,${head},vendor/sub`);
  sh(seed, "git", "update-index", "--add", "--cacheinfo", `160000,${head},vendor/gone`);
  sh(seed, "git", "add", ".gitmodules");
  sh(seed, "git", "commit", "-q", "-m", "submodules");
  sh(seed, "git", "push", "-q", "origin", "HEAD:main");
  const s = (thread: string) => ({ thread, repoId: "o/r", repoUrl: origin, ref: "main", branch: `wd/${thread}`, resume: false }) as StartTurn;
  for (const t of ["t1", "t2"]) {
    const wt = await prepareWorktree(cfg, s(t));
    expect(readFileSync(join(wt, "vendor", "sub", "a.txt"), "utf8")).toBe("sub\n");
    const gitDir = sh(join(wt, "vendor", "sub"), "git", "rev-parse", "--absolute-git-dir");
    expect(readFileSync(join(gitDir, "objects", "info", "alternates"), "utf8")).toContain(mirrorPath(cfg, "o/sub"));
    expect(readdirSync(join(wt, "vendor", "gone"))).toEqual([]);   // its clone failed: left for the worker
  }
  await releaseWorktree(cfg, "t1");
  expect(existsSync(wtPath(cfg, "t1"))).toBe(false);
  expect(sh(mirrorPath(cfg, "o/r"), "git", "worktree", "list")).not.toContain(wtPath(cfg, "t1"));
}, 30_000);
