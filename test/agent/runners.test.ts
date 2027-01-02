import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeArgs, codexArgs, commandRuntime, watchdogSample, readMeta, stopTurn, type TurnMeta } from "../../src/agent/launch";
import { probe, resetCodexCache, resetLoginCache } from "../../src/agent/probe";
import { codexLimit, readOutput } from "../../src/agent/tail";
import type { AgentConfig } from "../../src/agent/config";
import { MESSAGE_MAX, type StartTurn } from "../../src/shared/types";
import { parseCodex } from "../../src/shared/result";
import { harness, sh, until } from "./harness";

setDefaultTimeout(45_000);
let dir: string, codex: string, envFile: string;
let h: Awaited<ReturnType<typeof harness>> | null = null;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "wd-codex-"));
  codex = join(dir, "codex"); envFile = join(dir, "env");
  writeFileSync(codex, `#!/bin/sh\nFAKE_CODEX_DIR=${JSON.stringify(dir)} exec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(import.meta.dir, "../fake-codex.ts"))} "$@"\n`, { mode: 0o755 });
  // CODEX_HOME: no test reads or writes the real ~/.codex
  writeFileSync(envFile, `CODEX_HOME=${join(dir, "home")}\nANTHROPIC_API_KEY=sk-test\nANTHROPIC_BASE_URL=http://x\nCLAUDE_CODE_OAUTH_TOKEN=tok-test\nGH_TOKEN=gh-test\n`);
});
afterEach(async () => { await h?.cleanup(); h = null; rmSync(dir, { recursive: true, force: true }); resetCodexCache(); });

