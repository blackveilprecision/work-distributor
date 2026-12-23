// What wd's own rules keep off origin: the default branch, a noPush job's commits, and what a repo's recipe forbids.
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { addresses } from "../../src/agent/launch";
import * as recipes from "../../src/agent/recipe";
import { pushWork } from "../../src/agent/workspace";
import { harness, sh, until } from "./harness";

let h: Awaited<ReturnType<typeof harness>>;
beforeEach(async () => { h = await harness(); });
afterEach(() => h.cleanup());
const endOf = (thread = "t1", n = 1) => until(() => h.coord.ends(thread)[n - 1], 20_000, `turn end of ${thread}`);
const wt = (thread = "t1") => join(h.cfg.dataDir, "wt", thread), mirror = () => join(h.cfg.dataDir, "repos/acme__app.git");
const put = (dir: string, path: string, text: string) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); };
const commit = (dir: string, files: Record<string, string>, msg = "work") => { for (const [p, t] of Object.entries(files)) put(dir, p, t); sh(dir, "git", "add", "-A"); sh(dir, "git", "commit", "-qm", msg); return sh(dir, "git", "rev-parse", "HEAD"); };
const recipe = (r: unknown) => { const seed = join(h.root, "seed"); commit(seed, { ".wd/recipe.json": typeof r === "string" ? r : JSON.stringify(r) }); sh(seed, "git", "push", "-q", "origin", "HEAD:main"); };
// A turn that commits nothing, so each test makes the commits itself.
const started = async (o = {}) => { const s = h.turn({ prompt: "just talk", ...o }); await h.call("/start", s); await endOf(s.thread); return s; };
const env = (s: Parameters<typeof h.turnDir>[0]) => readFileSync(join(h.turnDir(s), "env.sh"), "utf8");

test("a job's work never goes to the default branch, by the coordinator's name for it or the mirror's", async () => {
  const main = h.originHead("main");
  for (const [thread, o] of [["t1", { branch: "main" }], ["t2", { branch: "trunk", defaultRef: "trunk" }]] as const) {
    const s = await started({ thread, ...o });
    const head = commit(wt(thread), { "a.txt": thread });
    expect(await pushWork(h.cfg, s)).toEqual({ head, pushed: false, kept: true, pushError: `not pushed: ${o.branch} is the repo's default branch, which wd pushes no job to` });
    expect((await h.call("/release", { thread })).body.ok).toBe(true);   // kept here, so the release goes through
    expect(sh(mirror(), "git", "rev-parse", `refs/wd/left/${thread}/${head.slice(0, 12)}`)).toBe(head);
  }
  expect(h.originHead("main")).toBe(main);
  expect(h.originHead("trunk")).toBeNull();
}, 30_000);

test("a noPush job pushes nothing at its end or its release, and its commits and leftovers stay on the host", async () => {
  const s = h.turn({ prompt: "COMMIT DIRTY", noPush: true });
  await h.call("/start", s);
  const end = await endOf();
  expect(end).toMatchObject({ pushed: false, pushError: null, skippedNote: "dirty.txt" });
  expect((await h.call("/release", { thread: "t1" })).body.ok).toBe(true);
  expect(existsSync(wt())).toBe(false);
  expect(sh(h.origin, "git", "for-each-ref", "--format=%(refname)")).toBe("refs/heads/main");
  const kept = sh(mirror(), "git", "for-each-ref", "--format=%(objectname)", "refs/wd/left/t1").split("\n");
  expect(kept).toContain(end.head!);
  expect(kept).toHaveLength(2);
}, 30_000);

