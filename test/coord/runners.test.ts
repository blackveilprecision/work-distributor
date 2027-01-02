import { hostViews } from "../../src/coord/api";
import { beforeEach, describe, expect, test } from "bun:test";
import { growthRoom, Scheduler } from "../../src/coord/scheduler";
import type { CommandRuntime, StartStamp, TurnEnd } from "../../src/shared/types";
import { checkVerdict } from "../../src/shared/verdict";
import { endings, verdictOf } from "../../src/coord/db";
import { summarize, threadSteps } from "../../src/coord/steps";
import { agrees, type H, harness, hb, ready, submit, turnEnd } from "./helpers";

const RUNNERS = ["claude", "codex", "command"];
const MIN = 60_000;
const stamp = (ms: number) => ms as unknown as StartStamp;
// @ts-expect-error: a deadline worked out from the wall clock must not compile; elapsedMs is the time used
export const wallClockDeadline = (r: CommandRuntime) => Date.now() >= r.startedAt + r.maxSec * 1000;
const NEW = { runners: RUNNERS, turns: [] };   // an agent of today: turns lets it take once jobs
let h: H;
beforeEach(() => { h = harness(); });

const job = (o: Record<string, unknown> = {}) => submit(h, { repo: "o/rs", ...o });
const command = (o: Record<string, unknown> = {}) => {
  const { memory, ...rest } = { memory: "8G" as string | undefined, ...o };
  const req = { caller: "orch:x", repo: "o/rs", runner: "command" as const, prompt: "make check", ...rest };
  return memory && !memory.startsWith("auto")
    ? h.sched.submit({ ...req, memoryOverride: memory, memoryReason: "test cap", ...(Array.isArray(o.requires) ? { once: true, tag: "test" } : {}) }, true).id
    : h.sched.submit({ ...req, memory }).id;
};
const body = (id: string) => h.agent.started.findLast((s) => s.b.thread === id)!.b;
const report = () => h.reports.pending("orch:x").at(-1)!;
const thread = (id: string) => h.db.thread(id)!;
const events = (id: string, lines: string[], offset = 0) => h.sched.onEvents({ host: "a", thread: id, epoch: thread(id).epoch, turn: thread(id).turns, offset, lines, nextOffset: offset + 10 });
const end = (id: string, o: Partial<TurnEnd> = {}) => h.sched.onTurnEnd(turnEnd("a", id, thread(id).epoch, thread(id).turns, { runner: thread(id).runner as TurnEnd["runner"] ?? "claude", ...o }));
const answer = (text: string | null, isError = false) => ({ isError, text, totalCostUsd: 0, durationMs: 1 });

test("submit refuses what a runner cannot do", () => {
  for (const [o, why] of [
    [{ runner: "gpt" }, "runner is one of"],
    [{ runner: "pi", verdict: true }, "verdict is for"],
    [{ runner: "command", memory: "1G", verdict: true }, "verdict is for"],
    [{ runner: "command", memory: "auto:" }, "Omit --memory"],
    [{ runner: "command", memory: "16" }, "Omit --memory"],
    [{ runner: "command", maxTime: "2 hours" }, "maxTime is"],
    [{ runner: "command", memory: "1G", model: "opus" }, "takes no model"],
    [{ runner: "command", memory: "1G", billing: "api" }, "api billing"],
    [{ runner: "codex", billing: "api" }, "session only"],
    [{ memory: "1G" }, "for --runner command"],
    [{ maxTime: "1h" }, "for --runner command"],
  ] as const) expect(() => job(o)).toThrow(why);
  expect(() => h.sched.setBilling(job({ runner: "codex" }), "api")).toThrow("no api billing");
});

test("a codex or command job goes only to an agent that lists the runner", async () => {
  const x = job({ runner: "codex" }), c = command(), v = job({ verdict: true });
  await ready(h, ["a"]);   // an older agent lists none
  expect(h.agent.started).toEqual([]);
  expect(h.sched.queue([]).queued.map((q) => q.waiting)).toEqual(["a: no codex runner here", "a: no command runner here", "a: agent too old for a verdict job"]);
  h.sched.onHeartbeat(hb("b", NEW));
  await agrees(h);
  expect(h.agent.started.map((s) => s.host)).toEqual(["b", "b", "b"]);
  expect([body(x).runner, body(c).runner, body(v).runner, body(v).verdict]).toEqual(["codex", "command", undefined, true]);
});

test("no release that would run these jobs as claude gets one", async () => {
  const c = command(), v = job({ verdict: true, requires: ["a"] }), plain = job();
  for (const id of [c, v]) expect(JSON.parse(thread(id).requires)).toContain("wd>=0.4.90");   // a label no host has: an older coordinator leaves them queued
  expect(JSON.parse(thread(plain).requires)).toEqual([]);
  await ready(h, ["a"], NEW);
  expect([thread(c).state, thread(v).state]).toEqual(["running", "running"]);
  h.db.setMeta("prev:a", "0.4.89");
  expect(() => h.sched.update("a", true)).toThrow(c);
  end(c); end(v, { exitCode: 1, result: null });
  h.sched.update("a", true);
  const late = command();
  h.sched.onHeartbeat(hb("a", NEW));
  await h.sched.tick(); await h.sched.idle();
  expect(h.sched.queue([]).queued.find((q) => q.id === late)!.waiting).toBe("a: going back to 0.4.89");
});

test("a host without a claude login still takes codex and command jobs", async () => {
  const c = job({ runner: "codex" }), k = job();
  await ready(h, ["a"], { loginOk: false, runners: ["codex", "command"], turns: [] });
  expect(h.db.host("a")!.state).toBe("ok");
  expect(h.agent.started.map((s) => s.b.thread)).toEqual([c]);
  expect(thread(k).state).toBe("queued");
});

test("a command is run once, unpushed, capped and stopped only by its longest time", async () => {
  const c = command({ maxTime: "2h" });
  expect(thread(c)).toMatchObject({ once: 1, no_push: 1, hold_mem: null, mem_mb: 8192, max_sec: 7200 });
  await ready(h, ["a"], NEW);
  expect(body(c)).toMatchObject({ memoryMaxMb: 8192, runtimeMaxSec: 7200, noPush: true, prompt: "make check" });
  expect(body(c).stallSec).toBeUndefined();
  h.advance(3 * 3600_000);
  h.sched.onHeartbeat(hb("a", { ...NEW, units: [{ thread: c, epoch: 1, turn: 1, running: true, cpuMs: 0, memPeakMb: 100 }] }));
  await h.sched.tick(); await h.sched.idle();
  expect(h.agent.stopped).toEqual([]);
});

test("a command starts only when its longest time ends before the off window", async () => {
  h.db.setMeta("schedule:a", JSON.stringify({ off: "05:00-06:00", tz: "UTC", marginMin: 60 }));   // 193 min from now
  const long = command({ maxTime: "190m" }), short = command({ maxTime: "1h" }), agent = job();
  await ready(h, ["a"], NEW);
  expect(h.agent.started.map((s) => s.b.thread).sort()).toEqual([short, agent].sort());
  expect(h.sched.queue([]).queued.find((q) => q.id === long)!.waiting).toContain("off 05:00-06:00");
});

test("a command's memory is what was asked and counts in no agent's estimate", async () => {
  const c = command();
  await ready(h, ["a"], NEW);
  end(c, { memPeakMb: 7000 });
  expect(h.sched.estimate({ repo: "o/rs", size: null }).mb).toBe(h.sched.estimate({ repo: "o/app", size: null }).mb);
  expect(h.sched.estimate(thread(command({ memory: "512M" }))).mb).toBe(512);
});

test("a turn's recorded peak keeps what was reported before an agent restart", async () => {
  const c = command();
  await ready(h, ["a"], NEW);
  h.sched.onHeartbeat(hb("a", { ...NEW, units: [{ thread: c, epoch: 1, turn: 1, running: true, cpuMs: 0, memPeakMb: 7000 }] }));
  end(c, { memPeakMb: 200 });
  expect(h.db.turn(c, 1)!.mem_peak).toBe(7000);
});

test("a command ends by its exit code, which the record and the report carry", async () => {
  const ok = command({ memory: "1G" }), bad = command({ memory: "1G" });
  await ready(h, ["a"], NEW);
  end(ok, { result: answer("all passed") });
  expect([thread(ok).state, report().exitCode, report().message]).toEqual(["done", 0, "all passed"]);
  end(bad, { exitCode: 3, result: answer("2 failed", true) });
  expect([thread(bad).state, thread(bad).reason, report().exitCode]).toEqual(["failed", "exit 3", 3]);
  expect(endings(h.db, bad)[0]).toMatchObject({ exitCode: 3, error: "exit 3", runner: "command" });
  const slow = command({ memory: "1G" });
  h.sched.onHeartbeat(hb("a", NEW)); await h.sched.tick();
  end(slow, { kind: "timeout", exitCode: null, result: answer("", true) });
  expect(endings(h.db, slow)[0]!.error).toStartWith("cap: runtime limit");
});

