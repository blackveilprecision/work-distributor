import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { harness, sh, until } from "./harness";
import { sweepOrphans, trimCaches } from "../../src/agent/sweep";
import { stopStale } from "../../src/agent/tail";
import { uncommitted } from "../../src/agent/workspace";
import { claudeArgs, envScript, runScript, status, turnEnv } from "../../src/agent/launch";

setDefaultTimeout(45_000);
type H = Awaited<ReturnType<typeof harness>>;
let h: H;
afterEach(async () => { await h?.cleanup(); });
const alive = (pgid: number) => { try { process.kill(-pgid, 0); return true; } catch { return false; } };
const aliveP = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const key = (t: { thread: string; epoch: number; turn: number }) => `${t.thread}-${t.epoch}-${t.turn}`;
const left = (name: string) => sh(join(h.cfg.dataDir, "repos/acme__app.git"), "git", "for-each-ref", "--format=%(refname)", `refs/wd/left/${name}`).split("\n").filter(Boolean);
// run.sh writes its pid, and on both platforms it leads the turn's process group: a unit's main process has a session of its own.
const pgidOf = (t: Parameters<H["turnDir"]>[0]) => { const f = join(h.turnDir(t), "pid"); return until(() => existsSync(f) && Number(readFileSync(f, "utf8")), 10_000, "pid"); };
const endOf = (thread = "t1", turn = 1) => until(() => h.coord.ends(thread).find((e) => e.turn === turn), 20_000, `turn-end ${thread}/${turn}`);

describe("a turn", () => {
  beforeEach(async () => { h = await harness(); });

  test("runs, streams every line exactly once, pushes the branch and reports the result", async () => {
    const t = h.turn({ prompt: "COMMIT do the thing" });
    expect((await h.call("/start", t)).body.ok).toBe(true);
    const end = await endOf();
    expect(end).toMatchObject({ kind: "exited", exitCode: 0, pushed: true, pushError: null });
    expect(end.result).toMatchObject({ isError: false, text: "fake done (turn 1)", totalCostUsd: 0.02 });
    expect(end.result!.durationMs).toBeGreaterThanOrEqual(0);
    // the branch on origin is exactly what the worktree head was
    expect(h.originHead("wd/t1")).toBe(end.head!);
    expect(sh(h.origin, "git", "log", "-1", "--format=%s", "wd/t1")).toBe("fake commit fake-1.txt");

    const lines = h.coord.lines.get(key(t))!;
    expect(lines.map((l) => JSON.parse(l).type)).toEqual(["system", "assistant", "result", "command_lifecycle"]);
    const out = join(h.turnDir(t), "out.jsonl");
    expect(h.coord.committed.get(key(t))).toBe(statSync(out).size);
    expect(readFileSync(join(h.turnDir(t), "offset"), "utf8")).toBe(String(statSync(out).size));
    await until(() => existsSync(join(h.turnDir(t), "ended")), 5_000, "ended");   // written just after the coordinator has the turn end
    expect(end.memPeakMb).toBeGreaterThanOrEqual(0);
  });

  test("the session gets a clean environment and the documented flags, never a push credential", async () => {
    process.env.GH_TOKEN = "secret-gh";
    process.env.SSH_AUTH_SOCK = "/tmp/agent.sock";
    try {
      const t = h.turn({ prompt: "x", model: "sonnet" });
      await h.call("/start", t);
      await endOf();
    } finally { delete process.env.GH_TOKEN; delete process.env.SSH_AUTH_SOCK; }
    const run = ["run.sh", "env.sh"].map((f) => readFileSync(join(h.turnDir(h.turn()), f), "utf8")).join("\n");
    expect(run).toContain("env -i");
    expect(statSync(join(h.turnDir(h.turn()), "env.sh")).mode & 0o777).toBe(0o600);
    for (const bad of ["GH_TOKEN", "GITHUB_TOKEN", "SSH_AUTH_SOCK", "secret-gh"]) expect(run).not.toContain(bad);
    for (const good of ["DISABLE_AUTOUPDATER=1", "WD_THREAD=t1", "WD_KEY=t1-1", "--setting-sources", "--strict-mcp-config", "--dangerously-skip-permissions", "crossSessionInbound", "'--model' 'sonnet'", "--session-id"]) expect(run).toContain(good);
    expect(run).not.toContain("CARGO_TARGET_DIR");
    expect(run).toContain(`TMPDIR=${join(h.cfg.dataDir, "wt/t1/.wd-tmp")}`);
  });

  test("send: a later turn resumes the same session in the same worktree, cost is cumulative, push is a lease update", async () => {
    const sessionId = crypto.randomUUID();
    await h.call("/start", h.turn({ sessionId, prompt: "COMMIT first" }));
    const first = await endOf("t1", 1);
    await h.call("/start", h.turn({ sessionId, turn: 2, resume: true, prompt: "COMMIT second" }));
    const second = await endOf("t1", 2);
    expect(second.result).toMatchObject({ isError: false, totalCostUsd: 0.04 });   // cumulative; the coordinator stores the difference
    expect(second.head).not.toBe(first.head);
    expect(second.pushed).toBe(true);
    expect(h.originHead("wd/t1")).toBe(second.head!);
    expect(sh(h.origin, "git", "rev-list", "--count", "main..wd/t1")).toBe("2");
    expect(readFileSync(join(h.turnDir(h.turn({ turn: 2 })), "run.sh"), "utf8")).toContain(`'--resume' '${sessionId}'`);
  });

  test("a resume of a worktree that is gone is rejected, not silently started fresh", async () => {
    const r = await h.call("/start", h.turn({ resume: true }));
    expect(r.status).toBe(409);
    expect(r.body.error).toContain("cannot resume");
  });

  test("is_error from claude is reported with its text and exit code", async () => {
    await h.call("/start", h.turn({ prompt: "FAIL" }));
    const end = await endOf();
    expect(end).toMatchObject({ kind: "exited", exitCode: 1, pushed: false });
    expect(end.result).toMatchObject({ isError: true, text: "fake failure" });
  });

  test("what the worker did not commit is never committed or pushed for it; the turn end names it", async () => {
    await h.call("/start", h.turn({ prompt: "COMMIT DIRTY" }));
    const end = await endOf();
    expect(end).toMatchObject({ pushed: true, pushError: null, skippedNote: "dirty.txt" });
    expect(h.originHead("wd/t1")).toBe(end.head!);
    expect(sh(h.origin, "git", "ls-tree", "-r", "--name-only", "wd/t1")).not.toContain("dirty.txt");
    expect(existsSync(join(h.cfg.dataDir, "wt/t1/dirty.txt"))).toBe(true);
  });

  test("a turn that committed nothing pushes nothing, however much it left behind", async () => {
    await h.call("/start", h.turn({ prompt: "LEFTOVERS" }));
    const end = await endOf();
    expect(end).toMatchObject({ pushed: false, pushError: null });
    expect(h.originHead("wd/t1")).toBeNull();
    expect(end.skippedNote).toContain("data/");
  });

  test("work committed on a branch of the worker's own still reaches the thread's branch; one that would drop commits goes beside it", async () => {
    const sessionId = crypto.randomUUID();
    await h.call("/start", h.turn({ sessionId, prompt: "BRANCH COMMIT first" }));
    const first = await endOf("t1", 1);
    expect(first).toMatchObject({ pushed: true, pushError: null });
    expect(h.originHead("wd/t1")).toBe(first.head!);
    // Branching from HEAD~1 leaves out the first commit, so wd/t1 keeps it and HEAD goes to wd/t1-head.
    await h.call("/start", h.turn({ sessionId, turn: 2, resume: true, prompt: "BRANCH:1 COMMIT second" }));
    const second = await endOf("t1", 2);
    expect(second.pushed).toBe(false);
    expect(second.pushError).toContain("HEAD is not on wd/t1 and lacks some of its commits; HEAD was pushed to wd/t1-head");
    expect(h.originHead("wd/t1")).toBe(first.head!);
    expect(h.originHead("wd/t1-head")).toBe(second.head!);
  });

  test("a push that fails once is tried again", async () => {
    // The first push is refused by a hook that then removes itself, like a connection that dropped once.
    const hook = join(h.origin, "hooks", "pre-receive");
    writeFileSync(hook, `#!/bin/sh\nrm -f "${hook}"\nexit 1\n`, { mode: 0o755 });
    await h.call("/start", h.turn({ prompt: "COMMIT first" }));
    const end = await endOf();
    expect(end).toMatchObject({ pushed: true, pushError: null });
    expect(h.originHead("wd/t1")).toBe(end.head!);
  }, 30000);

  test("a push never rewinds the branch: origin ahead of HEAD (a commit pushed from elsewhere) is left alone", async () => {
    const sessionId = crypto.randomUUID();
    await h.call("/start", h.turn({ sessionId, prompt: "COMMIT first" }));
    const first = await endOf("t1", 1);
    // Someone else moves origin's wd/t1 past HEAD, and the tracking ref learns it, so a lease would match.
    const other = join(h.root, "other");
    sh(h.root, "git", "clone", "-q", "-b", "wd/t1", h.origin, other);
    sh(other, "git", "-c", "user.name=x", "-c", "user.email=x@x", "commit", "-q", "--allow-empty", "-m", "elsewhere");
    sh(other, "git", "push", "-q", "origin", "wd/t1");
    const ahead = h.originHead("wd/t1")!;
    sh(join(h.cfg.dataDir, "wt", "t1"), "git", "fetch", "-q", "origin");
    await h.call("/start", h.turn({ sessionId, turn: 2, resume: true, prompt: "just talk" }));
    const second = await endOf("t1", 2);
    expect(second).toMatchObject({ head: first.head, pushed: false, pushError: "origin's wd/t1 is ahead of HEAD; nothing pushed" });
    expect(h.originHead("wd/t1")).toBe(ahead);
  });

  test("a turn with no commits ahead of ref pushes nothing", async () => {
    await h.call("/start", h.turn({ prompt: "just talk" }));
    const end = await endOf();
    expect(end).toMatchObject({ pushed: false, pushError: null });
    expect(h.originHead("wd/t1")).toBeNull();
  });

  test("a 10 MB line is read whole, sent truncated to 8000 chars, and does not stop anything", async () => {
    const t = h.turn({ prompt: "BIGLINE COMMIT" });
    await h.call("/start", t);
    const end = await endOf();
    expect(end.result!.isError).toBe(false);
    const lines = h.coord.lines.get(key(t))!;
    expect(Math.max(...lines.map((l) => l.length))).toBe(8000);
    expect(lines.length).toBe(5);   // init, first message, the big line, result, idle input
    expect(h.coord.committed.get(key(t))).toBe(statSync(join(h.turnDir(t), "out.jsonl")).size);
    expect(statSync(join(h.turnDir(t), "out.jsonl")).size).toBeGreaterThan(10 * 1024 * 1024);
  });

  test("a duplicate /start of the same turn does not start it twice", async () => {
    const t = h.turn({ prompt: "COMMIT" });
    await Promise.all([h.call("/start", t), h.call("/start", t)]);
    await endOf();
    await h.call("/start", t);
    await Bun.sleep(300);
    expect(h.coord.ends("t1").length).toBe(1);
    expect(h.coord.lines.get(key(t))!.filter((l) => l.includes('"type":"result"')).length).toBe(1);
  });

  test("bad requests and bad tokens are refused", async () => {
    expect((await h.call("/start", { thread: "x" })).status).toBe(400);
    const r = await fetch(`http://127.0.0.1:${h.agent.port}/probe`, { headers: { authorization: "Bearer nope" } });
    expect(r.status).toBe(401);
  });
});