test("inside a noPush job a push to its repo fails, by remote and by URL, and one to another repo works", async () => {
  const s = await started({ noPush: true });
  sh(h.root, "git", "init", "-q", "--bare", "other.git");
  const run = (to: string) => Bun.spawnSync(["/bin/sh", "-c", `. '${join(h.turnDir(s), "env.sh")}'; exec git -C '${wt()}' push '${to}' HEAD:refs/heads/x`]);
  for (const to of ["origin", h.origin]) { const r = run(to); expect(r.exitCode).not.toBe(0); expect(r.stderr.toString()).toContain("wd-jobs-do-not-push"); }
  expect(run(join(h.root, "other.git")).exitCode).toBe(0);
  expect(h.originHead("x")).toBeNull();
}, 30_000);

test("without a recipe a job's push address and commits are left alone", async () => {
  const s = await started();
  expect(env(s)).not.toContain("GIT_CONFIG_COUNT");
  const head = commit(wt(), { "anywhere/shot.png": "x" });
  expect(await pushWork(h.cfg, s)).toEqual({ head, pushed: true, pushError: null });
}, 30_000);

test("a recipe's file rules hold for every new commit, and the job's own push address is dead", async () => {
  const mine = join(h.root, "mine");
  put(mine, "deep/part.dat", "a private part\n");
  put(mine, "empty", "");
  recipe({ files: { add: ["src", "docs/"], guarded: ["**/*.png"], allowed: ["docs/img/*.png"], private: [mine, join(h.root, "not-on-this-host")] } });
  const s = await started();
  expect(env(s)).toContain("GIT_CONFIG_COUNT");
  const base = sh(wt(), "git", "rev-parse", "HEAD");
  const refused = async (why: RegExp) => {
    const p = await pushWork(h.cfg, s);
    expect(p).toMatchObject({ pushed: false, kept: true });
    expect(p.pushError).toMatch(why);
    expect(p.pushError).not.toContain(mine);
    expect(h.originHead("wd/t1")).toBeNull();
    expect(h.originHead("wd/t1-head")).toBeNull();
    sh(wt(), "git", "reset", "-q", "--hard", base);
  };
  commit(wt(), { "notes.md": "x" });
  await refused(/commit \w{12} adds notes\.md, outside the folders/);
  commit(wt(), { "src/Shot.PNG": "x" });
  await refused(/adds src\/Shot\.PNG, which the recipe's guarded files do not allow/);
  commit(wt(), { "src/fixture.txt": "a private part\n" });
  await refused(/adds src\/fixture\.txt, an exact copy of a private file/);
  commit(wt(), { "README": "a private part\n" });   // over a file that was there
  await refused(/adds README, an exact copy/);
  commit(wt(), { "src/shot.png": "x" }); sh(wt(), "git", "rm", "-q", "src/shot.png"); sh(wt(), "git", "commit", "-qm", "gone");
  await refused(/src\/shot\.png/);
  // On a branch of the job's own that lacks the thread branch's commits, which would go to origin beside it.
  commit(wt(), { "src/shot.png": "x" }); sh(wt(), "git", "checkout", "-q", "-b", "own", base); commit(wt(), { "src/ok.ts": "x" });
  expect((await pushWork(h.cfg, s)).pushError).toContain("src/shot.png");
  sh(wt(), "git", "checkout", "-q", "wd/t1"); sh(wt(), "git", "reset", "-q", "--hard", base);
  const head = commit(wt(), { "src/a.ts": "a", "src/empty": "", "docs/img/ok.png": "x", "README": "edited" });
  expect(await pushWork(h.cfg, s)).toEqual({ head, pushed: true, pushError: null });
}, 60_000);

test("a commit made while the check runs is not pushed with what was checked", async () => {
  recipe({ files: { guarded: ["*.png"] } });
  const s = await started(), head = commit(wt(), { "a.ts": "a" });
  // The worker commits just as the agent reads the recipe.
  const read = recipes.readRecipe;
  const spy = spyOn(recipes, "readRecipe").mockImplementationOnce((...a) => { commit(wt(), { "shot.png": "x" }); return read(...a); });
  try { expect(await pushWork(h.cfg, s)).toEqual({ head, pushed: true, pushError: null }); } finally { spy.mockRestore(); }
  expect(sh(wt(), "git", "rev-parse", "HEAD~1")).toBe(head);
  expect(h.originHead("wd/t1")).toBe(head);
  expect((await pushWork(h.cfg, s)).pushError).toContain("adds shot.png");
}, 30_000);

test("the recipe is found on origin's own default branch when the coordinator's name for it does not exist", async () => {
  recipe({ files: { guarded: ["*.png"] } });
  const s = await started({ defaultRef: "trunk" });
  commit(wt(), { "shot.png": "x" });
  expect((await pushWork(h.cfg, s)).pushError).toContain("adds shot.png");
}, 30_000);

test("a private file that cannot be compared stops the push and is not named", async () => {
  const mine = join(h.root, "mine"), log = spyOn(console, "error").mockImplementation(() => {});
  put(mine, "part.dat", "12345");
  recipe({ files: { private: [mine] } });
  const s = await started();
  commit(wt(), { "a.txt": "54321" });
  chmodSync(join(mine, "part.dat"), 0);
  try {
    const p = await pushWork(h.cfg, s);
    expect(p.pushed).toBe(false);
    expect(p.pushError).toContain("could not all be compared");
    expect(p.pushError).not.toContain("part.dat");
    expect(log.mock.calls.flat().join(" ")).toContain("part.dat");
  } finally { log.mockRestore(); chmodSync(join(mine, "part.dat"), 0o644); }
}, 30_000);

test("a repo's address is known in its usual spellings", () => {
  const all = ["https://github.com/acme/app", "git@github.com:acme/app", "ssh://git@github.com/acme/app"];
  for (const u of ["https://github.com/acme/app.git", "git@github.com:acme/app.git", "ssh://git@github.com/acme/app"]) expect(addresses(u).sort()).toEqual([...all].sort());
  expect(addresses("/srv/app.git")).toEqual(["/srv/app"]);
});

test("merging main brings in what main has; what the merge itself adds is checked", async () => {
  recipe({ files: { add: ["src"] } });
  const s = await started(), seed = join(h.root, "seed");
  commit(wt(), { "src/a.ts": "a" });
  commit(seed, { "elsewhere/b.txt": "b" }, "main moves"); sh(seed, "git", "push", "-q", "origin", "HEAD:main");
  sh(wt(), "git", "fetch", "-q", "origin");
  sh(wt(), "git", "merge", "-q", "--no-edit", "origin/main");
  const head = sh(wt(), "git", "rev-parse", "HEAD");
  expect(await pushWork(h.cfg, s)).toEqual({ head, pushed: true, pushError: null });
  put(wt(), "evil.txt", "x"); sh(wt(), "git", "add", "-A"); sh(wt(), "git", "commit", "-q", "--amend", "--no-edit");
  expect((await pushWork(h.cfg, s)).pushError).toContain("adds evil.txt");
}, 60_000);

test("a recipe that cannot be read stops the push and keeps the worktree, not only the commits", async () => {
  recipe("{ nope");
  const s = await started();
  commit(wt(), { "a.txt": "a" });
  expect((await pushWork(h.cfg, s)).pushError).toContain(".wd/recipe.json on main is no JSON");
  const r = await h.call("/release", { thread: "t1" });
  expect(r.status).toBe(500);
  expect(r.body.error).toContain("no JSON");
  expect(existsSync(wt())).toBe(true);
}, 30_000);

test("commits kept on the host and used as the start of another job are checked too", async () => {
  recipe({ files: { guarded: ["*.png"] } });
  await started({ noPush: true });
  const kept = commit(wt(), { "shot.png": "x" });
  await h.call("/release", { thread: "t1" });
  const s = await started({ thread: "t2", branch: "wd/t2", ref: `refs/wd/left/t1/${kept.slice(0, 12)}` });
  commit(wt("t2"), { "a.ts": "a" });
  expect((await pushWork(h.cfg, s)).pushError).toContain("adds shot.png");
}, 30_000);