test("a turn that ran as another runner is thrown away", async () => {
  const x = job({ runner: "codex", verdict: true });
  await ready(h, ["a"], NEW);
  end(x, { runner: "claude", result: answer(JSON.stringify({ verdict: "approve", commit: "abc123", findings: [] })) });
  expect(thread(x)).toMatchObject({ state: "failed", reason: "ran as claude, not codex", last_message: null });
  expect(report().message).toBeNull();
  expect(verdictOf(h.db, x)).toBeUndefined();
});

describe("a verdict", () => {
  const approve = { verdict: "approve", commit: "abc123", findings: [] };
  const reject = { verdict: "reject", commit: "abc123", findings: [{ file: "a.ts", case: "an empty list crashes", decision: null }] };
  const run = async (result: string, o: Partial<TurnEnd> = {}) => {
    const x = job({ verdict: true });
    await ready(h, ["a"], NEW);
    end(x, { result: answer(result), ...o });
    return x;
  };

  test("is stored and reported, and the job is done whether it approves or rejects", async () => {
    for (const v of [approve, reject]) {
      const x = await run(JSON.stringify(v));
      expect([thread(x).state, report().verdict, verdictOf(h.db, x)]).toEqual(["done", v as any, v as any]);
    }
  });

  test("that is not valid fails the job and keeps the text", async () => {
    for (const [text, why] of [
      ["looks fine", "not JSON"],
      [JSON.stringify({ ...approve, extra: 1 }), "shape"],
      [JSON.stringify({ ...approve, commit: "def456" }), "not abc123"],
      [JSON.stringify({ ...reject, findings: [] }), "a reject without"],
      [JSON.stringify({ ...reject, findings: [{ file: "a.ts", case: " ", decision: null }] }), "a reject without"],
    ] as const) {
      const x = await run(text);
      expect(thread(x).state).toBe("failed");
      expect(thread(x).reason).toStartWith("no valid verdict: ");
      expect(thread(x).reason).toContain(why);
      expect([report().message, report().verdict]).toEqual([text, undefined]);
    }
    expect(checkVerdict(JSON.stringify(approve), null)).toContain("no commit");
  });

  test("from a runner that ended with an error does not count", async () => {
    const x = await run(JSON.stringify(approve), { exitCode: 1 });
    expect([thread(x).state, thread(x).reason, report().verdict]).toEqual(["failed", "no valid verdict: claude ended with exit 1", undefined]);
    expect(thread(await run(JSON.stringify(approve), { exitCode: null })).state).toBe("done");   // stopped by its agent, after the answer
  });

  test("from a failed turn does not count", async () => {
    const x = await run("", { result: answer(JSON.stringify(approve), true) });
    expect([thread(x).state, verdictOf(h.db, x), report().verdict]).toEqual(["failed", undefined, undefined]);
  });
});

test("codex's session number is saved as it arrives; a turn that died without one starts anew with the task", async () => {
  const x = job({ runner: "codex", prompt: "the task" }), y = job({ runner: "codex", prompt: "the task" });
  await ready(h, ["a"], NEW);
  expect([body(x).resume, body(x).account]).toEqual([false, undefined]);
  events(x, ['{"type":"thread.started","thread_id":"01a2-abc"}']);
  expect(thread(x).session_id).toBe("01a2-abc");
  expect(events(y, ['{"type":"thread.started","thread_id":"cut-off"'])).toEqual({ committed: 10 });
  for (const id of [x, y]) end(id, { exitCode: 1, result: null });
  await h.sched.send(x, "go on"); await h.sched.send(y, "go on");
  h.sched.onHeartbeat(hb("a", NEW));
  await h.sched.tick(); await h.sched.idle();
  expect(body(x)).toMatchObject({ resume: true, sessionId: "01a2-abc", prompt: "go on" });
  expect(body(y)).toMatchObject({ resume: false, prompt: "the task\n\ngo on" });
});

test("a send to a running codex turn waits for its end", async () => {
  h.agent.takes = true;
  const x = job({ runner: "codex" });
  await ready(h, ["a"], NEW);
  expect((await h.sched.send(x, "more")).state).toBe("queued");
  expect(h.agent.delivered).toEqual([]);
});

describe("a codex usage limit", () => {
  const limited = async (o: Partial<TurnEnd> = {}) => {
    const x = job({ runner: "codex" });
    h.sched.onHeartbeat(hb("a", NEW));
    await h.sched.tick(); await h.sched.idle();
    end(x, { exitCode: 1, result: answer("You've hit your usage limit.", true), ...o });
    return x;
  };
  const held = () => (h.sched.holdOf("@codex") - h.clock.t) / MIN;

  test("holds every host's codex jobs, and only those, until the reset", async () => {
    const x = await limited({ usageLimit: { resetsAt: h.clock.t + 90 * MIN } });
    expect(thread(x).reason).toContain("the hosts' Codex login hit its usage limit");
    expect(report().usageLimit).toMatchObject({ account: null, resetsAt: h.clock.t + 90 * MIN });
    const next = job({ runner: "codex" }), other = job();
    await ready(h, ["a", "b"], NEW);
    expect(thread(other).state).toBe("running");
    expect(h.sched.queue([]).queued.find((q) => q.id === next)!.waiting).toContain("usage-limit hold: Codex login until");
    h.advance(91 * MIN);
    await ready(h, ["a", "b"], NEW);
    expect(thread(next).state).toBe("running");
  });

  test("met by one turn stops the starts still to come in the same round", async () => {
    const x = job({ runner: "codex" });
    await ready(h, ["a"], NEW);
    job({ runner: "codex" }); const last = job({ runner: "codex" });
    h.sched.onHeartbeat(hb("a", NEW)); h.sched.onHeartbeat(hb("b", NEW));
    const start = h.agent.start.bind(h.agent);
    h.agent.start = async (host, b) => { if (thread(x).state === "running") end(x, { exitCode: 1, result: answer("You've hit your usage limit.", true) }); return start(host, b); };
    await h.sched.tick();
    expect(thread(last).state).toBe("queued");
  });

  test("without a reset time backs off 15, 30, then 60 min until a turn succeeds", async () => {
    for (const want of [15, 30, 60, 60]) {
      await limited();
      expect(held()).toBe(want);
      h.advance((want + 1) * MIN);
    }
    await limited({ exitCode: 0, result: answer("fine") });
    await limited();
    expect(held()).toBe(15);
  });

  test("counts also when the turn ended without a result and only the session file says so", async () => {
    const x = await limited({ result: null, usageLimit: { resetsAt: null } });
    expect(held()).toBe(15);
    expect(thread(x).reason).toContain("usage limit");
  });
});

test("a command's stored output is bounded to its newest part", async () => {
  const c = command();
  await ready(h, ["a"], NEW);
  const line = (i: number) => JSON.stringify({ type: "output", text: `${i} ${"x".repeat(1000)}` });
  for (let b = 0; b < 30; b++) events(c, Array.from({ length: 100 }, (_, i) => line(b * 100 + i)), b * 10);
  const { n, size } = h.db.get<{ n: number; size: number }>("SELECT COUNT(*) n, SUM(LENGTH(line)) size FROM events WHERE thread=?", c)!;
  expect(size).toBeLessThan(2.5 * (1 << 20));
  expect(n).toBeGreaterThan(5);
  expect(threadSteps(h.db, c, { n: 1 })!.steps[0]!.text).toStartWith("2999 ");
});

test("steps read codex's items and a command's output", () => {
  const of = (o: unknown) => summarize(JSON.stringify(o));
  expect(of({ type: "output", text: "42 pass" })).toEqual(["42 pass"]);
  expect(of({ type: "output", text: "" })).toEqual([]);
  expect(of({ type: "item.started", item: { type: "command_execution", command: "ls -la" } })).toEqual(["Bash: ls -la"]);
  expect(of({ type: "item.completed", item: { type: "command_execution", command: "ls", aggregated_output: "no such file", exit_code: 2 } })).toEqual(["↳ exit 2: no such file"]);
  expect(of({ type: "item.completed", item: { type: "agent_message", text: "reading" } })).toEqual(["reading"]);
  expect(of({ type: "item.started", item: { type: "tool_call", tool: "exec" } })).toEqual(["tool: exec"]);
  expect(of({ type: "turn.failed", error: { message: "boom" } })).toEqual(["done (error): boom"]);
  expect(summarize('{"type":"item.started","item":{"id":"i","type":"command_execution","command":"cat <<EOF')).toEqual(["Bash: cat <<EOF"]);
});

test("a claude usage-limit hold keeps no command waiting", async () => {
  h.db.setMeta("hold_until", String(h.clock.t + 60 * MIN));
  const c = command(), agent = job();
  await ready(h, ["a"], NEW);
  expect([thread(c).state, body(c).account, thread(agent).state]).toEqual(["running", undefined, "queued"]);
});