const agent = async (o: Partial<AgentConfig> = {}) => (h = await harness({ codex, envFile, ...o }));
const calls = () => readFileSync(join(dir, "calls.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
async function turn(o: Partial<StartTurn>) {
  const t = h!.turn(o);
  expect((await h!.call("/start", t)).body).toMatchObject({ ok: true });
  return until(() => h!.coord.ends(t.thread).find((e) => e.turn === t.turn), 20_000, "turn end");
}

test("codex takes the prompt with wd's notes, resumes by its session number, and answers with its final message", async () => {
  await agent();
  const end = await turn({ runner: "codex", model: "m1", effort: "high", prompt: "the task" });
  expect(end).toMatchObject({ runner: "codex", kind: "exited", exitCode: 0, result: { isError: false, text: "fake codex done", totalCostUsd: 0 } });
  const sent = h!.coord.lines.get("t1-1-1")!.map((l) => JSON.parse(l));
  const id = sent.find((l) => l.type === "thread.started").thread_id;
  await turn({ runner: "codex", turn: 2, resume: true, sessionId: id, prompt: "go on" });
  const [first, later] = calls();
  expect(first.argv).toEqual(["exec", "--json", "--dangerously-bypass-approvals-and-sandbox", "--skip-git-repo-check", "-m", "m1", "-c", 'model_reasoning_effort="high"', "-"]);
  expect(first.prompt).toStartWith("This session is headless");
  expect(first.prompt).toEndWith("\n\nthe task");
  expect(later.argv.slice(0, 4)).toEqual(["exec", "resume", id, "--json"]);
  expect(later.prompt).toBe("go on");
});

test("a failed codex turn is an error, one that ended without saying has no result, and a limit carries its reset", async () => {
  await agent();
  expect((await turn({ thread: "f", branch: "wd/f", runner: "codex", prompt: "CFAIL" })).result).toMatchObject({ isError: true, text: "stream disconnected" });
  const died = await turn({ thread: "d", branch: "wd/d", runner: "codex", prompt: "DIE" });
  expect([died.result, died.kind, died.usageLimit]).toEqual([null, "exited", undefined]);
  expect((await turn({ thread: "l", branch: "wd/l", runner: "codex", prompt: "CLIMIT" })).usageLimit).toEqual({ resetsAt: expect.any(Number) });
});

test("a codex that lingers after turn.completed is stopped and its answer counts", async () => {
  await agent({ doneQuietSec: 1 });
  expect((await turn({ runner: "codex", prompt: "CLINGER" })).result).toMatchObject({ isError: false, text: "fake codex done" });
  // A review that had to be stopped is no failed one.
  expect((await turn({ thread: "v", branch: "wd/v", runner: "codex", verdict: true, noPush: true, prompt: "VERDICT CLINGER" })).exitCode).toBeNull();
});

test("a runner that failed and left something running ended in time, with its own exit code", async () => {
  await agent();
  // Several: a look at the processes while run.sh exits finds the turn ended already, and then nothing has to be stopped.
  const ends = await Promise.all(["a", "b", "c", "d"].map((x) => turn({ thread: x, branch: `wd/${x}`, runner: "codex", verdict: true, noPush: true, runtimeMaxSec: 6, prompt: "VERDICT CRASH" })));
  expect(ends.map((e) => [e.kind, e.exitCode])).toEqual(ends.map(() => ["exited", 9]));
  // Stopped after its exit, a turn still ended by itself.
  const d = join(dir, "gone"); mkdirSync(d); writeFileSync(join(d, "exit"), "137");
  await stopTurn({ dir: d, mode: "pgroup", pid: null, key: "g-1-1" } as TurnMeta, "finished");
  expect(existsSync(join(d, "reason"))).toBe(false);
});

test("a verdict job gets the schema, and reports the commit it had checked out though it pushes nothing", async () => {
  await agent();
  // a commit that is no branch's tip
  const seed = join(h!.root, "seed"), old = sh(seed, "git", "rev-parse", "HEAD");
  writeFileSync(join(seed, "more"), "x\n"); sh(seed, "git", "add", "more"); sh(seed, "git", "commit", "-qm", "more"); sh(seed, "git", "push", "-q", "origin", "HEAD:main");
  const end = await turn({ runner: "codex", verdict: true, noPush: true, ref: old, prompt: "VERDICT" });
  expect(end.head).toBe(old);
  expect(JSON.parse(end.result!.text!)).toEqual({ verdict: "approve", commit: old, findings: [] });
  expect(calls()[0].schema).toMatchObject({ additionalProperties: false, required: ["verdict", "commit", "findings"] });
  expect(calls()[0].prompt).toContain("A reject needs at least one finding");
  // Its own commits do not change which commit it was asked about.
  expect((await turn({ thread: "m", branch: "wd/m", runner: "codex", verdict: true, noPush: true, ref: old, prompt: "VERDICT MOVES" })).head).toBe(old);
  const args = claudeArgs(h!.turn({ verdict: true }));
  expect(JSON.parse(args[args.indexOf("--json-schema") + 1]!)).toEqual(calls()[0].schema);
  expect(claudeArgs(h!.turn())).not.toContain("--json-schema");
  expect(codexArgs(h!.turn())).not.toContain("--output-schema");
});

test("a command runs in the worktree with nothing on stdin and no agent's keys, and all its output is sent", async () => {
  await agent();
  const prompt = `cat; ls README; echo "keys=[\${ANTHROPIC_API_KEY-}\${ANTHROPIC_BASE_URL-}\${CLAUDE_CODE_OAUTH_TOKEN-}\${GH_TOKEN-}]" >&2; printf '10%%\\r90%%\\r\\n\\n\\xff!\\nno newline'; exit 3`;
  const end = await turn({ runner: "command", prompt, noPush: true });
  expect(end).toMatchObject({ runner: "command", kind: "exited", exitCode: 3, result: { isError: true } });
  expect(end.result!.text).toBe("README\nkeys=[]\n10%\r90%\r\n\n\uFFFD!\nno newline");
  expect(h!.coord.lines.get("t1-1-1")!.map((l) => JSON.parse(l))).toEqual(["README", "keys=[]", "10%", "90%", "\uFFFD!", "no newline"].map((text) => ({ type: "output", text })));
});

test("blank lines anywhere in the output do not keep a command from ending", async () => {
  await agent();
  for (const [thread, prompt] of [["b", "echo; echo hi"], ["c", "echo a; sleep 0.5; echo; echo; echo b"]]) {
    const end = await turn({ thread, branch: `wd/${thread}`, runner: "command", prompt, noPush: true });
    expect(end).toMatchObject({ kind: "exited", exitCode: 0 });
  }
});

test("a command ends with its shell, whatever it left in the background", async () => {
  await agent();
  const end = await turn({ runner: "command", prompt: "sleep 40 & echo hi", noPush: true });
  expect(end).toMatchObject({ kind: "exited", exitCode: 0, result: { isError: false, text: "hi\n" } });
  // Also when its agent was away at the end and is back only after the longest time.
  const t = h!.turn({ thread: "w", branch: "wd/w", runner: "command", prompt: "sleep 40 & sleep 0.3; echo ok", noPush: true, runtimeMaxSec: 2 });
  await h!.call("/start", t);
  await until(() => [...h!.agent.ctx.active.values()].some((a) => a.meta.s.thread === "w" && a.running), 10_000, "running");
  await h!.agent.close(); await Bun.sleep(2200); await h!.restartAgent();
  expect(await until(() => h!.coord.ends("w")[0], 20_000, "turn end")).toMatchObject({ kind: "exited", exitCode: 0 });
});

test("a long output's report has its end and says where the rest is", async () => {
  await agent();
  const passed = await turn({ thread: "p", branch: "wd/p", runner: "command", prompt: "seq 1 5000", noPush: true });
  expect(passed.result!.text).toStartWith("[earlier output cut]\n");   // its file goes with its worktree, at once
  const end = await turn({ runner: "command", prompt: "for i in $(seq 1 5000); do echo line-$i; done; exit 1", noPush: true });
  expect(end.result!.text!.length).toBeLessThanOrEqual(MESSAGE_MAX);
  expect(end.result!.text).toStartWith("[earlier output is in ");
  expect(end.result!.text).toContain("out.jsonl on testhost]");
  expect(end.result!.text).toEndWith("line-5000\n");
});

test("an unknown runner is refused, not run as claude", async () => {
  await agent();
  const r = await h!.call("/start", h!.turn({ runner: "gpt" as any }));
  expect(r.status).toBe(409);
  expect(r.body.error).toContain("unknown runner gpt");
  expect(existsSync(h!.turnDir(h!.turn()))).toBe(false);
});

test("output is cut into pieces without splitting a character; a runaway log is skipped to near its end", () => {
  const f = join(dir, "out"), read = (at: number, final = false) => { const r = readOutput(f, at, final); return { next: r.next, text: r.lines.map((l) => JSON.parse(l.text).text) }; };
  writeFileSync(f, "a" + "é".repeat(800) + "\nhalf");
  const a = read(0);
  expect(a.text.join("")).toBe("a" + "é".repeat(800));
  expect(a.text.length).toBe(2);
  expect(read(a.next)).toEqual({ next: a.next, text: [] });   // the line is still being written
  expect(read(a.next, true).text).toEqual(["half"]);
  writeFileSync(f, "\n\n");
  expect(read(0)).toEqual({ next: 2, text: [""] });
  writeFileSync(f, "x\n".repeat(5 << 20));
  const big = read(0);
  expect(big.text[0]).toContain("bytes of output not sent");
  expect(big.next).toBeGreaterThan(8 << 20);
});

test("only a full window or a reached limit in the session file is a usage limit", () => {
  const sessions = join(dir, "sessions/2026/01/02");
  mkdirSync(sessions, { recursive: true });
  const limits = (rate_limits: object) => writeFileSync(join(sessions, "rollout-x-abc.jsonl"), JSON.stringify({ payload: { rate_limits } }) + "\n");
  limits({ primary: { used_percent: 55, resets_at: 100 }, secondary: null, rate_limit_reached_type: null });
  expect(codexLimit(dir, "abc")).toBeUndefined();
  const soon = Math.floor(Date.now() / 1000) + 600;
  limits({ primary: { used_percent: 100, resets_at: 100 }, secondary: { used_percent: 100, resets_at: soon } });
  expect(codexLimit(dir, "abc")).toEqual({ resetsAt: soon * 1000 });
  limits({ primary: { used_percent: 100, resets_at: 100 }, rate_limit_reached_type: "primary" });   // an earlier turn's, over since
  expect(codexLimit(dir, "abc")).toBeUndefined();
  limits({ primary: { used_percent: 40, resets_at: 100 }, rate_limit_reached_type: "primary" });
  expect(codexLimit(dir, "abc")).toEqual({ resetsAt: null });
  expect(codexLimit(dir, "nope")).toBeUndefined();
  expect(codexLimit(dir, "../*")).toBeUndefined();
});

test("the probe lists what can run here; codex needs a login, and a host without it has no problem", async () => {
  const claude = join(dir, "claude");
  writeFileSync(claude, `#!/bin/sh\n[ "$1" = --version ] && { echo "2.1.0 (Claude Code)"; exit 0; }\necho '{"type":"result","is_error":false,"result":"ok"}'\n`, { mode: 0o755 });
  const cfg = { claude, dataDir: join(dir, "data"), codex, envFile } as AgentConfig;
  const look = async (c = cfg) => { resetLoginCache(); resetCodexCache(); return probe(c, Infinity); };
  try {
    expect(await look()).toMatchObject({ runners: ["claude", "codex", "command"], codexVersion: "0.179.0", codexError: null });
    writeFileSync(join(dir, "nologin"), "");
    const out = await look();
    expect(out).toMatchObject({ runners: ["claude", "command"], codexVersion: "0.179.0" });
    expect(out.codexError).toContain("not logged in");
    const none = await look({ ...cfg, codex: "/no-codex" });
    expect([none.runners, none.problems]).toEqual([["claude", "command"], out.problems]);
  } finally { resetLoginCache(); }
});

test("codex's answer is its final message, never a comment on the way or an earlier turn's", () => {
  const out = (...l: object[]) => parseCodex(l.map((x) => JSON.stringify(x)).join("\n")).result?.text;
  const say = (text: string, phase?: string) => ({ type: "item.completed", item: { type: "agent_message", text, phase } }), done = { type: "turn.completed" };
  expect(out(say("a"), say("b"), done)).toBe("b");
  expect(out(say("looks fine", "commentary"), done)).toBeNull();
  expect(out(say("on it", "commentary"), say("answer"), done)).toBe("answer");
  expect(out(say("draft"), say("on it", "commentary"), done)).toBeNull();
  expect(out(say("old", "final_answer"), { type: "turn.started" }, say("on it", "commentary"), done)).toBeNull();
});

test.skipIf(process.platform !== "linux")("the unit enforces the new total while its agent is down", async () => {
  const a = await agent({ heartbeatSec: 0.2 });
  // Give the child its own process group and make it survive the unit's initial SIGTERM.
  const prompt = `set -m
echo $$ > parent
(trap '' TERM; echo "$BASHPID" > child; exec sleep 40) &
wait`;
  const t = a.turn({ runner: "command", prompt, noPush: true, runtimeMaxSec: 3 });
  const dir = a.turnDir(t), e = { thread: t.thread, epoch: t.epoch, turn: t.turn, maxSec: 5 };
  a.coord.extendReply = [{ ...e, epoch: e.epoch + 1 }, { ...e, turn: e.turn + 1 }, { ...e, maxSec: 1 }];
  await a.call("/start", t);
  await until(() => existsSync(join(dir, "runtime")));
  const meta = readMeta(dir);
  expect(commandRuntime({ ...meta, watchdog: undefined })).toBeUndefined();
  expect(watchdogSample({ ...meta, watchdogStartCs: undefined })).toBeUndefined();
  expect(readFileSync(join(dir, "run.sh"), "utf8")).toContain(`start=${meta.watchdogStartCs}\n`);
  const child = join(meta.wt, "child");
  await until(() => existsSync(child));
  const pids = [join(dir, "pid"), join(meta.wt, "parent"), child].map(file => Number(readFileSync(file, "utf8")));
  const alive = (pid: number) => existsSync(`/proc/${pid}`);
  expect(pids.every(alive)).toBe(true);
  await Bun.sleep(650);
  expect(existsSync(join(dir, "extend"))).toBe(false);
  a.coord.extendReply = [e];
  await until(() => Number(readFileSync(join(dir, "runtime"), "utf8")) === 5, 3000, "watchdog took extension");
  await a.agent.close();
  await Bun.sleep(Math.max(0, meta.startedAt + 3500 - Date.now()));
  expect(pids.every(alive)).toBe(true);
  await until(() => existsSync(join(dir, "reason")), 6500, "unit deadline");
  await until(() => !pids.some(alive), 15_000, "unit and TERM-resistant descendant gone without agent");
  expect(readFileSync(join(dir, "reason"), "utf8").trim()).toBe("timeout");
  await a.restartAgent();
  expect(await until(() => a.coord.ends(t.thread)[0])).toMatchObject({ kind: "timeout", runtime: { maxSec: 5 } });
});

test.skipIf(process.platform !== "linux")("a failed watchdog publication keeps the old limit and retries through a wall-clock jump", async () => {
  const a = await agent({ heartbeatSec: 0.2 });
  const t = a.turn({ runner: "command", prompt: "sleep 5; echo done", noPush: true, runtimeMaxSec: 4 });
  const dir = a.turnDir(t), tmp = join(dir, "runtime.tmp");
  await a.call("/start", t);
  await until(() => existsSync(join(dir, "runtime")));
  mkdirSync(tmp);
  const active = await until(() => [...a.agent.ctx.active.values()][0]);
  active.meta.startedAt -= 3600_000;   // a wall clock an hour ahead of launch
  a.coord.extendReply = [{ thread: t.thread, epoch: t.epoch, turn: t.turn, maxSec: 9 }];
  await until(() => existsSync(join(dir, "extend")), 2500);
  await Bun.sleep(600);
  expect(commandRuntime(active.meta)?.maxSec).toBe(4);
  expect(a.coord.ends(t.thread)).toHaveLength(0);
  rmSync(tmp, { recursive: true });
  await until(() => commandRuntime(active.meta)?.maxSec === 9, 2000);
  expect(await until(() => a.coord.ends(t.thread)[0])).toMatchObject({ kind: "exited", exitCode: 0, runtime: { maxSec: 9 } });
});

test.skipIf(process.platform !== "linux")("an unacknowledged extension never moves the deadline", async () => {
  const a = await agent({ heartbeatSec: 0.2 });
  const t = a.turn({ runner: "command", prompt: "sleep 20", noPush: true, runtimeMaxSec: 3 });
  const dir = a.turnDir(t);
  await a.call("/start", t);
  await until(() => existsSync(join(dir, "runtime")));
  mkdirSync(join(dir, "runtime.tmp"));
  a.coord.extendReply = [{ thread: t.thread, epoch: t.epoch, turn: t.turn, maxSec: 15 }];
  await until(() => existsSync(join(dir, "extend")), 2500);
  const end = await until(() => a.coord.ends(t.thread)[0], 6000);
  expect(end).toMatchObject({ kind: "timeout", runtime: { maxSec: 3 } });
});

// Real units and a real kernel kill. Swap is off for the unit, or its pages would go there first; tail holds a line that never ends.
const HOG = 'echo 0 > "/sys/fs/cgroup$(sed s/^0::// /proc/self/cgroup)/memory.swap.max"; head -c 4G /dev/zero | tail -n 1 > /dev/null';
describe.skipIf(process.platform !== "linux")("out of memory in a unit", () => {
  const run = async (o: Parameters<Awaited<ReturnType<typeof agent>>["turn"]>[0]) => {
    const a = await agent(), t = a.turn({ memoryMaxMb: 400, ...o });
    await a.call("/start", t);
    const end = await until(() => a.coord.ends(t.thread)[0], 40_000, "turn end");
    return { t, end, lines: a.coord.lines.get(`${t.thread}-${t.epoch}-${t.turn}`) ?? [] };
  };
  test("a session outlives the command killed for memory, and its turn ends as usual", async () => {
    const { end, lines } = await run({ prompt: `RUN:${HOG}` });
    expect(lines.join("\n")).toContain("command exited 137");
    expect(end).toMatchObject({ kind: "exited", exitCode: 0, result: { isError: false, text: "fake done (turn 1)" } });
  });
  test("a session that is itself killed ends as oom", async () => {
    expect((await run({ prompt: "HOG" })).end).toMatchObject({ kind: "oom", exitCode: 137, result: null });
  });
  test("a command's turn still ends as oom", async () => {
    expect((await run({ runner: "command", prompt: HOG, noPush: true })).end.kind).toBe("oom");
  });
  test("an agent that stops after the unit is let go, before the turn's end is written, still reports oom", async () => {
    const { t } = await run({ runner: "command", prompt: HOG, noPush: true });
    const dir = h!.turnDir(t);
    await until(() => existsSync(join(dir, "ended")));
    for (const f of ["turnend.json", "ended"]) rmSync(join(dir, f));   // as that agent would have left it
    await h!.restartAgent();
    expect((await until(() => h!.coord.ends(t.thread)[1], 20_000, "second turn end")).kind).toBe("oom");
  });
});