describe("limits and stopping", () => {
  beforeEach(async () => { h = await harness(); });

  test("/stop kills the whole process group; its epoch is dead, so nothing is committed, pushed or reported", async () => {
    const t = h.turn({ prompt: "COMMIT SLEEP:60" });
    await h.call("/start", t);
    await until(() => [...h.agent.ctx.active.values()][0]?.running, 10_000, "running");
    const pgid = await pgidOf(t);
    expect(alive(pgid)).toBe(true);
    expect((await h.call("/stop", { thread: "t1", epoch: 2 })).body.ok).toBe(true);   // another epoch: nothing happens
    await Bun.sleep(200);
    expect(alive(pgid)).toBe(true);
    await h.call("/stop", { thread: "t1", epoch: 1 });
    await until(() => h.agent.ctx.active.size === 0, 15_000, "turn dropped");
    expect(alive(pgid)).toBe(false);
    await Bun.sleep(200);
    expect(h.coord.of("/agent/turn-end").length).toBe(0);
    expect(h.originHead("wd/t1")).toBeNull();
    expect(existsSync(join(h.turnDir(t), "ended"))).toBe(true);
  });

  test("/stop also kills descendants in process groups of their own (the Bash tool's commands)", async () => {
    const t = h.turn({ prompt: "GROUPCHILD SLEEP:60" });
    await h.call("/start", t);
    const pidFile = join(h.cfg.dataDir, "wt/t1/group-child.pid");
    await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").length > 0, 10_000, "child started");
    const child = Number(readFileSync(pidFile, "utf8"));
    expect(alive(child)).toBe(true);
    await h.call("/stop", { thread: "t1", epoch: 1 });
    await until(() => h.agent.ctx.active.size === 0, 15_000, "turn dropped");
    await until(() => !alive(child), 5_000, "child killed");
  });

  test("a stopped turn never commits the worktree: changes left by the live turn are not pushed", async () => {
    const t = h.turn({ prompt: "SLEEP:60" });
    await h.call("/start", t);
    await until(() => [...h.agent.ctx.active.values()][0]?.running, 10_000, "running");
    const pgid = await pgidOf(t);
    writeFileSync(join(h.cfg.dataDir, "wt/t1/half-done.txt"), "x");
    await h.call("/stop", { thread: "t1", epoch: 1 });
    await until(() => h.agent.ctx.active.size === 0, 15_000, "turn dropped");
    expect(alive(pgid)).toBe(false);
    expect(sh(join(h.cfg.dataDir, "wt/t1"), "git", "status", "--porcelain")).toContain("half-done.txt");   // still uncommitted
    expect(h.originHead("wd/t1")).toBeNull();
  });

  test("a start no newer than the thread's live turn is refused; a clone that fails is reported as launch-failed", async () => {
    await h.call("/start", h.turn({ epoch: 2, prompt: "SLEEP:60" }));
    await until(() => [...h.agent.ctx.active.values()][0]?.running, 10_000, "running");
    const r = await h.call("/start", h.turn({ epoch: 1, turn: 2, resume: true }));
    expect(r.status).toBe(409);
    expect(h.coord.of("/agent/turn-end").length).toBe(0);
    const bad = h.turn({ thread: "t9", branch: "wd/t9", repoId: "acme/other", repoUrl: join(h.root, "no-such-repo.git") });
    expect((await h.call("/start", bad)).status).toBe(200);   // accepted at once; the clone runs in the background
    const end = await endOf("t9");
    expect(end.kind).toBe("launch-failed");
    expect(end.stderrTail).toContain("clone");
  });

  test("a session still up after its final result is stopped once quiet and ends as a normal exit; one waiting on a quiet background task, near the stall window", async () => {
    await h.cleanup();
    h = await harness({ doneQuietSec: 1 });
    await h.call("/start", h.turn({ prompt: "TASKOPEN HANG", stallSec: 6 }));
    const out = join(h.turnDir(h.turn({})), "out.jsonl");
    await until(() => existsSync(out) && readFileSync(out, "utf8").includes('"result"'), 10_000, "result written");
    await Bun.sleep(3000);
    expect(h.coord.of("/agent/turn-end").length).toBe(0);   // waiting on its task: left alone until 90% of the stall window
    const quiet = await endOf();
    expect(quiet.kind).toBe("exited");
    expect(quiet.result?.text).toContain("fake done");
    await until(() => h.agent.ctx.active.size === 0, 15_000, "turn dropped");
    await h.call("/start", h.turn({ thread: "t2", branch: "wd/t2", prompt: "HANG" }));
    const end = await endOf("t2");
    expect(end.kind).toBe("exited");
    expect(end.result?.text).toContain("fake done");
  });

  test("a message delivered mid-turn is read after the running step, once however often it is sent, in the same turn", async () => {
    const t = h.turn({ prompt: "SLEEP:2" });
    await h.call("/start", t);
    await until(() => [...h.agent.ctx.active.values()][0]?.running, 5000, "running");
    const d = { thread: "t1", epoch: 1, turn: 1, uuid: "00000000-0000-4000-8000-000000000007", text: "also do Y" };
    expect((await h.call("/deliver", d)).status).toBe(200);
    expect((await h.call("/deliver", d)).status).toBe(200);   // a retry from the coordinator
    expect((await h.call("/deliver", { ...d, epoch: 2 })).status).toBe(409);
    const end = await endOf();
    expect(end).toMatchObject({ kind: "exited", exitCode: 0 });
    expect(end.result?.text).toBe("fake done (turn 1)");
    const lines = h.coord.lines.get(key(t))!;
    expect(lines.filter((l) => l.includes("read mid-turn: also do Y")).length).toBe(1);
    expect(JSON.parse(lines.findLast((l) => l.includes('"result"'))!).user_message_uuids).toContain(d.uuid);
    expect(h.coord.ends("t1").length).toBe(1);
    expect((await h.call("/deliver", d)).status).toBe(409);   // ended
  });

  test("input stays open while a background task (a Workflow run) runs or a message waits for its answer; a closed turn refuses more", async () => {
    await h.cleanup();
    h = await harness({ tailMs: 500 });   // results are followed by 1 s of open input
    const t = h.turn({ prompt: "BG:2" });
    await h.call("/start", t);
    const out = join(h.turnDir(t), "out.jsonl");
    await until(() => existsSync(out) && readFileSync(out, "utf8").includes('"result"'), 10_000, "first result");
    await Bun.sleep(1500);
    expect(existsSync(join(h.turnDir(t), "closed"))).toBe(false);   // the task is still open
    await until(() => readFileSync(out, "utf8").includes("background task done"), 10_000, "task notification");
    // a message written just after the last result keeps the input open until a result lists it
    const d = { thread: "t1", epoch: 1, turn: 1, uuid: "00000000-0000-4000-8000-000000000008", text: "one more" };
    expect((await h.call("/deliver", d)).status).toBe(200);
    const end = await endOf();
    expect(end.result?.text).toBe("fake answer to: one more");
    expect(existsSync(join(h.turnDir(t), "closed"))).toBe(true);
  });

  test("a CLI whose results list no messages is still closed and ends", async () => {
    await h.call("/start", h.turn({ prompt: "DEAF SLEEP:1" }));
    await until(() => [...h.agent.ctx.active.values()][0]?.running, 5000, "running");
    expect((await h.call("/deliver", { thread: "t1", epoch: 1, turn: 1, uuid: "u9", text: "hi" })).status).toBe(200);
    expect((await endOf()).kind).toBe("exited");
  });

  test("a turn an older agent started (prompt.txt on stdin, no in.jsonl) is adopted after an update, refuses messages and ends once", async () => {
    await h.call("/start", h.turn());
    await endOf();
    const wt = JSON.parse(readFileSync(join(h.turnDir(h.turn()), "meta.json"), "utf8")).wt;
    // what the agent before stream input wrote: run.sh feeds prompt.txt to claude without --input-format
    const s = h.turn({ turn: 2, prompt: "SLEEP:2 COMMIT" }), dir = h.turnDir(s);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "prompt.txt"), s.prompt);
    const args = claudeArgs(s).filter((x, i, all) => x !== "--input-format" && all[i - 1] !== "--input-format");
    writeFileSync(join(dir, "env.sh"), envScript(turnEnv(s, wt, { path: h.cfg.path })));
    writeFileSync(join(dir, "run.sh"), runScript(dir, h.cfg.claude, args));
    const p = Bun.spawn(["/bin/bash", join(dir, "run.sh")], { cwd: wt, detached: true, stdio: ["ignore", "ignore", "ignore"] });
    p.unref();
    writeFileSync(join(dir, "meta.json"), JSON.stringify({ s, key: key(s), dir, wt, mode: "pgroup", pid: p.pid, unit: null, startedAt: Date.now() }));
    await h.restartAgent();
    await until(() => h.agent.ctx.active.get(key(s))?.running, 5000, "adopted");
    expect((await h.call("/deliver", { thread: "t1", epoch: 1, turn: 2, uuid: "00000000-0000-4000-8000-000000000009", text: "hi" })).status).toBe(409);
    const end = await endOf("t1", 2);
    expect(end).toMatchObject({ kind: "exited", exitCode: 0, pushed: true });
    expect(end.result?.text).toContain("fake done");
    expect(existsSync(join(dir, "in.jsonl"))).toBe(false);
    expect(h.coord.ends("t1").filter((e) => e.turn === 2)).toHaveLength(1);
  });

  test("runtimeMaxSec ends a turn as timeout", async () => {
    await h.call("/start", h.turn({ prompt: "SLEEP:60", runtimeMaxSec: 1 }));
    const end = await endOf();
    expect(end.kind).toBe("timeout");
  });

  test("a turn killed from outside without our knowing is lost or oom, never silently exited", async () => {
    const t = h.turn({ prompt: "SLEEP:60" });
    await h.call("/start", t);
    const a = await until(() => [...h.agent.ctx.active.values()][0], 5000);
    await until(() => a.running);
    process.kill(-(await pgidOf(t)), "SIGKILL");
    const end = await endOf();
    // A unit records the signal (classify: killed); a process group leaves only a missing exit file.
    expect(process.platform === "linux" ? ["killed"] : ["lost", "oom"]).toContain(end.kind);
  });

  test("a claude that cannot be started is launch-failed with its stderr", async () => {
    await h.agent.close();
    const h2 = await harness({ claude: "/nonexistent/claude" });
    try {
      await h2.call("/start", h2.turn());
      const end = await until(() => h2.coord.ends("t1")[0], 15_000);
      expect(end.kind).toBe("launch-failed");
      expect([126, 127]).toContain(end.exitCode ?? 0);   // sh exec of a missing file: 127, but 126 from macOS bash 3.2
      expect(end.stderrTail).toContain("nonexistent");
    } finally { await h2.cleanup(); }
  });

  test("a push every pushEverySec during a turn saves commits before the turn ends", async () => {
    await h.cleanup();
    h = await harness({ pushEverySec: 1, heartbeatSec: 1 });
    await h.call("/start", h.turn({ prompt: "COMMIT SLEEP:6" }));
    const head = await until(() => h.originHead("wd/t1"), 5000, "mid-turn push");
    expect(h.coord.ends("t1").length).toBe(0);
    // Heartbeats name it, so a turn the coordinator stops as stalled still reports the commit.
    await until(() => h.coord.of("/agent/heartbeat").find((b) => b.units[0]?.pushed === head), 5000, "pushed head in a heartbeat");
  });
});