test("a live extension waits for its watchdog and survives coordinator replacement", async () => {
  const id = command({ maxTime: "1h" }), startedAt = stamp(h.clock.t);
  const extend = (total: string) => h.sched.extend(id, total);
  expect(() => extend("2h")).toThrow("running command");
  await ready(h, ["a"], NEW);
  const unit = { thread: id, epoch: 1, turn: 1, running: true, cpuMs: 0, memPeakMb: 1 };
  const beat = (maxSec = 3600, changes = {}) => h.sched.onHeartbeat(hb("a", { ...NEW, turns: [`${id}-1-1`], units: [{ ...unit, extendable: { maxSec, startedAt, elapsedMs: h.clock.t - Number(startedAt) }, ...changes }] }));
  h.sched.onHeartbeat(hb("a", { ...NEW, units: [unit] }));
  expect(() => extend("2h")).toThrow("older jobs and macOS jobs have fixed limits");
  h.sched.onHeartbeat(hb("a", { ...NEW, os: "darwin", units: [{ ...unit, extendable: { elapsedMs: 0, startedAt, maxSec: 3600 } }] }));
  expect(() => extend("2h")).toThrow("Linux");
  beat();
  for (const invalid of ["0s", "2", "169h", "-1h", "9".repeat(500) + "m"]) expect(() => extend(invalid)).toThrow("maxTime");
  expect(() => extend("10m")).toThrow("shorten");
  h.db.setMeta("schedule:a", JSON.stringify({ off: "05:00-06:00", tz: "UTC", marginMin: 60 }));
  expect(() => extend("190m")).toThrow("off");
  h.advance(10 * MIN);
  beat();
  const pending = extend("185m");
  expect(pending).toEqual({ startedAt, elapsedMs: 10 * MIN, maxSec: 3600, requestedSec: 11100, pending: true });
  expect(extend("185m")).toEqual(pending);
  expect(() => extend("2h")).toThrow("shorten");
  h.sched = new Scheduler(h.db, h.cfg, h.agent, h.reports, () => h.clock.t);
  expect(beat().extend).toEqual([{ thread: id, epoch: 1, turn: 1, maxSec: 11100 }]);
  for (const change of [{ epoch: 2 }, { turn: 2 }, { running: false }]) expect(beat(11100, change).extend).toBeUndefined();
  beat(12000);
  expect(h.sched.runtime(thread(id))).toMatchObject({ pending: true, maxSec: 3600 });
  expect(beat(11100).extend).toBeUndefined();
  expect(extend("185m")).toEqual({ ...pending, maxSec: 11100, pending: false });
  expect(h.agent.started).toHaveLength(1);
  end(id);
  expect(() => extend("4h")).toThrow("running command");
});

test("cancellation fences a pending command extension", async () => {
  const id = command({ maxTime: "30s" }), startedAt = stamp(h.clock.t);
  await ready(h, ["a"], NEW);
  const beat = (maxSec: number) => h.sched.onHeartbeat(hb("a", { ...NEW, units: [{ thread: id, epoch: 1, turn: 1, running: true, cpuMs: 0, memPeakMb: 1, extendable: { elapsedMs: 0, startedAt, maxSec } }] }));
  beat(30);
  h.sched.extend(id, "1m");
  await h.sched.cancel(id);
  expect(beat(60).stop).toContainEqual({ thread: id, epoch: 1 });
  expect(h.sched.runtime(thread(id))).toMatchObject({ maxSec: 30, pending: false });
  expect(() => h.sched.extend(id, "2m")).toThrow("running command");
});

test("only the matching command end can confirm an extension between heartbeats", async () => {
  const id = command({ maxTime: "30s" }), other = job(), startedAt = stamp(h.clock.t);
  await ready(h, ["a"], NEW);
  expect(() => h.sched.extend(other, "6h")).toThrow("running command");
  const live = { thread: id, epoch: 1, turn: 1, running: true, cpuMs: 0, memPeakMb: 1, extendable: { elapsedMs: 0, startedAt, maxSec: 30 } };
  h.sched.onHeartbeat(hb("a", { ...NEW, units: [live] }));
  const pending = h.sched.extend(id, "1m");
  expect(() => h.sched.extend(id, "2m")).toThrow("pending");
  const runtime = { startedAt, maxSec: 60 };
  expect(h.sched.onTurnEnd(turnEnd("b", id, 1, 1, { runner: "command", runtime }))).toBe(false);
  expect(h.sched.runtime(thread(id))).toEqual(pending);
  end(id, { runtime });
  expect(h.sched.runtime(thread(id))).toEqual({ ...pending, elapsedMs: undefined, pending: false, maxSec: 60 });
  expect(h.sched.onHeartbeat(hb("a", { ...NEW, units: [live] })).extend).toBeUndefined();
  expect(thread(id).state).toBe("done");
});

test("updates wait through pending and confirmed extensions, including rollback to 0.4.90", async () => {
  const id = command({ maxTime: "30s" }), startedAt = stamp(h.clock.t);
  await ready(h, ["a"], NEW);
  const beat = (maxSec?: number) => h.sched.onHeartbeat(hb("a", { ...NEW, units: maxSec ? [
    { thread: id, epoch: 1, turn: 1, running: true, cpuMs: 0, memPeakMb: 1, extendable: { elapsedMs: 0, startedAt, maxSec } },
  ] : [] }));
  h.db.setMeta("prev:a", "0.4.90");
  h.sched.update("a", true);
  expect(beat(30).update).toBeUndefined();
  h.sched.extend(id, "60s");
  expect(beat(30).version).toBeUndefined();
  expect(beat(60).update).toBeUndefined();
  expect(beat().update).toBeUndefined();
  end(id);
  expect(beat().update).toBe("0.4.90");
});

test("an update to a release that knows command watchdogs does not wait for running commands", async () => {
  const id = command({ maxTime: "30s" }), startedAt = stamp(h.clock.t);
  await ready(h, ["a"], NEW);
  h.db.setMeta("prev:a", "0.4.91");
  h.sched.update("a", true);
  const units = [{ thread: id, epoch: 1, turn: 1, running: true, cpuMs: 0, memPeakMb: 1, extendable: { elapsedMs: 0, startedAt, maxSec: 30 } }];
  expect(h.sched.onHeartbeat(hb("a", { ...NEW, units })).update).toBe("0.4.91");
});

test("extensions respect actual time to shutdown across spring forward and whole days", async () => {
  h.clock.t = Date.parse("2026-03-08T06:30:00Z");
  const id = command({ maxTime: "10m" });
  h.db.setMeta("schedule:a", JSON.stringify({ off: "03:00-07:00", tz: "America/New_York", marginMin: 0 }));
  await ready(h, ["a"], NEW);
  h.sched.onHeartbeat(hb("a", { ...NEW, units: [{ thread: id, epoch: 1, turn: 1, running: true, cpuMs: 0, memPeakMb: 1, extendable: { elapsedMs: 0, startedAt: stamp(h.clock.t), maxSec: 600 } }] }));
  for (const total of ["45m", "24h", "49h"]) expect(() => h.sched.extend(id, total)).toThrow("in 30 min");
  expect(h.sched.extend(id, "20m").pending).toBe(true);
});

test("clock skew cannot fit an unsafe extension before shutdown at request or dispatch", async () => {
  h.clock.t = Date.parse("2026-05-01T12:00:00Z");
  const id = command({ maxTime: "20m" }), startedAt = stamp(h.clock.t - 10 * MIN);
  await ready(h, ["a"], NEW);
  const beat = (elapsedMs: number) => h.sched.onHeartbeat(hb("a", { ...NEW, turns: [`${id}-1-1`], units: [
    { thread: id, epoch: 1, turn: 1, running: true, cpuMs: 0, memPeakMb: 1, extendable: { startedAt, maxSec: 1200, elapsedMs } },
  ] }));
  const schedule = (off: string) => h.db.setMeta("schedule:a", JSON.stringify({ off, tz: "UTC", marginMin: 0 }));
  beat(1000);
  schedule("12:30-13:00");
  expect(() => h.sched.extend(id, "35m")).toThrow("in 30 min");
  schedule("12:45-13:00");
  expect(h.sched.extend(id, "35m")).toMatchObject({ elapsedMs: 1000, pending: true });
  schedule("12:30-13:00");
  expect(beat(2000).extend).toBeUndefined();
  schedule("12:45-13:00");
  expect(beat(3000).extend).toHaveLength(1);
});

test("only watchdog elapsed time gates deadline checks and retries", async () => {
  const id = command({ maxTime: "60s" }), startedAt = stamp(h.clock.t - 10 * MIN);
  await ready(h, ["a"], NEW);
  const beat = (elapsedMs: number) => h.sched.onHeartbeat(hb("a", { ...NEW, units: [
    { thread: id, epoch: 1, turn: 1, running: true, cpuMs: 0, memPeakMb: 1, extendable: { startedAt, maxSec: 60, elapsedMs } },
  ] }));
  for (const bad of [NaN, -1, 1.5]) {
    beat(bad);
    expect(() => h.sched.extend(id, "2m")).toThrow("watchdog");
  }
  beat(1000);
  expect(h.sched.extend(id, "2m")).toMatchObject({ elapsedMs: 1000, pending: true });
  expect(beat(2000).extend).toHaveLength(1);
  h.advance(9000);
  expect(beat(11000).extend).toHaveLength(1);
  expect(beat(NaN).extend).toBeUndefined();
  expect(beat(60000).extend).toBeUndefined();
});

function sample(peak: number, memory = "16G", kind = "exited", prompt = "make check") {
  const id = command({memory, prompt});
  h.advance(1000);
  h.db.run("UPDATE threads SET state=? WHERE id=?", kind === "exited" ? "done" : "failed", id);
  h.db.run("INSERT INTO turns(thread,n,epoch,host,started,ended,kind,mem_peak,exit_code,is_error) VALUES(?,1,1,'a',?,?,?,?,?,0)",
    id, h.clock.t-100, h.clock.t, kind, peak, kind === "exited" ? 0 : 1);
  return id;
}

test("learned command fits where a fixed cap waits, leaving that cap untouched", async () => {
  for (const mb of [5990,6100,6010,6000,6080]) sample(mb);
  sample(20000, "32G", "exited", "make other");
  const auto = command({memory:undefined}), fixed = command({memory:"16G"});
  expect(thread(auto).mem_mb).toBe(7625);
  await ready(h, ["a"], {...NEW, memAvailMb:10500});
  expect(h.db.turn(auto,1)!.est_mb).toBe(7625);
  expect(body(auto).memoryMaxMb).toBe(8192);   // a run that misses the cache still has room
  expect(thread(fixed)).toMatchObject({state:"queued", mem_mb:16384});
  expect(thread(command({memory:"auto",prompt:"make other"})).mem_mb).toBe(25000);
  expect(thread(command({memory:"auto",size:"heavy"})).mem_mb).toBe(16384);
});

test("named history is isolated, rejects early failures, ages outliers and guards against recent OOM", () => {
  for (let i=0; i<5; i++) sample(500, "auto:build", "timeout");
  expect(thread(command({memory:"auto:build"})).mem_mb).toBe(8192);
  for (let i=0; i<10; i++) sample(i ? 2400 : 7000, "auto:build", "exited", "build "+i);
  expect(thread(command({memory:"auto:build"})).mem_mb).toBe(3000);
  expect(thread(command({memory:"auto:test"})).mem_mb).toBe(4096);   // from the repo's runs, not the profile's 3000
  expect(thread(command({memory:"auto"})).mem_mb).toBe(4096);
  sample(3200, "auto:build", "oom");
  expect(thread(command({memory:"auto:build"})).mem_mb).toBe(4000);
  for (let i=0; i<5; i++) sample(2400, "auto:build");
  expect(thread(command({memory:"auto:build"})).mem_mb).toBe(3000);
});

const startOf = (o: Record<string, unknown> = {}) => h.sched.estimate(thread(command({memory:"auto",prompt:"make new",...o})));
const peaksOf = (...peaks: number[]) => peaks.forEach((mb,i) => sample(mb,"32G","exited","make old"+i));

test("a command with no run of its own starts from the repo's recent runs, between 4096 and 8192 MB", () => {
  peaksOf(3000,3000,3000,4000);
  expect(startOf()).toMatchObject({mb:8192,memorySource:"cold",memorySamples:0});   // four runs are too few
  peaksOf(4000);
  expect(startOf()).toMatchObject({mb:6000,memorySource:"repo",memorySamples:5});
  expect(startOf({memory:"auto:new"})).toMatchObject({mb:6000,memorySource:"repo"});
  expect(startOf({size:"heavy"})).toMatchObject({mb:16384,memorySource:"cold"});
  expect(startOf({repo:"o/app"})).toMatchObject({mb:8192,memorySource:"cold"});
  peaksOf(20000);
  expect(startOf().mb).toBe(8192);
  peaksOf(...Array(20).fill(500));   // only the last 20 count
  expect(startOf()).toMatchObject({mb:4096,memorySamples:20});
  sample(2000,"8G","exited","make new");
  expect(startOf()).toMatchObject({mb:2500,memorySource:"recipe",memorySamples:1});
});

test("a command killed for memory does not start from the repo's runs, nor does one with a burst", () => {
  peaksOf(...Array(6).fill(1000));
  sample(5000,"8G","oom","make new");
  expect(startOf()).toMatchObject({mb:8192,memorySource:"cold+oom"});
  h.advance(7*3600_000);
  expect(startOf().mb).toBe(8192);   // killed below the cold minimum: still counts
  // Killed under a profile, then submitted without it, with enough small runs since to push the kill out of the repo's last 20.
  sample(5000,"auto:build","oom","make other");
  peaksOf(...Array(20).fill(1000));
  expect(startOf({prompt:"make other"})).toMatchObject({mb:8192,memorySource:"cold"});
  const burst = command({memory:"auto",prompt:"make burst",memoryBurst:"1G"});
  expect(thread(burst).mem_mb).toBe(8192);
  expect(h.sched.estimate(thread(burst)).mb).toBe(8192);
  expect(startOf({prompt:"make burst"}).mb).toBe(4096);
});

test("a command started from the repo's runs keeps the 8192 MB cap, and is charged all of it once it outgrows its charge", async () => {
  peaksOf(...Array(5).fill(1000));
  const jobs = ["a","b","c"].map(x => command({memory:"auto",prompt:"make new "+x}));
  // Two charges, the room for one to grow and the reserve: two start where one did, and the third waits.
  await ready(h, ["a"], {...NEW,memAvailMb:2*4096 + 4096 + 2048});
  expect(jobs.map(id => thread(id).state)).toEqual(["running","running","queued"]);
  expect(jobs.slice(0,2).map(id => [h.db.turn(id,1)!.est_mb, body(id).memoryMaxMb])).toEqual([[4096,8192],[4096,8192]]);
  expect(charge(20000,jobs.slice(0,2),[4000,4097])).toEqual({mb:[4096,8192],growth:4096});
});

test("a host that cannot give a cold command its 8192 MB cap takes none, and is not held for one", async () => {
  peaksOf(...Array(5).fill(1000));
  const id = command({memory:"auto",prompt:"make new"});
  await ready(h, ["a"], {...NEW,memAvailMb:8192 + 2048 - 1});
  const q = h.sched.queue([]).queued[0]!;
  expect(q.waiting).toBe("a: memory 10239 MB free, needs 4096+2048+4096 as room to grow");
  expect(q.holds ?? null).toBeNull();
  h.sched.onHeartbeat(hb("a",{...NEW,memAvailMb:8192 + 2048}));
  await agrees(h);
  expect(body(id).memoryMaxMb).toBe(8192);
});

test("a near-ceiling OOM leaves a place for the next agent and expires without a successful retry", async () => {
  const id = job({size:"heavy"});
  await ready(h, ["a"], {...NEW, memAvailMb:32000});
  end(id, {memPeakMb:12000});
  const next = job({size:"heavy"});
  await agrees(h);
  expect(body(next).memoryMaxMb).toBe(29491);
  end(next, {kind:"oom", result:null, memPeakMb:300});
  const retry = job({size:"heavy"});
  await agrees(h);
  expect(h.db.turn(retry, 1)!.est_mb).toBe(29491);
  h.advance(6 * 3600_000);
  expect(h.sched.estimate(thread(retry)).mb).toBe(15000);
});

test("successful command turn ends train auto and failed exits do not", async () => {
  await ready(h, ["a"], {...NEW, memAvailMb:32000});
  for (const code of [0, 0, 0, 0, 0, 1]) {
    const id = command();
    await agrees(h);
    end(id, {exitCode:code, result:answer("output", !!code), memPeakMb:code ? 8000 : 2400});
  }
  expect(thread(command({memory:"auto"})).mem_mb).toBe(3000);
});

test("trim padding to idle capacity while preserving the observed requirement", async () => {
  await ready(h, ["a"], {...NEW, memAvailMb:30500});
  const id = job({size:"heavy"});
  await agrees(h);
  end(id, {memPeakMb:24000});
  sample(24000, "26G");
  const auto = command({memory:"auto"});
  expect(thread(auto).mem_mb).toBe(30000);
  expect(h.sched.estimate(thread(id)).mb).toBe(30000);
  h.sched.onHeartbeat(hb("a", {...NEW, memAvailMb:30400}));
  await agrees(h);
  expect(body(auto).memoryMaxMb).toBe(28352);
});

test("heavy agent can still start after an OOM near a small host's ceiling", async () => {
  const beat = hb("a", {...NEW, memAvailMb:14500});
  beat.probe.memTotalMb = 16384;
  h.sched.onHeartbeat(beat);
  const first = job({size:"heavy"});
  await agrees(h);
  expect(body(first).memoryMaxMb).toBe(14746);
  end(first, {kind:"oom", result:null, memPeakMb:100});
  const next = job({size:"heavy"});
  await agrees(h);
  expect(body(next).memoryMaxMb).toBe(14746);
  expect(h.db.turn(next,1)!.est_mb).toBe(12452);
});

test("a large host's history does not lock a follow-up out of its smaller host", async () => {
  const small = hb("a", {...NEW, memAvailMb:14500});
  small.probe.memTotalMb = 16384;
  h.sched.onHeartbeat(small);
  const id = job({size:"heavy", requires:["a"]});
  await agrees(h);
  end(id, {memPeakMb:100});
  const large = job({size:"heavy", requires:["b"]});
  await ready(h, ["b"], {...NEW, memAvailMb:30500});
  h.sched.onTurnEnd(turnEnd("b", large, 1, 1, {memPeakMb:12000}));
  await h.sched.send(id, "continue");
  await agrees(h);
  expect(h.db.turn(id,2)).toMatchObject({host:"a",est_mb:12452});
});