describe("resilience", () => {
  beforeEach(async () => { h = await harness(); });

  test("events buffer while the coordinator is down and arrive complete and in order after it returns", async () => {
    const t = h.turn({ prompt: "TICK:15 COMMIT" });
    h.coord.down();
    await h.call("/start", t);
    await Bun.sleep(2500);   // the whole turn ran with nobody to tell
    expect(h.coord.ends("t1").length).toBe(0);
    h.coord.up();
    const end = await endOf();
    expect(end.pushed).toBe(true);
    const types = h.coord.lines.get(key(t))!.map((l) => JSON.parse(l).type);
    expect(types[0]).toBe("system");
    expect(types.slice(-2)).toEqual(["result", "command_lifecycle"]);
    expect(types.length).toBe(1 + 1 + 15 + 2);   // init, first message, 15 ticks, result, idle input
  });

  test("a coordinator that answers 200 without advancing is not hammered in a tight loop", async () => {
    h.coord.frozen = true;
    await h.call("/start", h.turn({ prompt: "COMMIT SLEEP:60" }));
    await until(() => h.coord.of("/agent/events").length > 0, 10_000, "first events post");
    const n0 = h.coord.of("/agent/events").length;
    await Bun.sleep(1000);
    expect(h.coord.of("/agent/events").length - n0).toBeLessThan(40);   // tailMs is 40 ms: about 25, a tight loop would be thousands
  });

  test("a failing events endpoint is retried with the same offset and nothing is applied twice", async () => {
    const t = h.turn({ prompt: "TICK:5" });
    h.coord.failEvents = 3;
    await h.call("/start", t);
    const end = await endOf();
    expect(h.coord.failEvents).toBe(0);
    const file = readFileSync(join(h.turnDir(t), "out.jsonl"), "utf8").trimEnd().split("\n");
    expect(h.coord.lines.get(key(t))).toEqual(file);
    expect(end.result!.isError).toBe(false);
  });

  test("an agent restart mid-turn loses no events and repeats none; the turn still ends once", async () => {
    const t = h.turn({ prompt: "TICK:40 COMMIT" });
    await h.call("/start", t);
    await until(() => (h.coord.lines.get(key(t))?.length ?? 0) >= 5, 10_000, "first events");
    const before = h.coord.lines.get(key(t))!.length;
    await h.restartAgent();
    expect(h.agent.ctx.active.size).toBe(1);   // found again from its turn dir
    const end = await endOf();
    expect(end).toMatchObject({ kind: "exited", pushed: true });
    const got = h.coord.lines.get(key(t))!;
    expect(got.length).toBeGreaterThan(before);
    const file = readFileSync(join(h.turnDir(t), "out.jsonl"), "utf8").trimEnd().split("\n");
    expect(got).toEqual(file);
    expect(h.coord.ends("t1").length).toBe(1);
  });

  test("a turn that answered while the agent was down is ended after the restart, with the push done once", async () => {
    const t = h.turn({ prompt: "COMMIT SLEEP:1" });
    await h.call("/start", t);
    await h.agent.close();
    // claude waits for more input after its result; only the agent closes that input
    const out = join(h.turnDir(t), "out.jsonl");
    await until(() => existsSync(out) && readFileSync(out, "utf8").includes('"type":"result"'), 10_000, "result");
    await Bun.sleep(300);
    expect(existsSync(join(h.turnDir(t), "exit"))).toBe(false);
    await h.restartAgent();
    const end = await endOf();
    expect(end).toMatchObject({ kind: "exited", pushed: true });
    expect(h.coord.lines.get(key(t))!.some((l) => l.includes('"type":"result"'))).toBe(true);
  });

  test("a turn-end that cannot be delivered is kept and resent after a restart without pushing again", async () => {
    const t = h.turn({ prompt: "COMMIT" });
    h.coord.failTurnEnd = true;
    await h.call("/start", t);
    await until(() => existsSync(join(h.turnDir(t), "turnend.json")), 10_000, "turnend.json");
    const sent = JSON.parse(readFileSync(join(h.turnDir(t), "turnend.json"), "utf8"));
    await h.agent.close();
    h.coord.failTurnEnd = false;
    await h.restartAgent();
    const end = await endOf();
    expect(end.head).toBe(sent.head);
    expect(end.pushed).toBe(true);
  });

  test("a 409 (stale epoch) stops the turn, sends no turn-end and pushes nothing", async () => {
    h.coord.stale.add("t1");
    const t = h.turn({ prompt: "COMMIT SLEEP:60" });
    await h.call("/start", t);
    const pgid = await pgidOf(t);
    await until(() => h.agent.ctx.active.size === 0, 15_000, "turn dropped");
    expect(alive(pgid)).toBe(false);
    expect(h.coord.of("/agent/turn-end").length).toBe(0);
    expect(h.originHead("wd/t1")).toBeNull();
  });
});