test("optional padding preserves the hold behind a partly used reservation", async () => {
  sample(24000, "26G");
  const running = job();
  await ready(h, ["a"], {...NEW, memAvailMb:30500});
  const units = [{thread:running, epoch:1, turn:1, running:true, cpuMs:1, memMb:1500, memPeakMb:1500}];
  h.sched.onHeartbeat(hb("a", {...NEW, memAvailMb:29000, units}));
  const big = command({memory:"auto"});
  h.advance(1);
  const small = job();
  const plan = h.sched.plan().queued;
  expect(plan.find(r => r.t.id === big)?.holds).toBe("a");
  expect(plan.find(r => r.t.id === small)?.why.a).toBe("held for "+big);
  end(running);  // the old heartbeat still lists this unit
  await agrees(h);
  expect(body(big).memoryMaxMb).toBe(26952);
});

test("a pinned follow-up trims margin beside another reservation without consuming the reserve", async () => {
  await ready(h, ["a"], {...NEW, memAvailMb:30500});
  const id = job({size:"heavy"});
  await agrees(h);
  end(id, {memPeakMb:24000});
  const other = job();
  await agrees(h);
  const units = [{thread:other, epoch:1, turn:1, running:true, cpuMs:1, memMb:1500, memPeakMb:1500}];
  h.sched.onHeartbeat(hb("a", {...NEW, memAvailMb:29000, units}));
  await h.sched.send(id, "continue");
  await agrees(h);
  expect(h.db.turn(id,2)).toMatchObject({host:"a",est_mb:26404});
});

test("one successful numeric recipe trains a new profile across revisions and scratch paths", () => {
  const script = (name: string, rev: string, jobs = 2) =>
    'dir=$(mktemp -d "/tmp/'+name+'.XXXXXXXX")\ngit checkout --detach '+rev.repeat(40)+'\nmake check -j'+jobs;
  sample(2400, "8G", "exited", script("one","a"));
  const submitAuto = (prompt: string, memory = "auto:check") =>
    h.sched.submit({caller:"orch:x", repo:"o/rs", runner:"command", prompt, memory});
  expect(submitAuto(script("two","b"))).toMatchObject({memoryMb:3000, memorySource:"profile+history", memorySamples:1});
  expect(submitAuto(script("two","b"),"auto")).toMatchObject({memoryMb:3000, memorySource:"recipe", memorySamples:1});
  expect(submitAuto(script("two","b",4))).toMatchObject({memoryMb:8192, memorySource:"cold", memorySamples:0});
  expect(() => submitAuto(script("two","b"),"3G")).toThrow("Numeric --memory");
});

test("queued estimates learn a changed wrapper, stay isolated and freeze on launch", async () => {
  const auto = command({memory:"auto:unit",prompt:"./check v2"});
  const other = command({memory:"auto:integration",prompt:"./check v2"});
  const fixed = command({memory:"8G",prompt:"./check v2"});
  const prior = sample(1600, "8G", "exited", "wrapper v1");
  const bad = sample(100, "8G", "timeout", "partial work");
  const unrelated = sample(7000, "auto:other", "exited", "other");
  h.cfg.memoryExamples = {"o/rs":{unit:[prior,bad,unrelated]}};
  const queue = () => h.sched.queue([]).queued;
  expect(queue().find(t => t.id === auto)).toMatchObject({estimateMb:2000,memorySamples:1,memorySource:"profile+history"});
  expect(queue().find(t => t.id === other)).toMatchObject({estimateMb:8192,memorySamples:0});
  expect(queue().find(t => t.id === fixed)).toMatchObject({estimateMb:8192,memorySource:"fixed"});

  await ready(h, ["a"], {...NEW,memAvailMb:5400});
  expect(body(auto).memoryMaxMb).toBe(3352);   // all an idle host has
  sample(5000,"auto:unit");
  expect(h.db.turn(auto,1)!.est_mb).toBe(2000);
  expect(thread(fixed).mem_mb).toBe(8192);
});

// Beats host a with these jobs at these peaks, and answers what each is charged.
const charge = (memAvailMb:number, jobs:string[], peaks:number[], use:(number|undefined)[] = peaks, paused = false) => {
  h.sched.onHeartbeat(hb("a",{...NEW,memAvailMb,turns:jobs.map(id => `${id}-${thread(id).epoch}-${thread(id).turns}`),units:jobs.map((id,i) =>
    ({thread:id,epoch:thread(id).epoch,turn:thread(id).turns,running:true,cpuMs:1,memPeakMb:peaks[i]!,memMb:use[i],paused}))}));
  const s = h.sched.snapshot().get("a")!;
  return { mb: jobs.map(id => [...s.releases.values()].find(r => r.thread === id)!.mb), growth: growthRoom(s.growth) };
};

test("a running command is charged its estimate, then what it turned out to need, and never loses a cold build's cap", async () => {
  sample(1600);
  const jobs = [command({memory:"auto"}), command({memory:"auto",prompt:"make new"}), command({memory:"8G",prompt:"make fixed"}), command({memory:"auto",holdMemory:true})];
  await ready(h, ["a"], {...NEW,memAvailMb:40000});
  for (const id of jobs) expect(body(id).memoryMaxMb).toBe(8192);
  const at = (...peaks:number[]) => charge(40000,jobs,peaks);
  expect(at(1000,1500,1500,1000)).toEqual({mb:[2000,8192,8192,2000],growth:6192});
  h.db.run("INSERT INTO pauses(thread,turn,started,ended) VALUES(?,1,?,?)", jobs[1], h.clock.t, h.clock.t + 60_000);
  h.advance(5*60_000);
  expect(at(1000,1500,1500,1000)).toEqual({mb:[1500,8192,8192,2000],growth:6692});   // the paused one has run 4 minutes
  h.advance(60_000);
  expect(at(1000,1500,1500,1000)).toEqual({mb:[1500,2250,8192,2000],growth:6692});
  expect(at(2100,6000,1500,2100)).toEqual({mb:[8192,8192,8192,8192],growth:0});   // compiling after all
});

test("a running command releases what it has not used for 10 minutes, as room for it to grow again", async () => {
  sample(1600);
  const jobs = [command({prompt:"make new",memory:"auto"}), command({memory:"auto"}), command({memory:"8G",prompt:"make fixed"}), command({memory:"auto",holdMemory:true})];
  await ready(h, ["a"], {...NEW,memAvailMb:40000});
  let peaks = [0,0,0,0];
  // Heartbeats every 30 s for this many minutes, all at this use; answers the charges after the last one.
  const run = (minutes:number, use:number[], o:{paused?:boolean} = {}) => {
    for (let i = 0; i < minutes * 2; i++) { h.advance(30_000); peaks = peaks.map((p,j) => Math.max(p,use[j]!)); charge(40000,jobs,peaks,use,o.paused); }
    return charge(40000,jobs,peaks,use,o.paused);
  };
  const high = [6000,2100,6000,2100], low = [400,400,400,400], full = {mb:[8192,3150,8192,8192],growth:5042};
  expect(run(1,high).mb).toEqual([8192,8192,8192,8192]);   // not settled: the outgrown ones are charged their cap
  // Not watched for 10 minutes yet: the one that outgrew its estimate may still be growing, so it keeps its cap.
  expect(run(8.5,high)).toEqual({mb:[8192,8192,8192,8192],growth:0});
  expect(run(2.5,high)).toEqual(full);
  expect(run(9.5,low)).toEqual(full);
  const released = {mb:[600,600,8192,8192],growth:2*7592};
  expect(run(0.5,low)).toEqual(released);
  const slot = h.sched.snapshot().get("a")!;
  expect(slot.reserved).toBe(200 + 200 + 7792 + 7792);
  // Growing again is charged at once, and again for 10 minutes.
  expect(run(0.5,[5000,400,400,400])).toEqual({mb:[7500,600,8192,8192],growth:7592 + 692});
  expect(run(9.5,low).mb[0]).toBe(7500);
  expect(run(0.5,low)).toEqual(released);
  // A new peak between two heartbeats counts, though use is low again at the second.
  peaks[1] = 3000;
  expect(run(0.5,low).mb[1]).toBe(4500);
  expect(run(10,low)).toEqual(released);
  // Time a job is paused, or its host is silent, is not time it was seen to need little.
  expect(run(0.5,low,{paused:true})).toEqual({mb:[8192,8192,8192,8192],growth:0});
  expect(run(9.5,low).mb).toEqual([8192,8192,8192,8192]);
  expect(run(1,low)).toEqual(released);
  h.advance(2 * MIN);
  expect(run(9.5,low).mb).toEqual([8192,8192,8192,8192]);
  expect(run(1,low)).toEqual(released);
  // A restarted coordinator goes by the peak until it has seen 10 minutes itself.
  h.sched = new Scheduler(h.db, h.cfg, h.agent, h.reports, () => h.clock.t);
  expect(run(9.5,low).mb).toEqual([8192,8192,8192,8192]);
  expect(run(1,low)).toEqual(released);
});

test("only real readings of this very run, without a silence over 60 s, release a command's memory", async () => {
  sample(1600);
  const jobs = [command({memory:"auto"}), command({prompt:"make new",memory:"auto"})];
  await ready(h, ["a"], {...NEW,memAvailMb:40000});
  const peaks = [3000,3000], full = [8192,4500], low = [400,400], released = [600,600];
  const beat = (use:(number|undefined)[]) => charge(40000,jobs,peaks,use).mb;
  const run = (minutes:number, use:(number|undefined)[]) => { for (let i = 0; i < minutes * 2; i++) { h.advance(30_000); beat(use); } return beat(use); };
  run(1,peaks);
  expect(run(25,[0,0])).toEqual(full);   // zero is a failed reading, not a job that needs nothing
  expect(run(11,low)).toEqual(released);
  run(12,[undefined,undefined]);
  expect(h.sched.snapshot().get("a")!.reserved).toBe(8192 + 4500);   // what they use now is not known, so nothing is taken off
  run(5,low);
  run(2,[undefined,undefined]);   // not seen for two minutes: the 10 minutes start again
  expect(run(9.5,low)).toEqual(full);
  expect(run(1,low)).toEqual(released);
  h.advance(60_000);
  expect(beat(low)).toEqual(released);
  h.advance(61_000);
  expect(beat(low)).toEqual(full);
  expect(run(9.5,low)).toEqual(full);
  expect(run(0.5,low)).toEqual(released);
  // The same thread started again, under a new epoch or as a new turn, is another run.
  h.db.run("UPDATE threads SET epoch=2 WHERE id=?", jobs[0]!); h.db.run("UPDATE turns SET epoch=2 WHERE thread=?", jobs[0]!);
  h.db.run("UPDATE threads SET turns=2 WHERE id=?", jobs[1]!); h.db.run("UPDATE turns SET n=2 WHERE thread=?", jobs[1]!);
  h.advance(30_000);
  expect(beat(low)).toEqual(full);
  expect(run(10,low)).toEqual(released);
});

test("released memory starts another job only beside the room for one to grow back and another to take back what it released", async () => {
  sample(931);
  const big = ["make a","make b"].map(prompt => command({prompt,memory:"auto"}));
  await ready(h, ["a"], {...NEW,memAvailMb:30000});
  expect(big.map(id => thread(id).state)).toEqual(["running","running"]);
  const small = command({memory:"auto"});
  const run = async (minutes:number, avail:number, use:number[]) => {
    for (let i = 0; i < minutes * 2; i++) { h.advance(30_000); charge(avail,big,[6000,6000],use); }
    await h.sched.tick();
    return h.sched.snapshot().get("a")!;
  };
  // 400 MB each used, 600 charged: the small job needs 1164, the 2048 reserve and 2 x 7592 to grow back, beside 2 x 200 reserved.
  h.advance(10_000);
  const need = 400 + 1164 + 2048 + 2*7592;
  await run(11,need-1,[6000,6000]);
  await run(10,need-1,[400,400]);
  expect(thread(small).state).toBe("queued");
  expect(h.sched.queue([]).queued[0]!.waiting).toBe(`a: memory ${need-1-400} MB free, needs 1164+2048+15184 as room to grow`);
  await run(0.5,need,[400,400]);
  expect(thread(small).state).toBe("running");
  // Both grow back to their whole caps: the small job's estimate and the reserve are still there, and nothing more starts.
  const next = command({memory:"auto",prompt:"make next"}), s = await run(0.5,need-2*7792,[8192,8192]);
  expect(s.hb.probe.memAvailMb - s.reserved).toBe(2048);
  expect(thread(next).state).toBe("queued");
});

test("jobs served from the cache share a host, which keeps room for one of them to miss it", async () => {
  sample(1600);
  const jobs = [1,2,3,4].map(() => command({memory:"auto"}));
  await ready(h, ["a"], {...NEW,memAvailMb:2048 + 3*2000 + 6192});
  expect(jobs.map(id => thread(id).state)).toEqual(["running","running","running","queued"]);
  expect(JSON.stringify(h.sched.queue([]))).toContain("needs 2000+2048+6192 as room to grow");
  // One misses and takes its whole cap: the room was there, and nothing more starts.
  charge(2048 + 2*1000, jobs.slice(0,3), [1000,1000,8192]);
  await h.sched.tick();
  expect(thread(jobs[3]!).state).toBe("queued");
  expect(h.sched.snapshot().get("a")!.reserved).toBe(2000);
});

test("the growth room never keeps a job from a host it fits alone, and later jobs cannot overtake it there", async () => {
  sample(931);
  // Exactly its cap and the reserve: alone it starts, though a second such job never fits beside it.
  await ready(h, ["a"], {...NEW,memAvailMb:8192 + 2048});
  const first = command({memory:"auto"}), second = command({memory:"auto"}), cold = command({memory:"auto",prompt:"make new"});
  const states = () => [first,second,cold].map(id => thread(id).state);
  await agrees(h);
  expect(states()).toEqual(["running","queued","queued"]);
  for (let i = 0; i < 40; i++) { h.advance(30_000); charge(8192 + 2048 - 900,[first],[900]); await h.sched.tick(); command({memory:"auto"}); }
  expect(states()).toEqual(["running","queued","queued"]);
  for (const [i, id] of [first,second].entries()) {
    end(id, {memPeakMb:900});
    h.advance(1000);
    h.sched.onHeartbeat(hb("a",{...NEW,memAvailMb:8192 + 2048}));
    await agrees(h);
    expect(states()).toEqual(i ? ["done","done","running"] : ["done","running","queued"]);
  }
});

test("beside the most one job may grow, a host keeps what one other released, and nothing for one that released nothing", async () => {
  const g = (growth:number, released = 0) => ({growth,released});
  expect(growthRoom([])).toBe(0);
  expect(growthRoom([g(6000),g(5000),g(4000)])).toBe(6000);
  expect(growthRoom([g(3000,700),g(6000),g(5000,400)])).toBe(6700);
  expect(growthRoom([g(6000,900)])).toBe(6000);   // what it released is part of what it may grow
  expect(growthRoom([g(6000,900),g(6000)])).toBe(6900);

  // The same through the scheduler: the first job peaked at 5000 and uses 2000 now, the second never passed 1000.
  sample(1600);
  const jobs = [command({prompt:"make new",memory:"auto"}), command({memory:"auto"})];
  await ready(h, ["a"], {...NEW,memAvailMb:60000});
  const run = (use:number[]) => { let c; for (let i = 0; i < 22; i++) { h.advance(30_000); c = charge(60000,jobs,[5000,1000],use); } return c; };
  expect(run([5000,1000])).toEqual({mb:[7500,1500],growth:6692});   // charged 1.5 x 5000, as by its peak: nothing released
  expect(run([2000,1000])).toEqual({mb:[3000,1500],growth:6692 + 4500});

  // A start, a hold and a follow-up all keep that room; an untouched second job would leave them 4500 more.
  const s = h.sched.snapshot().get("a")!, start = command({memory:"auto"}), any = h.sched as any;
  const own = {...s,growth:s.growth.map((x) => ({...x,released:0}))}, est = {mb:2000,minMb:1000,capMb:8192,cpu:0};
  const at = (slot:typeof s, free:number) => ({...slot,run:0,last:0,cpu:0,hb:{...s.hb,probe:{...s.hb.probe,memAvailMb:s.reserved + free}}});
  const need = 2000 + 2048 + 6692;
  expect(any.fit(thread(start),est,at(s,need + 4499))).toBe(`memory ${need + 4499} MB free, needs 2000+2048+${6692 + 4500} as room to grow`);
  expect(any.fit(thread(start),est,at(s,need + 4500)).mb).toBe(2000);
  expect(any.fit(thread(start),est,at(own,need)).mb).toBe(2000);
  const turn = {...thread(start),runner:"claude",mem_min:null};
  expect([s,own].map(x => any.fit(turn,est,at(x,2048 + 6692 + 4500 + 1500),0,true).mb)).toEqual([1500,2000]);
  // The hold began when only a third job ran; these two are still there when that one ends.
  const held = (x:typeof s) => any.holdFor(thread(start),est,[{...at(x,20000),releases:new Map([
    ...[...x.releases].map(([k,r],i) => [k,{...r,...x.growth[i]}] as const), ["old",{mb:8192,growth:0,released:0,cpu:0,thread:start,started:h.clock.t}]])}],
    {host:"a",thread:start,baseline:["old"]}).spare;
  expect(held(own)).toBe(20000 + 8192 - need);
  expect(held(own) - held(s)).toBe(4500);
});