describe("heartbeat", () => {
  test("carries the probe and unit status, and acts on a stop reply", async () => {
    h = await harness({ heartbeatSec: 1 });
    const hb0 = await until(() => h.coord.of("/agent/heartbeat")[0], 10_000, "first heartbeat");
    expect(hb0).toMatchObject({ host: "testhost", units: [] });
    expect(hb0.probe).toMatchObject({ claudeVersion: "2.1.0", loginOk: true });
    expect(hb0.probe.cores).toBeGreaterThan(0);

    const t = h.turn({ prompt: "SLEEP:60" });
    await h.call("/start", t);
    const withUnit = await until(() => h.coord.of("/agent/heartbeat").find((b) => b.units.length && b.units[0].running), 10_000, "unit in heartbeat");
    expect(withUnit.units[0]).toMatchObject({ thread: "t1", epoch: 1, turn: 1 });
    const pgid = await pgidOf(t);
    h.coord.stopReply = [{ thread: "t1", epoch: 1 }];
    await until(() => h.agent.ctx.active.size === 0, 15_000, "turn dropped");
    // Marked stale first (so its exit is not taken for an ending), then killed: the kill can land just after the drop.
    await until(() => !alive(pgid), 5_000, "group gone");
    expect(h.coord.of("/agent/turn-end").length).toBe(0);
  });

  test("lists every turn it answers for: being prepared, running, unreadable or with an end not taken yet; not an ended one", async () => {
    h = await harness({ heartbeatSec: 1 });
    const listed = (want: string[]) => until(() => JSON.stringify(h.coord.of("/agent/heartbeat").at(-1)?.turns?.sort()) === JSON.stringify(want), 15_000, `turns ${want}`);
    await listed([]);
    const { trimming } = await import("../../src/agent/sweep");
    let open!: () => void;
    trimming.set("t1", new Promise<void>((r) => { open = () => { trimming.delete("t1"); r(); }; }));
    await h.call("/start", h.turn({ prompt: "SLEEP:3" }));
    await listed(["t1-1-1"]);
    expect(h.agent.ctx.preparing.size).toBe(1);
    h.coord.failTurnEnd = true;
    open();
    const torn = h.turnDir(h.turn({ thread: "t2" }));
    mkdirSync(torn, { recursive: true }); writeFileSync(join(torn, "meta.json"), "");
    const end = await endOf();
    expect(end.runner).toBe("claude");
    await listed(["t1-1-1", "t2-1-1"]);
    h.coord.failTurnEnd = false;
    await listed(["t2-1-1"]);
  });
});