test("no start ever needs more free memory than with every job charged by its peak and room for one to grow", async () => {
  let x = 7; const rnd = (n:number) => (x = (x * 48271) % 2147483647) % n;
  const jobs = [1,2,3,4,5].map(i => command({memory:"auto",prompt:`make v${i}`}));
  await ready(h, ["a"], {...NEW,memAvailMb:200000,cores:64});
  expect(jobs.map(id => thread(id).state)).toEqual(jobs.map(() => "running"));
  let less = 0, same = 0;
  for (let round = 0; round < 60; round++) {
    h.sched = new Scheduler(h.db, h.cfg, h.agent, h.reports, () => h.clock.t);
    const began = h.clock.t, est = jobs.map(() => 600 + rnd(7593)), hold = jobs.map(() => rnd(5) === 0), peaks = jobs.map(() => 0);
    jobs.forEach((id,i) => {
      h.db.run("UPDATE turns SET est_mb=?, mem_max=8192, mem_peak=0, started=? WHERE thread=?", est[i]!, began, id);
      h.db.run("UPDATE threads SET hold_mem=? WHERE id=?", hold[i] ? 1 : null, id);
    });
    for (const phase of [1,2]) {
      const use = jobs.map(() => 100 + rnd(rnd(2) ? 8000 : 1500));
      for (let beat = 0; beat < 24; beat++) {
        h.advance(30_000);
        use.forEach((mb,i) => peaks[i] = Math.max(peaks[i]!,mb));
        charge(200000,jobs,peaks,use);
        const s = h.sched.snapshot().get("a")!, own = rnd(8192);
        const asks = s.reserved + growthRoom([...s.growth,{growth:own,released:0}]);
        const before = jobs.map((_,i) => peaks[i]! > est[i]! ? 8192 : !hold[i] && h.clock.t - began >= 5*MIN ? Math.min(est[i]!,Math.ceil(1.5*peaks[i]!)) : est[i]!);
        const asked = before.reduce((n,mb,i) => n + Math.max(0,mb - use[i]!),0) + Math.max(own,...before.map(mb => 8192 - mb));
        expect(asks).toBeLessThanOrEqual(asked);
        if (s.growth.every(g => !g.released)) { expect(asks).toBe(asked); same++; } else if (asks < asked) less++;
      }
    }
  }
  expect(Math.min(less,same)).toBeGreaterThan(100);   // both kinds came up
});

test("a hold lends to a job whose growth the holder's own room already covers", async () => {
  sample(1600);
  h.db.run("UPDATE threads SET size='heavy' WHERE id=?", sample(1600));
  sample(1600);
  const big = command({prompt:"make big"});
  await ready(h, ["a"], {...NEW,memAvailMb:25000});
  // Beside big 16808 is free: the heavy one needs 2000+2048+14384, the small one 2000+2048+6192. Started now, the small one
  // would still be there when big ends, and the heavy one needs 18432+2000 beside it.
  const heavy = command({memory:"auto",size:"heavy"}), small = command({memory:"auto"}), large = command({memory:"5G",prompt:"make large"});
  await agrees(h);
  expect([big,heavy,small,large].map(id => thread(id).state)).toEqual(["running","queued","running","queued"]);
  expect(h.sched.queue([]).queued.find(q => q.id === large)!.waiting).toBe(`a: held for ${heavy}`);
});

test("a hold lends nothing to a job whose growth would keep the holder out", async () => {
  sample(1600);
  const big = command({prompt:"make big"});
  await ready(h, ["a"], {...NEW,memAvailMb:25000});
  // When big ends, 25000-16384-2048 = 6568 is spare beside the holder: enough for 4096 fixed, not for 2000 that may grow 6192.
  const holder = command({memory:"16G",prompt:"make holder"}), small = command({memory:"auto"}), fixed = command({memory:"4G",prompt:"make fixed"});
  await agrees(h);
  expect([big,holder,small,fixed].map(id => thread(id).state)).toEqual(["running","queued","queued","running"]);
  expect(h.sched.queue([]).queued.find(q => q.id === small)!.waiting).toBe(`a: held for ${holder}`);
});

test("a job started in the same tick already counts toward the growth room", async () => {
  sample(1600);
  const first = command({memory:"auto"}), fixed = command({memory:"1G",prompt:"make fixed"});
  await ready(h, ["a"], {...NEW,memAvailMb:2048 + 2000 + 6192 + 1023});
  expect([first,fixed].map(id => thread(id).state)).toEqual(["running","queued"]);
  expect(h.sched.queue([]).queued[0]!.waiting).toContain("needs 1024+2048+6192 as room to grow");
});

test("a held job's own growth is not lent, and a follow-up is trimmed to what the growth leaves", async () => {
  sample(1600);
  await ready(h, ["a"], {...NEW,memAvailMb:14000});
  const big = command({memory:"4G",prompt:"make big"});
  await agrees(h);
  const learned = command({memory:"auto"});   // needs 2000+2048+6192, 9904 is free; once big ends 3760 is spare
  const small = command({memory:"1G",prompt:"make small"}), large = command({memory:"5G",prompt:"make large"});
  await agrees(h);
  expect([big,learned,small,large].map(id => thread(id).state)).toEqual(["running","queued","running","queued"]);
  const s = h.sched.snapshot().get("a")!, t = {...thread(learned),runner:"claude" as const,mem_min:null};
  const fit = (growth:{growth:number;released:number}[]) => (h.sched as any).fit(t, {mb:4000,minMb:1000,cpu:0}, {...s,hb:{...s.hb,probe:{...s.hb.probe,memAvailMb:s.reserved+6688}},growth,run:0,last:0}, 0, true);
  expect(fit([]).mb).toBe(4000);
  expect(fit([{growth:1500,released:0},{growth:900,released:500}]).mb).toBe(2640);
});

test("an OOM invalidates a sparse low estimate even after an idle night", () => {
  sample(100, "auto:unit");
  const id = command({memory:"auto:unit"});
  expect(thread(id).mem_mb).toBe(512);
  sample(512, "auto:unit", "oom");
  const estimate = () => h.sched.estimate(thread(id));
  expect(estimate()).toMatchObject({mb:8192,memorySamples:1,memorySource:"profile+oom"});
  h.advance(7 * 3600_000);
  expect(estimate().mb).toBe(8192);
  for (let i=0; i<5; i++) sample(6000,"auto:unit");
  expect(estimate()).toMatchObject({mb:7500,memorySource:"profile"});
});

test("a hold cannot lend the same capacity on a second heartbeat or restart", async () => {
  await ready(h, ["a"], {...NEW, memAvailMb:15000});
  const first = command({memory:"6000M"});
  await agrees(h);
  const unit = (thread:string, mb:number) => ({thread, epoch:1, turn:1, running:true, cpuMs:1, memPeakMb:mb, memMb:mb});
  const beat = (memAvailMb:number, ...units:ReturnType<typeof unit>[]) => h.sched.onHeartbeat(hb("a",{...NEW, memAvailMb, units}));
  beat(9000,unit(first,6000));
  const big = command(), a = command({memory:"2G"}), b = command({memory:"2G"}), c = command({memory:"2G"});
  await agrees(h);
  expect([big,a,b,c].map(id=>thread(id).state)).toEqual(["queued","running","running","queued"]);
  h.sched = new Scheduler(h.db, h.cfg, h.agent, h.reports, () => h.clock.t);
  beat(4904,unit(first,6000),unit(a,2048),unit(b,2048));
  await agrees(h);
  expect(thread(c).state).toBe("queued");
  end(first);
  beat(10904,unit(a,2048),unit(b,2048));
  await agrees(h);
  expect(thread(big).state).toBe("running");
});

test("measured commands still require operator authority for fixed caps", () => {
  sample(1200);
  expect(() => job({runner:"command",memoryOverride:"8G",memoryReason:"compiler ceiling"})).toThrow("operator");
  expect(thread(command({memory:undefined})).mem_mb).toBe(1500);
  expect(() => command({memoryBurst:"1G"})).toThrow("memoryBurst");
});

test("extra cap consumes only spare space after normal starts and stays accounted", async () => {
  sample(1600);
  const a = command({memory:"auto",memoryBurst:"2G"}), b = command({memory:"1G"});
  await ready(h,["a"],{...NEW,memAvailMb:6000});
  expect(body(a).memoryMaxMb).toBe(2928);
  expect(body(b).memoryMaxMb).toBe(1024);
  expect(h.sched.snapshot().get("a")!.reserved).toBe(3952);
  expect(h.sched.queue(hostViews(h.sched)).hosts.find(x=>x.name==="a")?.threads.find(t=>t.id===a)).toMatchObject({requestMb:2000,capMb:2928});
});

test("extra cap leaves the room a running command may grow into", async () => {
  sample(1600);
  const grows = command({memory:"auto"}), extra = command({memory:"auto",memoryBurst:"2G"});
  await ready(h,["a"],{...NEW,memAvailMb:2048 + 2*2000 + 6192 + 500});
  expect([grows,extra].map(id => thread(id).state)).toEqual(["running","running"]);
  expect(body(extra).memoryMaxMb).toBe(2000 + 500);
});

test("the queue shows memory as placement counts it, split without a gap", async () => {
  for (let i=0;i<5;i++) sample(1000);
  const a = command({memory:undefined}), view = () => h.sched.queue(hostViews(h.sched)).hosts.find(x=>x.name==="a")!;
  await ready(h,["a"],{...NEW,memAvailMb:20000});
  const at = (memAvailMb: number, memMb: number) => h.sched.onHeartbeat(hb("a",{...NEW,memAvailMb,units:[{thread:a,epoch:1,turn:1,running:true,cpuMs:1,memMb,memPeakMb:memMb}]}));
  at(19500,500);
  const v = view(), slot = h.sched.snapshot().get("a")!;
  expect(v).toMatchObject({reservedMb:slot.reserved,currentMb:500,chargedMb:slot.reserved+500,memReserveMb:2048,growthMb:8192-v.threads[0]!.chargedMb!});
  expect(v.growthMb).toBeGreaterThan(0);
  expect(v.threads[0]).toMatchObject({id:a,runner:"command",title:"make check",currentMb:500,chargedMb:v.chargedMb!});
  expect(19500-v.reservedMb!-v.memReserveMb!-v.growthMb!).toBe(v.placeableMb!);
  at(3000,500);
  expect(view().placeableMb).toBeLessThan(0);
});

test("recently quieter projects win ties, age and priority win first", () => {
  const id = sample(1000);
  h.db.run("UPDATE turns SET started=ended-10000 WHERE thread=?",id);
  const old = job();
  h.advance(301000);
  const busy = job(), quiet = submit(h), hi = job({priority:true});
  expect(h.sched.plan().queued.map(x=>x.t.id)).toEqual([hi,old,quiet,busy]);
});

test("bounded command backfills before a learned release, long job waits", async () => {
  for (let i=0;i<5;i++) {
    const id = sample(6000);
    h.db.run("UPDATE turns SET started=ended-600000 WHERE thread=?",id);
  }
  const a = command({memory:"6000M"});
  await ready(h,["a"],{...NEW,memAvailMb:11000});
  h.sched.onHeartbeat(hb("a",{...NEW,memAvailMb:5000,units:[{thread:a,epoch:1,turn:1,running:true,cpuMs:1,memMb:6000,memPeakMb:6000}]}));
  const big = command(), long = command({memory:"2G",maxTime:"11m"}), short = command({memory:"2G",maxTime:"1m"});
  expect(h.sched.queue([]).queued[0]?.expectedStartAt).toBe(h.clock.t+600000);
  await agrees(h);
  expect([big,long,short].map(id=>thread(id).state)).toEqual(["queued","queued","running"]);
});

test("a pinned follow-up respects a saved hold and runs when the holder is cancelled", async () => {
  await ready(h,["a"],{...NEW,memAvailMb:11000});
  const session = job(), blocker = command({memory:"6000M"});
  await agrees(h);
  end(session);
  h.sched.onHeartbeat(hb("a",{...NEW,memAvailMb:5000,units:[{thread:blocker,epoch:1,turn:1,running:true,cpuMs:1,memMb:6000,memPeakMb:6000}]}));
  const big = command();
  await agrees(h);
  h.sched.send(session,"continue");
  await agrees(h);
  expect(thread(session).state).toBe("idle");
  expect(h.sched.queue([]).followUps[0]?.waiting).toContain("held for "+big);
  await h.sched.cancel(big);
  await agrees(h);
  expect(thread(session).state).toBe("running");
});

test("pinned follow-up can own a hold despite an ineligible priority job", async () => {
  await ready(h,["a"],{...NEW,memAvailMb:12000});
  const session = job();
  await agrees(h);
  end(session,{memPeakMb:6400});
  const blocker = command({memory:"6000M"});
  await agrees(h);
  h.sched.onHeartbeat(hb("a",{...NEW,memAvailMb:5000,units:[{thread:blocker,epoch:1,turn:1,running:true,cpuMs:1,memMb:6000,memPeakMb:6000}]}));
  h.sched.send(session,"continue");
  await agrees(h);
  submit(h,{priority:true,requires:["missing"]});
  const small = command({memory:"2G"});
  await agrees(h);
  expect(h.sched.queue([]).followUps[0]?.holds).toBe("a");
  expect(thread(small).state).toBe("queued");
  end(blocker);
  h.sched.onHeartbeat(hb("a",{...NEW,memAvailMb:11000}));
  await agrees(h);
  expect(thread(session).state).toBe("running");
});

test("priority follow-up precedes an older ordinary job", async () => {
  await ready(h,["a"],{...NEW,memAvailMb:11000});
  const session = job({priority:true});
  await agrees(h);
  end(session);
  const big = command();
  h.advance(11*MIN);
  h.sched.send(session,"continue");
  h.sched.onHeartbeat(hb("a",{...NEW,memAvailMb:11000}));
  await agrees(h);
  expect(thread(session).state).toBe("running");
  expect(thread(big).state).toBe("queued");
});

test("a command started from the repo's runs is expected when its whole cap fits, not its lower charge", async () => {
  for (const [prompt,minutes] of [["one",10],["two",60]] as const)
    for (let i=0;i<5;i++) h.db.run("UPDATE turns SET started=ended-? WHERE thread=?",minutes*MIN,sample(3000,"5G","exited",prompt));
  const both = [command({memory:"5G",prompt:"one"}), command({memory:"5G",prompt:"two"})];
  await ready(h,["a"],{...NEW,memAvailMb:14000});
  h.sched.onHeartbeat(hb("a",{...NEW,memAvailMb:3760,units:both.map(thread => ({thread,epoch:1,turn:1,running:true,cpuMs:1,memMb:5120,memPeakMb:5120}))}));
  command({memory:"auto",prompt:"make new"});
  await agrees(h);
  expect(h.sched.queue([]).queued[0]).toMatchObject({estimateMb:4500,holds:"a",expectedStartAt:h.clock.t+60*MIN});   // 8880 MB after the first is too little
});

test("start prediction needs both blockers and updates when one finishes", async () => {
  for (const [prompt,minutes] of [["one",10],["two",60]] as const) {
    for (let i=0;i<5;i++) {
      const id = sample(5000,"5G","exited",prompt);
      h.db.run("UPDATE turns SET started=ended-? WHERE thread=?",(i === 0 ? minutes/2 : minutes)*MIN,id);
    }
  }
  const first = command({memory:"5G",prompt:"one"}), second = command({memory:"5G",prompt:"two"});
  await ready(h,["a"],{...NEW,memAvailMb:14000});
  const unit = (thread:string) => ({thread,epoch:1,turn:1,running:true,cpuMs:1,memMb:5120,memPeakMb:5120});
  h.sched.onHeartbeat(hb("a",{...NEW,memAvailMb:3760,units:[unit(first),unit(second)]}));
  command();
  await agrees(h);
  const start = h.clock.t;
  expect(h.sched.queue([]).queued[0]?.expectedStartAt).toBe(start+60*MIN);
  expect(h.sched.plan().anchor?.lendUntil).toBe(start+5*MIN);
  end(first);
  h.sched.onHeartbeat(hb("a",{...NEW,memAvailMb:8880,units:[unit(second)]}));
  expect(h.sched.plan().anchor?.lendUntil).toBe(start+30*MIN);
});

test("a saved hold moves if even ending all local turns no longer makes room", async () => {
  await ready(h,["a","b"],{...NEW,memAvailMb:12000});
  const a = command({requires:["a"],memory:"6G"}), b = command({requires:["b"],memory:"6G"});
  await agrees(h);
  const beat = (name:string, thread:string, memAvailMb:number) =>
    h.sched.onHeartbeat(hb(name,{...NEW,memAvailMb,units:[{thread,epoch:1,turn:1,running:true,cpuMs:1,memMb:6144,memPeakMb:6144}]}));
  beat("a",a,5800);
  beat("b",b,5000);
  command();
  await agrees(h);
  expect(h.sched.queue([]).queued[0]?.holds).toBe("a");
  beat("a",a,3000);
  expect(h.sched.queue([]).queued[0]?.holds).toBe("b");
});

test("automatic-only fleets retain exact history and verified recipe matches without flags", () => {
  const prior = sample(1200, "16G", "exited", "make old");
  sample(800, "auto:unit", "exited", "make unit");
  h.cfg.placement = {capabilities:{},automaticOnly:true};
  expect(thread(command({memory:undefined,prompt:"make unit"})).mem_mb).toBe(1000);
  const id = command({memory:undefined,prompt:"make new"});
  expect(thread(id).mem_mb).toBe(8192);
  h.cfg.memoryExamples = {"o/rs":{build:[prior,id]}};
  expect(h.sched.estimate(thread(id)).mb).toBe(1500);
  expect(thread(command({memory:undefined,prompt:"make new"})).mem_mb).toBe(1500);
  expect(thread(command({memory:undefined,prompt:"make unrelated"})).mem_mb).toBe(8192);
  h.cfg.placement.automaticOnly = false;
  const large = sample(3000, "auto:unit", "exited", "make new");
  h.db.run("UPDATE threads SET size='heavy' WHERE id=?", large);
  h.cfg.placement.automaticOnly = true;
  expect(thread(command({memory:undefined,prompt:"make new"})).mem_mb).toBe(3750);
  expect(() => job({requires:["a"]})).toThrow("WD chooses");
  for (const extra of [{size:"heavy"}, {holdMemory:true}, {memory:"auto:build"}, {memory:"8G"}, {memoryBurst:"1G"}, {memoryOverride:"1G",memoryReason:"testing"}])
    expect(() => job({runner:"command",...extra})).toThrow("Omit all memory");
});