describe("release, doctor, probe", () => {
  beforeEach(async () => { h = await harness(); });

  test("release removes the worktree, its tmp and the turn dirs, and keeps the pushed branch", async () => {
    const t = h.turn({ prompt: "COMMIT" });
    await h.call("/start", t);
    await endOf();
    const wt = join(h.cfg.dataDir, "wt/t1");
    expect(existsSync(join(wt, ".wd-tmp"))).toBe(true);
    expect((await h.call("/release", { thread: "t1" })).body.ok).toBe(true);
    expect(existsSync(wt)).toBe(false);
    expect(existsSync(h.turnDir(t))).toBe(false);
    expect(sh(join(h.cfg.dataDir, "repos/acme__app.git"), "git", "worktree", "list")).not.toContain("wt/t1");
    expect(h.originHead("wd/t1")).not.toBeNull();
  });

  test("release saves unique work first: commits are pushed, leftovers outside caches stay on this host; commits it cannot push keep the worktree", async () => {
    await h.call("/start", h.turn({ prompt: "x" }));
    await endOf();
    const wt = join(h.cfg.dataDir, "wt/t1"), mirror = join(h.cfg.dataDir, "repos/acme__app.git");
    writeFileSync(join(wt, "README"), "edited\n");                // a stalled turn's edit
    writeFileSync(join(wt, "private.txt"), "never commit me\n");
    sh(wt, "git", "commit", "-q", "--allow-empty", "-m", "local");   // a commit never pushed
    mkdirSync(join(wt, "target"));
    writeFileSync(join(wt, "target/CACHEDIR.TAG"), "Signature: 8a477f597d28d172789f06886806bc55\n");
    writeFileSync(join(wt, "target/big.o"), "build output\n");
    renameSync(h.origin, h.origin + ".away");                        // origin unreachable: the push fails
    const r = await h.call("/release", { thread: "t1" });
    expect(r.status).toBe(500);
    expect(r.body.error).toMatch(/^kept .*wt\/t1: 1 commit\(s\) not on origin/);
    expect(readFileSync(join(wt, "README"), "utf8")).toBe("edited\n");
    renameSync(h.origin + ".away", h.origin);
    expect((await h.call("/release", { thread: "t1" })).body.ok).toBe(true);
    expect(existsSync(wt)).toBe(false);
    expect(sh(h.origin, "git", "log", "-1", "--format=%s", "wd/t1")).toBe("local");
    expect(sh(h.origin, "git", "show", "wd/t1:README")).toBe("seed");
    expect(sh(h.origin, "git", "log", "--all", "--format=%s", "--", "private.txt")).toBe("");
    expect(sh(h.origin, "git", "for-each-ref")).not.toContain("refs/wd");
    const [ref] = left("t1");
    expect(sh(mirror, "git", "show", `${ref}:README`)).toBe("edited");
    expect(sh(mirror, "git", "show", `${ref}:private.txt`)).toBe("never commit me");
    expect(sh(mirror, "git", "ls-tree", "-r", "--name-only", ref!)).not.toContain("target/");
    expect(readdirSync(join(h.cfg.dataDir, "trash"))).toEqual([]);
    // Another thread's fetch and push leave the saved work where it is, and off origin.
    await h.call("/start", h.turn({ thread: "t2", branch: "wd/t2", prompt: "COMMIT" }));
    await endOf("t2");
    expect(sh(mirror, "git", "show", `${ref}:README`)).toBe("edited");
    expect(sh(h.origin, "git", "for-each-ref")).not.toContain("refs/wd");
  }, 60_000);

  test("a second save never replaces an earlier one", async () => {
    const { saveLeftovers } = await import("../../src/agent/workspace");
    await h.call("/start", h.turn({ prompt: "DIRTY" }));
    await endOf();
    const wt = join(h.cfg.dataDir, "wt/t1"), mirror = join(h.cfg.dataDir, "repos/acme__app.git");
    await saveLeftovers(h.cfg, wt, "t1");
    const [first] = left("t1");
    rmSync(join(wt, "dirty.txt")); rmSync(join(wt, "README"));     // a removal cut short half way
    expect((await h.call("/release", { thread: "t1" })).body.ok).toBe(true);
    expect(sh(mirror, "git", "show", `${first}:dirty.txt`)).toBe("left behind");
    expect(left("t1")).toHaveLength(2);
  });

  test("a worktree git cannot read, or one whose branch nothing names, is kept with its work", async () => {
    await h.call("/start", h.turn({ prompt: "DIRTY" }));
    await endOf();
    const wt = join(h.cfg.dataDir, "wt/t1"), git = readFileSync(join(wt, ".git"), "utf8"), base = readFileSync(wt + ".base", "utf8");
    const kept = async () => { const r = await h.call("/release", { thread: "t1" }); expect(r.status).toBe(500); expect(readFileSync(join(wt, "dirty.txt"), "utf8")).toBe("left behind\n"); return r.body.error as string; };
    expect(base).toBe(h.originHead("main")!);                       // one line: other releases read it whole
    writeFileSync(join(wt, ".git"), "gitdir: /nonexistent\n");
    expect(await kept()).toMatch(/^kept .*no git worktree/);
    rmSync(join(wt, ".git"));
    expect(await kept()).toMatch(/^kept .*no git worktree/);
    writeFileSync(join(wt, ".git"), git);
    writeFileSync(wt + ".base", "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef");
    expect(await kept()).toMatch(/^kept .*could not be read/);
    writeFileSync(wt + ".base", base);
    sh(wt, "git", "commit", "-q", "--allow-empty", "-m", "local");
    const meta = join(h.turnDir(h.turn()), "meta.json");
    renameSync(meta, meta + ".away");
    expect(await kept()).toMatch(/^kept .*1 commit\(s\) not on origin: no turn/);
    renameSync(meta + ".away", meta);
    expect((await h.call("/release", { thread: "t1" })).body.ok).toBe(true);
    expect(sh(h.origin, "git", "log", "-1", "--format=%s", "wd/t1")).toBe("local");
  });

  test("read-only directories in a worktree do not hold up its release", async () => {
    await h.call("/start", h.turn({ prompt: "x" }));
    await endOf();
    const ro = join(h.cfg.dataDir, "wt/t1/.wd-tmp/mod/ro");
    mkdirSync(ro, { recursive: true }); writeFileSync(join(ro, "x"), "x"); chmodSync(ro, 0o555);
    expect((await h.call("/release", { thread: "t1" })).body.ok).toBe(true);
    expect(existsSync(join(h.cfg.dataDir, "wt/t1"))).toBe(false);
    expect(readdirSync(join(h.cfg.dataDir, "trash"))).toEqual([]);
  });

  test("what the worker left unreadable is named in the report and saved, also where git only warns", async () => {
    await h.call("/start", h.turn({ prompt: "x" }));
    await endOf();
    const wt = join(h.cfg.dataDir, "wt/t1"), mirror = join(h.cfg.dataDir, "repos/acme__app.git");
    const put = (f: string, text: string) => { mkdirSync(join(wt, f, ".."), { recursive: true }); writeFileSync(join(wt, f), text); };
    put("leaf/f", "old");
    sh(wt, "git", "add", "-A"); sh(wt, "git", "commit", "-qm", "work");
    put("leaf/f", "edited");   // tracked, in a directory that may be listed but not entered: git exits 0 with no status line
    // git stops reading an untracked directory at its first file, in directory order, so the nested unreadable one is alone in its own.
    for (const f of ["shut/f", "open/f", "deep/shut/f", "new\nline/f", " space/f"]) put(f, "work");
    const outside = join(h.root, "outside");
    writeFileSync(outside, "x", { mode: 0o400 }); linkSync(outside, join(wt, "open/link"));
    for (const [d, mode] of [["leaf", 0o644], ["shut", 0], ["deep/shut", 0], ["new\nline", 0]] as const) chmodSync(join(wt, d), mode);
    sh(mirror, "git", "config", "status.showUntrackedFiles", "no");
    expect((await uncommitted(h.cfg, wt))!.split(", ").sort()).toEqual([" space/", "deep/shut/ (unreadable)", "leaf/f (unreadable)", "new\nline/ (unreadable)", "open/", "shut/ (unreadable)"]);
    expect((await h.call("/release", { thread: "t1" })).body.ok).toBe(true);
    expect(existsSync(wt)).toBe(false);
    const ref = left("t1")[0]!;
    expect(sh(mirror, "git", "ls-tree", "-rz", ref).split("\0").filter(Boolean).map((l) => l.split("\t")[1]).sort()).toEqual([" space/f", "README", "deep/shut/f", "leaf/f", "new\nline/f", "open/f", "open/link", "shut/f"]);
    expect(sh(mirror, "git", "show", `${ref}:leaf/f`)).toBe("edited");
    expect(statSync(outside).mode & 0o777).toBe(0o400);
  });

  test("leftovers that cannot be saved keep the worktree", async () => {
    await h.call("/start", h.turn({ prompt: "DIRTY" }));
    await endOf();
    const wt = join(h.cfg.dataDir, "wt/t1"), lock = join(h.cfg.dataDir, "repos/acme__app.git/worktrees/t1/index.lock");
    writeFileSync(lock, "");
    const r = await h.call("/release", { thread: "t1" });
    expect(r.status).toBe(500);
    expect(r.body.error).toMatch(/^kept .*wt\/t1: /);
    expect(existsSync(join(wt, "dirty.txt"))).toBe(true);
    rmSync(lock);
    expect((await h.call("/release", { thread: "t1" })).body.ok).toBe(true);
    expect(existsSync(wt)).toBe(false);
  });

  test("a release pushes to the thread's branch, whatever branch the worker left checked out", async () => {
    await h.call("/start", h.turn({ branch: "feat/x", prompt: "x" }));
    await endOf();
    const wt = join(h.cfg.dataDir, "wt/t1"), main = h.originHead("main");
    sh(wt, "git", "checkout", "-q", "main");
    sh(wt, "git", "commit", "-q", "--allow-empty", "-m", "on main");
    expect((await h.call("/release", { thread: "t1" })).body.ok).toBe(true);
    expect(h.originHead("main")).toBe(main);
    expect(sh(h.origin, "git", "log", "-1", "--format=%s", "feat/x")).toBe("on main");
  });

  // A session that ignores SIGTERM, so stopping it takes the full 10 s before it is killed.
  // The probe's claude runs where the tests do, maybe itself a worktree under wt/: only the harness's data/wt is a turn.
  const stubborn = async () => {
    const pids = join(h.root, "pids"), list = () => (existsSync(pids) ? readFileSync(pids, "utf8").trim().split("\n").map(Number) : []);
    writeFileSync(h.cfg.claude, `#!/bin/sh\ncase "$PWD" in */data/wt/*) ;; *) echo '{"type":"result","is_error":false,"result":"ok"}'; exit 0;; esac\ntrap '' TERM\necho $$ >> '${pids}'\nwhile :; do sleep 0.2; done\n`);
    await h.call("/start", h.turn());
    await until(() => list().length === 1, 10_000, "running");
    return list;
  };

  test("a newer start waits until the older turn's processes are gone, whether it was being stopped or still ran", async () => {
    const list = await stubborn();
    const stopped = h.call("/stop", { thread: "t1", epoch: 1 });
    await Bun.sleep(500);
    expect((await h.call("/start", h.turn({ epoch: 2 }))).status).toBe(200);
    await until(() => list().length === 2, 20_000, "second turn");
    expect(aliveP(list()[0]!)).toBe(false);
    await stopped;
    expect((await h.call("/start", h.turn({ epoch: 3 }))).status).toBe(200);
    await until(() => list().length === 3, 20_000, "third turn");
    expect(aliveP(list()[1]!)).toBe(false);
    expect(h.coord.ends()).toEqual([]);
    await h.call("/stop", { thread: "t1", epoch: 3 });
  }, 60_000);

  // A crashed tail is done while its processes still run; a turn directory that takes no file is a full disk.
  test("a newer start and a release wait for the older turn's processes although its tail crashed and nothing can be written", async () => {
    const list = await stubborn(), dir = (epoch: number) => h.turnDir(h.turn({ epoch }));
    const crash = async (epoch: number) => {
      mkdirSync(join(dir(epoch), "seen.json"));
      await h.restartAgent();
      await [...h.agent.ctx.active.values()][0]!.done;
      chmodSync(dir(epoch), 0o555);
    };
    await crash(1);
    expect((await h.call("/start", h.turn({ epoch: 2 }))).status).toBe(200);
    await until(() => list().length === 2, 20_000, "second turn");
    expect(aliveP(list()[0]!)).toBe(false);
    await crash(2);
    for (const e of [1, 2]) setTimeout(() => chmodSync(dir(e), 0o755), 3000);   // the release removes them
    expect((await h.call("/release", { thread: "t1" })).body.ok).toBe(true);
    expect(aliveP(list()[1]!)).toBe(false);
    expect(h.agent.ctx.active.size).toBe(0);
  }, 60_000);

  // Until the returned function is called, systemctl and ps give no answer: they fail, or print nothing.
  const unclear = (body: string) => {
    const path = process.env.PATH, bin = join(h.root, "unclear");
    mkdirSync(bin, { recursive: true });
    for (const f of ["systemctl", "ps"]) writeFileSync(join(bin, f), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    process.env.PATH = `${bin}:${path}`;
    return () => { process.env.PATH = path; };
  };
  const problems = () => (h.coord.of("/agent/heartbeat").at(-1)?.probe.problems ?? []).filter((p: string) => p.includes("cannot be checked"));

  for (const body of ["exit 1", "exit 0"]) test(`looks that give no answer (${body}) do not end a running turn`, async () => {
    const t = h.turn({ prompt: "TICK:40" });
    await h.call("/start", t);
    await until(() => (h.coord.lines.get(key(t))?.length ?? 0) > 3, 10_000, "running");
    const clear = unclear(body);
    try {
      await Bun.sleep(1500);
      expect(h.coord.ends()).toEqual([]);
      expect([...h.agent.ctx.active.values()].map((a) => a.running)).toEqual([true]);
    } finally { clear(); }
    expect(await endOf()).toMatchObject({ kind: "exited", exitCode: 0, result: { isError: false } });
    expect(h.coord.committed.get(key(t))).toBe(statSync(join(h.turnDir(t), "out.jsonl")).size);
    expect(problems()).toEqual([]);
  });

  test("a host where the looks never work again is reported, and its turn still ends with its result once it has exited", async () => {
    await h.cleanup();
    h = await harness({ blindMs: 500, heartbeatSec: 0.2 });
    const t = h.turn({ prompt: "SLEEP:6" });
    await h.call("/start", t);
    await until(() => (h.coord.lines.get(key(t))?.length ?? 0) > 0, 10_000, "running");
    let clear = unclear("exit 1");
    try {
      await until(() => problems().length === 1, 5000, "the report");
      clear();
      await until(() => problems().length === 0, 5000, "the report's end");
      clear = unclear("exit 1");
      await until(() => problems().length === 1, 5000, "the second report");
      expect(h.coord.ends()).toEqual([]);
      expect(await endOf()).toMatchObject({ kind: "exited", exitCode: 0, result: { isError: false } });
    } finally { clear(); }
  });

  test("a turn started while no look gives an answer still gets its input closed after its result, and its runtime limit", async () => {
    h.cfg.blindMs = 500;
    const clear = unclear("exit 1");
    try {
      await h.call("/start", h.turn());
      expect(await endOf()).toMatchObject({ kind: "exited", exitCode: 0, result: { isError: false } });
      await h.call("/start", h.turn({ thread: "t2", branch: "wd/t2", prompt: "SLEEP:60", runtimeMaxSec: 3 }));
      expect((await until(() => h.coord.ends("t2")[0], 40_000, "turn end")).kind).toBe("timeout");
    } finally { clear(); }
  });

  test("a stop that cannot be confirmed is reported before the turn counts as blind, until a later stop is", async () => {
    await h.cleanup();
    h = await harness({ heartbeatSec: 0.2 });
    await h.call("/start", h.turn({ prompt: "SLEEP:60" }));
    await until(() => (h.coord.lines.get("t1-1-1")?.length ?? 0) > 0, 10_000, "running");
    const clear = unclear("exit 1"), stop = () => h.call("/stop", { thread: "t1", epoch: 1 });
    try {
      expect((await stop()).status).toBe(500);
      await until(() => problems().length === 1, 5000, "the report");
    } finally { clear(); }
    expect((await stop()).status).toBe(200);
    await until(() => problems().length === 0, 5000, "the report's end");
  });

  test("a turn that had ended when its stop could not be confirmed is called running, so that the coordinator repeats the stop", async () => {
    await h.cleanup();
    h = await harness({ heartbeatSec: 0.2 });
    h.coord.failTurnEnd = true;   // its tail is still there, trying to deliver the end
    await h.call("/start", h.turn());
    const unit = () => h.coord.of("/agent/heartbeat").at(-1)?.units.find((u: { thread: string }) => u.thread === "t1");
    await until(() => h.coord.ends().length > 0 && unit()?.running === false, 10_000, "the end");
    const clear = unclear("exit 1");
    try {
      expect((await h.call("/stop", { thread: "t1", epoch: 1 })).status).toBe(500);
      await until(() => problems().length === 1 && unit().running, 5000, "the report");
    } finally { clear(); }
    h.coord.stopReply = [{ thread: "t1", epoch: 1 }];
    await until(() => problems().length === 0 && !unit()?.running, 5000, "the report's end");
  });

  // The child outlives the kill and holds the output open.
  test("a look that never returns is no answer and is reported", async () => {
    await h.cleanup();
    h = await harness({ blindMs: 500, heartbeatSec: 0.2 });
    await h.call("/start", h.turn({ prompt: "SLEEP:60" }));
    await until(() => (h.coord.lines.get("t1-1-1")?.length ?? 0) > 0, 10_000, "running");
    const clear = unclear("trap '' TERM\n/bin/sleep 30");
    try { await until(() => problems().length === 1, 28_000, "the report"); } finally { clear(); }
    expect(h.coord.ends()).toEqual([]);
  });

  // On a turn that has ended: a live one's own tail would meet the failing ps too.
  test("a turn whose processes cannot be listed is not taken for gone", async () => {
    await h.call("/start", h.turn({ prompt: "x" }));
    const a = await until(() => [...h.agent.ctx.active.values()][0], 10_000, "running"), path = process.env.PATH, bin = join(h.root, "bin");
    await endOf(); await a.done;
    mkdirSync(bin); writeFileSync(join(bin, a.meta.mode === "systemd" ? "systemctl" : "ps"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    process.env.PATH = `${bin}:${path}`;
    a.blind = true;
    try { await expect(stopStale(a)).rejects.toThrow("still running"); } finally { process.env.PATH = path; }
    expect(a.blind).toBe(true);
    await stopStale(a);
    expect(a.blind).toBe(false);   // or the host would stay refused: its tail is over and looks no more
    expect(await status(a.meta)).toMatchObject({ running: false, unknown: false });
  });

  test("a half-written seen.json does not stop a turn's tail", async () => {
    const list = await stubborn();
    writeFileSync(join(h.turnDir(h.turn()), "seen.json"), "");
    await h.restartAgent();
    process.kill(list()[0]!, "SIGKILL");
    // SIGKILL of claude alone: without cgroups it is taken for the system's memory kill; a unit would have said so itself, so
    // there it is claude's own exit, and one with no output at all never got going.
    expect(await endOf()).toMatchObject({ kind: process.platform === "linux" ? "launch-failed" : "oom", exitCode: 137 });
  });

  test("a release waits for a turn that is still being stopped", async () => {
    const list = await stubborn();
    const stopped = h.call("/stop", { thread: "t1", epoch: 1 });
    await Bun.sleep(500);
    expect((await h.call("/release", { thread: "t1" })).body.ok).toBe(true);
    expect(aliveP(list()[0]!)).toBe(false);
    expect(existsSync(join(h.cfg.dataDir, "wt/t1"))).toBe(false);
    await stopped;
  }, 60_000);

  test("a release does not wait for a refused turn end", async () => {
    h.coord.failTurnEnd = true;
    await h.call("/start", h.turn({ prompt: "x" }));
    await until(() => h.coord.ends().length > 0, 10_000, "turn end sent");
    expect((await h.call("/release", { thread: "t1" })).body.ok).toBe(true);
    h.coord.failTurnEnd = false;
  });

  test("a release does not wait for a failed start's report to be taken", async () => {
    h.coord.failTurnEnd = true;
    await h.call("/start", h.turn({ ref: "nope" }));
    await until(() => h.coord.ends().length > 0, 10_000, "report sent");
    expect((await h.call("/release", { thread: "t1" })).body.ok).toBe(true);
    h.coord.failTurnEnd = false;
    await until(() => h.agent.ctx.preparing.size === 0, 15_000, "report taken");
  });

  test("a turn the agent recorded but never began ends as launch-failed; an unreadable record does not keep the agent down", async () => {
    const s = h.turn(), dir = h.turnDir(s), torn = h.turnDir(h.turn({ thread: "t2" }));
    mkdirSync(dir, { recursive: true }); mkdirSync(torn, { recursive: true });
    writeFileSync(join(dir, "meta.json"), JSON.stringify({ s, key: "t1-1-1", dir, wt: join(h.cfg.dataDir, "wt/t1"), mode: process.platform === "linux" ? "systemd" : "pgroup", unit: "wd-test-never-began", pid: null, startedAt: Date.now() }));
    writeFileSync(join(torn, "meta.json"), "");
    await h.restartAgent();
    const end = await endOf();
    expect(end.kind).toBe("launch-failed");
    expect(end.stderrTail).toBe("the turn never started");
  });

  // macOS only: a unit has no pid to note.
  test.skipIf(process.platform === "linux")("a turn whose agent died before it noted the pid is found by the pid run.sh wrote, and stopped with it", async () => {
    const s = h.turn({ prompt: "SLEEP:60" });
    await h.call("/start", s);
    const meta = join(h.turnDir(s), "meta.json"), pid = await until(() => existsSync(meta) && existsSync(join(h.turnDir(s), "out.jsonl")) && JSON.parse(readFileSync(meta, "utf8")).pid, 10_000, "pid");
    await h.agent.close();
    writeFileSync(meta, JSON.stringify({ ...JSON.parse(readFileSync(meta, "utf8")), pid: null }));
    await h.restartAgent();
    expect([...h.agent.ctx.active.values()][0].meta.pid).toBe(pid);
    await h.call("/stop", { thread: "t1", epoch: 1 });
    await until(() => !alive(pid), 15_000, "group gone");
  });

  // Stand-ins for a Linux host whose user manager is stuck: systemd-run starts the unit and gives no answer, nor does systemctl.
  const stuck = async (systemdRun: string, body: (log: () => string, pid: () => number) => Promise<void>) => {
    const bin = join(h.root, "bin"), log = join(h.root, "systemctl.log"), pidf = join(h.root, "unit.pid"), text = (f: string) => (existsSync(f) ? readFileSync(f, "utf8") : "");
    const path = process.env.PATH, platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    mkdirSync(bin);
    writeFileSync(join(bin, "starter.ts"), `const [run, cwd] = process.argv.slice(2); const p = Bun.spawn(["/bin/bash", run!], { cwd, detached: true, stdio: ["ignore", "ignore", "ignore"] }); p.unref(); await Bun.write(${JSON.stringify(pidf)}, String(p.pid)); process.exit(0);`);
    writeFileSync(join(bin, "systemd-run"), `#!/bin/sh\nfor a; do case "$a" in --working-directory=*) wd="\${a#*=}";; esac; last="$a"; done\n${systemdRun.replace("START", `'${process.execPath}' '${join(bin, "starter.ts")}' "$last" "$wd"`)}\n`, { mode: 0o755 });
    writeFileSync(join(bin, "systemctl"), `#!/bin/sh\necho "$2" >> '${log}'\necho 'Connection timed out' >&2\nexit 1\n`, { mode: 0o755 });
    process.env.PATH = `${bin}:${path}`;
    Object.defineProperty(process, "platform", { ...platform, value: "linux" });
    try { await body(() => text(log), () => Number(text(pidf))); } finally {
      const pid = Number(text(pidf));
      if (pid) try { process.kill(-pid, "SIGKILL"); } catch {}
      Object.defineProperty(process, "platform", platform); process.env.PATH = path;
    }
  };

  const noStart = process.platform !== "linux";   // the tail reads /proc
  test.skipIf(noStart)("a start that systemd never answered, nor its stop, is watched as a turn that may run", async () => {
    await stuck("START\nkill -TERM $$", async (log, pid) => {
      const t = h.turn({ prompt: "SLEEP:60" });
      await h.call("/start", t);
      await until(() => log().includes("show"), 20_000, "a look at the unit");
      expect(alive(pid())).toBe(true);
      expect(h.coord.ends()).toEqual([]);
      expect(h.agent.ctx.active.has(key(t))).toBe(true);
      expect(existsSync(join(h.turnDir(t), "meta.json"))).toBe(true);
    });
  });

  test.skipIf(noStart)("such a start that is stopped meanwhile stays known to the agent, and keeps a newer one out", async () => {
    await stuck("START\nsleep 1\nkill -TERM $$", async (_, pid) => {
      const t = h.turn({ prompt: "SLEEP:60" });
      await h.call("/start", t);
      await until(() => pid(), 10_000, "running");
      await h.call("/stop", { thread: "t1", epoch: 1 });
      await h.call("/start", h.turn({ epoch: 2 }));
      expect((await until(() => h.coord.ends().find((e) => e.epoch === 2), 30_000, "the newer start's end")).stderrTail).toContain("still running after its stop");
      expect(existsSync(join(h.turnDir(t), "meta.json"))).toBe(true);
    });
  });

  test.skipIf(noStart)("a start without an answer that ran before its stop keeps what it did", async () => {
    await stuck("START\nsleep 5\nkill -TERM $$", async (_, pid) => {
      writeFileSync(join(h.root, "bin/systemctl"), `#!/bin/sh\n[ "$2" = stop ] && kill -9 -$(cat '${join(h.root, "unit.pid")}')\n[ "$2" = show ] && printf 'LoadState=not-found\\nActiveState=inactive\\nResult=success\\n'\nexit 0\n`, { mode: 0o755 });
      await h.call("/start", h.turn({ prompt: "COMMIT SLEEP:60" }));
      const end = await until(() => h.coord.ends("t1")[0], 30_000, "turn end");
      expect(end).toMatchObject({ kind: "lost", pushed: true });
      expect(alive(pid())).toBe(false);
    });
  });

  test("a start that never reached systemd is launch-failed at once", async () => {
    await stuck("echo 'Failed to connect to bus: No medium found' >&2; exit 1", async () => {
      await h.call("/start", h.turn());
      expect(await endOf()).toMatchObject({ kind: "launch-failed", stderrTail: "systemd-run failed: Failed to connect to bus: No medium found" });
    });
  });

  // A first clone takes long enough for a stop or a release to come in meanwhile: ref prep is held by the trim gate.
  const gated = async (o = {}) => {
    const { trimming } = await import("../../src/agent/sweep");
    let open!: () => void;
    trimming.set("t1", new Promise<void>((r) => { open = () => { trimming.delete("t1"); r(); }; }));
    await h.call("/start", h.turn({ prompt: "COMMIT", ...o }));
    expect(h.agent.ctx.preparing.size).toBe(1);
    return open;
  };

  test("a start stopped while its worktree is prepared never runs", async () => {
    const open = await gated();
    await h.call("/stop", { thread: "t1", epoch: 1 });
    open();
    await until(() => h.agent.ctx.preparing.size === 0, 10_000);
    expect(h.agent.ctx.active.size).toBe(0);
    expect(existsSync(h.turnDir(h.turn()))).toBe(false);
    expect(h.coord.ends()).toEqual([]);   // its epoch is dead: nothing to report
  });

  test("a newer start of the thread replaces one still being prepared, which never runs", async () => {
    const open = await gated();
    expect((await h.call("/start", h.turn({ epoch: 2, prompt: "x" }))).status).toBe(200);   // the first one's reply was lost
    expect((await h.call("/start", h.turn({ epoch: 1, prompt: "x" }))).status).toBe(200);   // a late retry of the old one is no new start
    open();
    const end = await endOf();
    expect(end.epoch).toBe(2);
    expect(existsSync(h.turnDir(h.turn()))).toBe(false);
    expect(h.coord.ends()).toHaveLength(1);
  });

  test("a release waits for a start being prepared, which never runs, and leaves no worktree", async () => {
    const open = await gated();
    const released = h.call("/release", { thread: "t1" });
    await Bun.sleep(100);
    open();
    expect((await released).body.ok).toBe(true);
    expect(h.agent.ctx.preparing.size + h.agent.ctx.active.size).toBe(0);
    expect(existsSync(join(h.cfg.dataDir, "wt/t1"))).toBe(false);
  });

  test("release of a running thread stops it first", async () => {
    const t = h.turn({ prompt: "SLEEP:60" });
    await h.call("/start", t);
    await until(() => [...h.agent.ctx.active.values()][0], 5000);
    const pgid = await pgidOf(t);
    await h.call("/release", { thread: "t1" });
    expect(alive(pgid)).toBe(false);
    expect(existsSync(join(h.cfg.dataDir, "wt/t1"))).toBe(false);
  });

  test("a second thread on the same repo sees commits pushed to origin after the first", async () => {
    await h.call("/start", h.turn({ prompt: "x" }));
    await endOf();
    const seed = join(h.root, "seed");
    writeFileSync(join(seed, "later"), "later\n");
    sh(seed, "git", "add", "later"); sh(seed, "git", "commit", "-qm", "later"); sh(seed, "git", "push", "-q", "origin", "HEAD:main");
    await h.call("/start", h.turn({ thread: "t2", branch: "wd/t2", prompt: "x" }));
    await endOf("t2");
    expect(existsSync(join(h.cfg.dataDir, "wt/t2/later"))).toBe(true);
    expect(existsSync(join(h.cfg.dataDir, "wt/t1/later"))).toBe(false);
  });

  test("doctor runs the command in a fresh checkout and reports ok, failure and output", async () => {
    const ok = await h.call("/doctor", { repoId: "acme/app", repoUrl: h.origin, command: "test -f README && echo found" });
    expect(ok.body).toEqual({ ok: true, output: "found" });
    const bad = await h.call("/doctor", { repoId: "acme/app", repoUrl: h.origin, command: "echo nope >&2; exit 3" });
    expect(bad.body).toEqual({ ok: false, output: "nope" });
    const none = await h.call("/doctor", { repoId: "acme/gone", repoUrl: join(h.root, "missing.git"), command: "true" });
    expect(none.body.ok).toBe(false);
    expect(none.body.output).toContain("clone");
    expect(existsSync(join(h.cfg.dataDir, "doctor/acme__app"))).toBe(false);
  });

  test("doctor checks the default branch as origin has it now, with the ref in the request or without", async () => {
    const seed = join(h.root, "seed"), ask = (o: object = {}) => h.call("/doctor", { repoId: "acme/app", repoUrl: h.origin, command: "cat README", ...o }).then((r) => r.body);
    const push = (text: string, branch: string) => { writeFileSync(join(seed, "README"), text); sh(seed, "git", "commit", "-qam", text); sh(seed, "git", "push", "-q", "origin", `HEAD:refs/heads/${branch}`); };
    sh(seed, "git", "push", "-q", "origin", "HEAD:refs/tags/main");   // a tag of the same name must not win
    expect(await ask({ defaultRef: "main" })).toEqual({ ok: true, output: "seed" });   // clones the mirror
    push("moved", "main");
    expect(await ask({ defaultRef: "main" })).toEqual({ ok: true, output: "moved" });
    push("again", "main");
    expect(await ask()).toEqual({ ok: true, output: "again" });   // a coordinator up to 0.4.94
    push("dev", "dev");
    expect(await ask({ defaultRef: "dev" })).toEqual({ ok: true, output: "dev" });   // not the branch the mirror's HEAD names
    expect(await ask({ defaultRef: "gone" })).toEqual({ ok: false, output: "ref gone not found" });
  });

  test("doctor of a repo cloned before its default branch exists passes once the branch is there", async () => {
    const origin = join(h.root, "empty.git"), ask = (o: object = {}) => h.call("/doctor", { repoId: "acme/empty", repoUrl: origin, command: "cat README", ...o }).then((r) => r.body);
    sh(h.root, "git", "init", "-q", "--bare", "-b", "main", origin);
    expect(await ask({ defaultRef: "main" })).toEqual({ ok: false, output: "ref main not found" });
    sh(join(h.root, "seed"), "git", "push", "-q", origin, "HEAD:main");
    expect(await ask({ defaultRef: "main" })).toEqual({ ok: true, output: "seed" });
    expect(await ask()).toEqual({ ok: true, output: "seed" });
  });

  test("probe reports the host, the version and a working login; a missing login marks the runner, not the host", async () => {
    const { resetLoginCache } = await import("../../src/agent/probe");
    resetLoginCache();
    const p = (await h.call("/probe")).body;
    expect(p).toMatchObject({ claudeVersion: "2.1.0", loginOk: true, loginError: null });
    expect(p.loginExpiresAt).toBeGreaterThan(Date.now());
    expect(p.memAvailMb).toBeGreaterThan(0);
    expect(p.diskFreePct).toBeGreaterThan(0);
    expect(p.diskFreeBytes).toBeGreaterThan(0);
    expect(p.diskTotalBytes).toBeGreaterThan(p.diskFreeBytes);
    expect(p.problems).toEqual([]);
    h.cfg.diskMinPct = 101;   // forced: no disk has more than 100% free
    try { expect((await h.call("/probe")).body.problems).toEqual([expect.stringMatching(/^disk almost full \([\d.]+% free\)$/)]); }
    finally { h.cfg.diskMinPct = 0; }

    const home = process.env.HOME;
    process.env.HOME = join(h.root, "nohome");
    require("node:fs").mkdirSync(process.env.HOME, { recursive: true });
    writeFileSync(join(process.env.HOME, ".fake-claude-nologin"), "");
    resetLoginCache();
    try {
      const q = (await h.call("/probe")).body;
      expect(q.loginOk).toBe(false);
      expect(q.loginError).toContain("Not logged in");
      expect(q.problems).toEqual([]);   // a host without claude can still serve pi threads
    } finally { process.env.HOME = home; resetLoginCache(); }
  });

  test("a turn that failed on authentication drops the cached good login, so the next probe sees it", async () => {
    const { resetLoginCache, noteTurnResult } = await import("../../src/agent/probe");
    resetLoginCache();
    expect((await h.call("/probe")).body.loginOk).toBe(true);
    const home = process.env.HOME;
    process.env.HOME = join(h.root, "expired");
    require("node:fs").mkdirSync(process.env.HOME, { recursive: true });
    writeFileSync(join(process.env.HOME, ".fake-claude-nologin"), "");
    try {
      expect((await h.call("/probe")).body.loginOk).toBe(true);   // cached for an hour
      noteTurnResult({ isError: true, text: "Failed to authenticate: OAuth session expired and could not be refreshed" });
      expect((await h.call("/probe")).body.loginOk).toBe(false);
    } finally { process.env.HOME = home; resetLoginCache(); }
  });
});

describe("orphan sweep", () => {
  beforeEach(async () => { h = await harness(); });
  const age = (p: string, hours = 25) => { const t = new Date(Date.now() - hours * 3600_000); utimesSync(p, t, t); };

  test("removes worktrees and turn dirs of threads the coordinator no longer holds, and nothing else", async () => {
    const D = h.cfg.dataDir, t = (thread: string, prompt: string) => h.turn({ thread, branch: `wd/${thread}`, prompt });
    for (const th of ["t1", "t2", "t4"]) { await h.call("/start", t(th, "COMMIT")); await endOf(th); }
    await until(() => h.agent.ctx.active.size === 0, 5000);
    const t3 = t("t3", "SLEEP:60");
    await h.call("/start", t3);
    const run = await until(() => [...h.agent.ctx.active.values()].find((a) => a.meta.s.thread === "t3" && a.running), 5000);
    const strayTurn = join(D, "turns/t6-1-1");
    mkdirSync(strayTurn, { recursive: true });                     // a turn dir of a vanished thread: no process, no marker
    for (const th of ["t1", "t2", "t3"]) for (const p of [join(D, "wt", th), join(D, "turns", `${th}-1-1`)]) age(p);
    age(strayTurn);   // t4 stays young

    h.coord.live = null;                                           // the list cannot be fetched: nothing is touched
    expect(await sweepOrphans(h.agent.ctx)).toEqual([]);
    expect(existsSync(join(D, "wt/t2"))).toBe(true);

    h.coord.live = ["t1"];
    const removed = await sweepOrphans(h.agent.ctx);
    expect(removed.sort()).toEqual(["turn dir t2-1-1", "turn dir t6-1-1", "worktree t2"]);
    expect(h.coord.reqs.filter((r) => r.path === "/agent/threads")).toHaveLength(3);   // start, then the two sweeps above
    for (const p of ["wt/t1", "turns/t1-1-1", "wt/t3", "turns/t3-1-1", "wt/t4", "turns/t4-1-1"]) expect(existsSync(join(D, p))).toBe(true);
    for (const p of ["wt/t2", "wt/t2.base", "turns/t2-1-1", "turns/t6-1-1"]) expect(existsSync(join(D, p))).toBe(false);
    expect(sh(join(D, "repos/acme__app.git"), "git", "worktree", "list")).not.toContain("wt/t2");
    expect(sh(join(D, "repos/acme__app.git"), "git", "worktree", "list")).toContain("wt/t1");
    expect(alive(await pgidOf(t3))).toBe(true);                      // t3 is not in the list, but its turn is running

    h.coord.live = ["t1", "t3"];
    expect(await sweepOrphans(h.agent.ctx)).toEqual([]);          // idempotent
    await h.call("/stop", { thread: "t3", epoch: 1 });
  });

  test("a kept worktree keeps its thread's turn records, which name its branch; the trash is emptied only with the coordinator's list", async () => {
    const D = h.cfg.dataDir, trashed = join(D, "trash/t9-1");
    await h.call("/start", h.turn({ prompt: "COMMIT" }));
    await endOf();
    await until(() => h.agent.ctx.active.size === 0, 5000);
    const base = readFileSync(join(D, "wt/t1.base"), "utf8");
    writeFileSync(join(D, "wt/t1.base"), "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef");   // its commits cannot be read
    age(join(D, "wt/t1")); age(h.turnDir(h.turn()));
    mkdirSync(trashed, { recursive: true });
    h.coord.live = null;
    await sweepOrphans(h.agent.ctx);
    expect(existsSync(trashed)).toBe(true);
    h.coord.live = [];
    expect(await sweepOrphans(h.agent.ctx)).toEqual([]);
    expect(existsSync(trashed)).toBe(false);
    expect(existsSync(h.turnDir(h.turn()))).toBe(true);
    writeFileSync(join(D, "wt/t1.base"), base);
    age(join(D, "wt/t1"));
    expect((await sweepOrphans(h.agent.ctx)).sort()).toEqual(["turn dir t1-1-1", "worktree t1"]);
  });

  test("a thread with a turn that has no ended marker yet is never removed, listed or not", async () => {
    const t = h.turn({ prompt: "SLEEP:60" });
    await h.call("/start", t);
    await until(() => [...h.agent.ctx.active.values()].find((a) => a.running), 5000);
    age(join(h.cfg.dataDir, "wt/t1")); age(h.turnDir(t));
    h.coord.live = [];
    expect(await sweepOrphans(h.agent.ctx)).toEqual([]);
    expect(existsSync(join(h.cfg.dataDir, "wt/t1"))).toBe(true);
    await h.call("/stop", { thread: "t1", epoch: 1 });
  });

  test("removes agent worktrees Claude Code left in the mirror a day ago, keeping their uncommitted work on this host", async () => {
    await h.call("/start", h.turn({ prompt: "COMMIT" }));
    await endOf();
    await until(() => h.agent.ctx.active.size === 0, 5000);
    const mirror = join(h.cfg.dataDir, "repos/acme__app.git"), dir = join(mirror, ".claude/worktrees");
    const add = (n: string) => { sh(mirror, "git", "worktree", "add", "-q", "-b", `worktree-${n}`, join(dir, n), "main"); return join(dir, n); };
    const stale = add("wf_1-1"), young = add("wf_2-1");
    writeFileSync(join(stale, "edit.txt"), "agent work\n");
    mkdirSync(join(stale, "target"));
    writeFileSync(join(stale, "target/CACHEDIR.TAG"), "Signature: 8a477f597d28d172789f06886806bc55\n");
    writeFileSync(join(stale, "target/big.o"), "build output\n");
    writeFileSync(join(dir, "scratch.log"), "x\n");
    for (const p of [stale, join(mirror, "worktrees/wf_1-1/index"), join(mirror, "worktrees/wf_1-1/logs/HEAD"), join(dir, "scratch.log")]) age(p);
    h.coord.live = ["t1"];

    const t2 = h.turn({ thread: "t2", branch: "wd/t2", prompt: "SLEEP:60" });
    await h.call("/start", t2);
    await until(() => [...h.agent.ctx.active.values()].find((a) => a.running), 5000);
    // Stray files go. Linux sees no process working in the worktree; on macOS the running turn could be, so it stays.
    const first = await sweepOrphans(h.agent.ctx);
    expect(first).toContain(`agent worktree ${join(dir, "scratch.log")}`);
    expect(first.includes(`agent worktree ${stale}`)).toBe(existsSync("/proc"));
    await h.call("/stop", { thread: "t2", epoch: 1 });
    await until(() => h.agent.ctx.active.size === 0, 10_000);

    h.coord.live = ["t1", "t2"];
    await sweepOrphans(h.agent.ctx);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(young)).toBe(true);
    expect(sh(mirror, "git", "worktree", "list")).not.toContain("wf_1-1");
    const [ref] = left("wf_1-1");
    expect(sh(mirror, "git", "show", `${ref}:edit.txt`)).toBe("agent work");
    expect(sh(mirror, "git", "ls-tree", "-r", "--name-only", ref!)).not.toContain("target/");
    expect(sh(mirror, "git", "rev-parse", "worktree-wf_1-1")).toBe(sh(mirror, "git", "rev-parse", "main"));   // no commit it did not make
  });

  test("under the disk floor the build caches and scratch of worktrees without a turn go, least recently used first; sources stay", async () => {
    const D = h.cfg.dataDir, t = (thread: string, prompt: string) => h.turn({ thread, branch: `wd/${thread}`, prompt });
    for (const th of ["t2", "t1"]) { await h.call("/start", t(th, "x")); await endOf(th); }
    await until(() => h.agent.ctx.active.size === 0, 5000);
    await h.call("/start", t("t3", "SLEEP:60"));
    await until(() => [...h.agent.ctx.active.values()].find((a) => a.meta.s.thread === "t3" && a.running), 5000);
    for (const th of ["t1", "t2", "t3"]) {
      mkdirSync(join(D, "wt", th, "target"));
      writeFileSync(join(D, "wt", th, "target/CACHEDIR.TAG"), "Signature: 8a477f597d28d172789f06886806bc55\n");
      mkdirSync(join(D, "wt", th, "notcache"));
      writeFileSync(join(D, "wt", th, "notcache/f"), "x\n");
    }
    writeFileSync(join(D, "wt/t1/.wd-tmp/scratch"), "x\n");
    for (const p of [join(D, "wt/t1"), join(D, "turns/t1-1-1")]) age(p, 30);   // t1 last used before t2
    for (const p of [join(D, "wt/t2"), join(D, "turns/t2-1-1")]) age(p, 2);
    expect(await trimCaches(h.agent.ctx, 1)).toEqual([]);   // over the floor: nothing goes
    // Frozen (wd freeze): the build caches go, every .wd-tmp stays; unfrozen, .wd-tmp is emptied too.
    expect(await trimCaches(h.agent.ctx, Number.MAX_SAFE_INTEGER, true)).toEqual(["t1/target/", "t2/target/"]);
    expect(readFileSync(join(D, "wt/t1/.wd-tmp/scratch"), "utf8")).toBe("x\n");
    expect(await trimCaches(h.agent.ctx, Number.MAX_SAFE_INTEGER)).toEqual(["t1/.wd-tmp/", "t2/.wd-tmp/"]);
    for (const th of ["t1", "t2"]) {
      expect(existsSync(join(D, "wt", th, "target"))).toBe(false);
      for (const p of ["README", "notcache/f", ".wd-tmp"]) expect(existsSync(join(D, "wt", th, p))).toBe(true);
    }
    expect(readdirSync(join(D, "wt/t1/.wd-tmp"))).toEqual([]);
    expect(existsSync(join(D, "wt/t3/target/CACHEDIR.TAG"))).toBe(true);   // its turn runs
    await h.call("/stop", { thread: "t3", epoch: 1 });
  });

  test("it runs when the agent starts", async () => {
    await h.call("/start", h.turn({ prompt: "COMMIT" }));
    await endOf();
    await until(() => h.agent.ctx.active.size === 0, 5000);   // its ended marker, written after the report, would make the turn dir young again
    age(join(h.cfg.dataDir, "wt/t1")); age(h.turnDir(h.turn()));
    h.coord.live = [];
    await h.restartAgent();
    await until(() => !existsSync(join(h.cfg.dataDir, "wt/t1")) && !existsSync(h.turnDir(h.turn())), 10_000, "startup sweep");
  });
});
