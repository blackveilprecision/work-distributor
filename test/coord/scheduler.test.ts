import { describe, expect, test } from "bun:test";
import { hostViews, makeHandler } from "../../src/coord/api";
import { join } from "node:path";
import { userLine } from "../../src/agent/launch";
import { offWhy } from "../../src/coord/scheduler";
import { reportText } from "../../src/cli/client";
import { turnKey } from "../../src/shared/types";
import { agrees, harness, hb, ready, submit, turnEnd, type H } from "./helpers";

const state = (h: ReturnType<typeof harness>, id: string) => h.db.thread(id)!.state;
// Ended threads of o/app, one per entry, each a list of its turns' average cores over 1000 ms runs.
const history = (h: ReturnType<typeof harness>, size: string | null, threads: number[][]) => threads.forEach((turns, i) => {
  h.db.run("INSERT INTO threads(id, caller, repo, size, state) VALUES(?, 'c', 'o/app', ?, 'done')", `old${size}${i}`, size);
  turns.forEach((avg, n) => h.db.run("INSERT INTO turns(thread, n, epoch, host, started, ended, cpu_ms) VALUES(?, ?, 1, 'a', ?, ?, ?)",
    `old${size}${i}`, n + 1, i * 100_000 + n * 1000, i * 100_000 + n * 1000 + 1000, avg * 1000));
});

describe("placement", () => {
  test("places on a host after its doctor passes, with epoch and turn numbers", async () => {
    const h = harness();
    let open = () => {};
    h.agent.doctorGate = new Promise<void>((r) => (open = r));
    const id = submit(h);
    h.sched.onHeartbeat(hb("a"));
    await h.sched.tick();                       // starts the doctor, nothing to place on yet
    expect(state(h, id)).toBe("queued");
    open(); await h.sched.idle(); await h.sched.tick();
    expect(state(h, id)).toBe("running");
    const s = h.agent.started[0];
    expect(s.host).toBe("a");
    expect(s.b).toMatchObject({ thread: id, epoch: 1, turn: 1, resume: false, ref: "main", repoUrl: "git@x:o/app.git" });
    expect(h.db.thread(id)!.branch).toBe(`wd/${id}`);
  });

  test("repo without doctor needs none; failed doctor excludes the host and is rechecked after 10 min", async () => {
    const h = harness();
    h.agent.doctorOk.set("a|o/app", false);
    await ready(h, ["a"]);
    const id = submit(h);
    await h.sched.tick();
    expect(state(h, id)).toBe("queued");
    const rs = submit(h, { repo: "o/rs" });
    await h.sched.tick();
    expect(state(h, rs)).toBe("running");       // no doctor configured
    h.agent.doctorOk.set("a|o/app", true);
    h.advance(11 * 60_000); h.sched.onHeartbeat(hb("a"));
    await h.sched.tick(); await h.sched.idle(); await h.sched.tick();
    expect(state(h, id)).toBe("running");
  });

  test("floors: a host loaded past 1.5x its cores starts nothing new until the load drops", async () => {
    const h = harness();
    await ready(h, ["a"], { cores: 8, load1: 12.5, memAvailMb: 30000 });
    const id = submit(h);
    await agrees(h);
    expect(state(h, id)).toBe("queued");
    expect(h.sched.queue(hostViews(h.sched)).queued[0].waiting).toBe("a: cpu load 12.5 on 8 cores, limit 12");
    h.sched.onHeartbeat(hb("a", { cores: 8, load1: 11, memAvailMb: 30000 }));
    await agrees(h);
    expect(state(h, id)).toBe("running");
  });

  test("priority changes in place and keeps its follow-ups, until the thread ends", async () => {
    const h = harness();
    await ready(h, ["a"], { memAvailMb: 2048 + 2048 + 100 });
    const first = submit(h), second = submit(h);
    h.sched.send(second, "and this");
    h.sched.setPriority(second, true);
    expect(h.db.all("SELECT text FROM sends WHERE thread=?", second)).toEqual([{ text: "and this" }]);
    await h.sched.tick();
    expect([state(h, first), state(h, second)]).toEqual(["queued", "running"]);
    expect(h.sched.setPriority(second, false).priority).toBe(0);   // a running one's still decides which turn pauses first
    await h.sched.cancel(second);
    expect(() => h.sched.setPriority(second, true)).toThrow("a cancelled thread's priority cannot change");
  });

  test("billing changes in place and the next turn launches with it", async () => {
    const h = harness();
    await ready(h, ["a"]);
    const id = submit(h);
    h.sched.setBilling(id, "api");
    await h.sched.tick();
    expect(h.agent.started[0].b.billing).toBe("api");
  });

  test("a draining host starts nothing new until undrained", async () => {
    const h = harness();
    await ready(h, ["a"]);
    h.db.setMeta("drain:a", "1");
    const id = submit(h);
    await agrees(h);
    expect(state(h, id)).toBe("queued");
    h.db.run("DELETE FROM meta WHERE k=?", "drain:a");
    await agrees(h);
    expect(state(h, id)).toBe("running");
  });

  test("a reserved host starts only its caller's threads, other callers' threads never hold it, and undo opens it again", async () => {
    const h = harness();
    await ready(h, ["a"], { memAvailMb: 20000 });
    await ready(h, ["b"], { memAvailMb: 5000 });
    h.db.setMeta("reserve:a", "shop-app");
    const other = submit(h), mine = submit(h, { caller: "shop-app" });
    await agrees(h);
    expect(h.db.thread(other)!.host).toBe("b");   // a has more room, but is reserved
    expect(h.db.thread(mine)!.host).toBe("a");
    const unit = [{ thread: mine, epoch: 1, turn: 1, running: true, cpuMs: 1, memPeakMb: 6000 }];
    h.sched.onHeartbeat(hb("a", { memAvailMb: 9000, units: unit }));
    const big = submit(h, { size: "heavy" });   // fits nowhere now; would hold a if a took it
    await agrees(h);
    const e = h.sched.queue([]).queued.find((q) => q.id === big)!;
    expect([state(h, big), e.holds]).toEqual(["queued", null]);
    expect(e.waiting).toContain("a: reserved for shop-app");
    expect(hostViews(h.sched).find((x) => x.name === "a")!.reservedFor).toBe("shop-app");
    h.db.run("DELETE FROM meta WHERE k=?", "reserve:a");
    h.sched.onHeartbeat(hb("a", { memAvailMb: 20000, units: unit }));
    await agrees(h);
    expect(h.db.thread(big)!.host).toBe("a");
  });

  // The harness clock is 2001-09-09 01:46:40 UTC.
  test("a host in its off-window, or within the margin before it, starts nothing new", async () => {
    const h = harness();
    await ready(h, ["a"]);
    h.db.setMeta("schedule:a", JSON.stringify({ off: "01:00-02:00", tz: "UTC", marginMin: 60 }));
    const id = submit(h);
    await agrees(h);
    expect(h.sched.queue([]).queued[0]).toMatchObject({ waiting: "a: off 01:00-02:00", holds: null });
    h.advance(15 * 60_000); h.sched.onHeartbeat(hb("a"));   // 02:01:40, the window has closed
    await agrees(h);
    expect(state(h, id)).toBe("running");
    const at = (hm: string) => Date.parse(`2001-09-09T${hm}:00Z`);
    expect(offWhy({ off: "21:00-07:00", tz: "UTC", marginMin: 60 }, at("06:59"))).toBe("off 21:00-07:00");   // across midnight
    expect(offWhy({ off: "21:00-07:00", tz: "UTC", marginMin: 60 }, at("07:00"))).toBeNull();
    expect(offWhy({ off: "21:00-07:00", tz: "UTC", marginMin: 60 }, at("20:15"))).toBe("off 21:00-07:00 in 45 min, no start within 60 min of it");
    expect(offWhy({ off: "21:00-07:00", tz: "UTC", marginMin: 30 }, at("20:15"))).toBeNull();
    expect(offWhy({ off: "21:00-07:00", tz: "Europe/Berlin", marginMin: 0 }, at("19:30"))).toBe("off 21:00-07:00");   // 21:30 in Berlin (CEST)
  });

  test("the removed per-caller limits are accepted and ignored", async () => {
    const h = harness();
    await ready(h, ["a"], { memAvailMb: 30000, cores: 16 });
    const ids = [submit(h, { maxPerHost: 1, maxRunning: 1 }), submit(h, { maxPerHost: 0 })];
    await agrees(h);
    expect(ids.map((id) => state(h, id))).toEqual(["running", "running"]);
  });

  test("--max-load waits for a host whose load is at most the limit, without holding it", async () => {
    const h = harness();
    await ready(h, ["a"], { cores: 16, load1: 12.34 });
    const id = submit(h, { maxLoad: 8 });
    await agrees(h);
    expect(h.sched.queue([]).queued[0]).toMatchObject({ waiting: "a: load 12.3 > 8", holds: null });
    const small = submit(h);
    await agrees(h);
    expect(state(h, small)).toBe("running");   // not held for the waiting thread
    h.sched.onHeartbeat(hb("a", { cores: 16, load1: 7.5, units: [{ thread: small, epoch: 1, turn: 1, running: true, cpuMs: 1, memPeakMb: 500 }] }));
    await agrees(h);
    expect(state(h, id)).toBe("running");
  });

  test("a turn report gives the host's load over the turn: min, mean and max of its heartbeats", async () => {
    const h = harness();
    await ready(h, ["a"], { load1: 10 });   // before the turn: not counted
    const id = submit(h);
    await agrees(h);
    const unit = [{ thread: id, epoch: 1, turn: 1, running: true, cpuMs: 1, memPeakMb: 500 }];
    for (const load1 of [2, 3.5, 6.5]) h.sched.onHeartbeat(hb("a", { load1, units: unit }));
    h.sched.onTurnEnd(turnEnd("a", id, 1, 1));
    const r = h.reports.pending(null)[0];
    expect(r.load).toEqual({ min: 2, mean: 4, max: 6.5 });
    expect(reportText(r)).toContain("load=2/4/6.5 (min/mean/max)");
  });

  test("a turn report names the paths the worker did not commit", async () => {
    const h = harness();
    await ready(h, ["a"]);
    const id = submit(h);
    await agrees(h);
    h.sched.onTurnEnd(turnEnd("a", id, 1, 1, { skippedNote: "target/shop-app/" }));
    expect(h.reports.pending(null)[0]).toMatchObject({ kind: "turn", isError: false, reason: "not committed, so not pushed: target/shop-app/" });
    expect(h.db.thread(id)!.reason).toBeNull();
  });

  test("paths left uncommitted are named beside any other reason", async () => {
    const note = "; not committed, so not pushed: a.ts";
    for (const [o, reason] of [
      [{ pushed: false, pushError: "boom" }, "push failed: boom"], [{ kind: "killed", result: null }, "killed"], [{ kind: "lost", result: null }, "host-restart: resuming"],
    ] as const) {
      const h = harness();
      await ready(h, ["a"]);
      const id = submit(h);
      await agrees(h);
      h.sched.onTurnEnd(turnEnd("a", id, 1, 1, { ...o, skippedNote: "a.ts" }));
      expect(h.reports.pending(null)[0]!.reason).toBe(reason + note);
    }
  });

  test("a turn end is applied whole or not at all", async () => {
    const h = harness();
    await ready(h, ["a"]);
    const id = submit(h);
    await agrees(h);
    const add = h.reports.add;
    h.reports.add = () => { throw new Error("crash"); };
    expect(() => h.sched.onTurnEnd(turnEnd("a", id, 1, 1))).toThrow("crash");
    h.reports.add = add;
    expect(state(h, id)).toBe("running");
    expect(h.sched.onTurnEnd(turnEnd("a", id, 1, 1))).toBe(true);   // the agent sends it again
    expect(state(h, id)).toBe("idle");
    expect(h.reports.pending(null)).toHaveLength(1);
  });

  test("a submit onto the repo's default branch, or for an unknown runner, is refused", () => {
    const h = harness();
    expect(() => submit(h, { branch: "main" })).toThrow("default branch");
    expect(() => submit(h, { repo: "o/rs", branch: "dev" })).toThrow("default branch");
    expect(() => submit(h, { runner: "gpt" })).toThrow("runner is one of claude, pi, codex, command");
    expect(submit(h, { branch: "feat/x", runner: "pi" })).toBeString();
  });

  test("a thread no host has the memory for is reported, not left waiting as if hosts were busy", async () => {
    const h = harness();
    await ready(h, ["a"]);
    const id = submit(h), at = h.clock.t;
    h.db.run("INSERT INTO threads(id,caller,repo,ref,branch,prompt,state,session_id,created,updated) VALUES('old','c','o/app','main','wd/old','p','done','s',?,?)", at, at);
    h.db.run("INSERT INTO turns(thread,n,epoch,host,started,ended,mem_peak,kind,exit_code,is_error) VALUES('old',1,1,'a',?,?,31000,'exited',0,0)", at, at);
    h.advance(16 * 60_000);
    h.sched.onHeartbeat(hb("a"));
    await agrees(h);
    expect(h.reports.pending("orch:x").map((r) => r.reason)).toEqual([`queued 16 min: a: needs 31000+2048 MB, the host has 32768 MB`]);
    expect(state(h, id)).toBe("queued");
    h.sched.onHeartbeat(hb("a", { diskFreeGb: 0 }));                // what will pass does not hide what never will
    expect(h.sched.queue(hostViews(h.sched)).queued.find((t) => t.id === id)!.waiting).toBe("a: needs 31000+2048 MB, the host has 32768 MB");
  });

  test("a thread queued over 15 min gets one report saying why", async () => {
    const h = harness();
    await ready(h, ["a"], { diskFreeGb: 10 });
    const id = submit(h);
    await h.sched.tick();
    expect(h.reports.pending(null)).toHaveLength(0);
    h.advance(16 * 60_000);
    h.sched.onHeartbeat(hb("a", { diskFreeGb: 10 }));
    await h.sched.tick();
    await h.sched.tick();
    const r = h.reports.pending(null);
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ thread: id, kind: "turn", state: "queued" });
    expect(r[0].reason).toMatch(/^queued 16 min: a: disk/);
  });

  test("a thread queued over 15 min only because hosts are busy gets no report, also when another host lacks its label", async () => {
    const h = harness();
    await ready(h, ["a"], { maxThreads: 1 });
    h.sched.onHeartbeat(hb("b"));
    const first = submit(h, { requires: ["a"] }), id = submit(h, { requires: ["a"] });
    await h.sched.tick(); await h.sched.idle(); await h.sched.tick();
    expect([state(h, first), state(h, id)]).toEqual(["running", "queued"]);
    h.advance(16 * 60_000);
    h.sched.onHeartbeat(hb("a", { maxThreads: 1 })); h.sched.onHeartbeat(hb("b"));
    await h.sched.tick(); await h.sched.tick();
    expect(h.sched.queue(hostViews(h.sched)).queued[0].waiting).toBe("a: full 1/1; b: lacks label a");
    expect(h.reports.pending(null).filter((r) => r.thread === id)).toHaveLength(0);
    // Once nothing can clear by itself (a now under the disk floor too), the report comes.
    h.sched.onHeartbeat(hb("a", { maxThreads: 1, diskFreeGb: 10 }));
    await h.sched.tick();
    const r = h.reports.pending(null).filter((x) => x.thread === id);
    expect(r).toHaveLength(1);
    expect(r[0].reason).toMatch(/^queued 16 min: a: disk 10 GB free, floor 25 GB; b: lacks label a/);
  });

  test("a thread no host has the label for gets the queue-wait report", async () => {
    const h = harness();
    await ready(h, ["a"]);
    const id = submit(h, { requires: ["gpu"] });
    await h.sched.tick();
    h.advance(16 * 60_000);
    h.sched.onHeartbeat(hb("a"));
    await h.sched.tick();
    const r = h.reports.pending(null);
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ thread: id, state: "queued" });
    expect(r[0].reason).toMatch(/^queued 16 min: a: lacks label gpu/);
  });

  test("busy cores up to the load limit do not stop a start: the host takes what fits in its memory and its cores", async () => {
    const h = harness();
    await ready(h, ["a"], { memAvailMb: 100_000, cores: 24, load1: 36 });   // 36 is the 1.5x limit
    const ids = Array.from({ length: 6 }, () => submit(h, { size: "heavy" }));
    await agrees(h);
    expect(ids.map((id) => state(h, id))).toEqual(Array(6).fill("running"));
    expect(h.sched.eligibility("o/app").a).toBe("cpu 24 of 24 cores requested, needs 1");
  });

  test("a start needs its CPU request to fit in the host's cores beside the requests of the turns there", async () => {
    const h = harness();
    await ready(h, ["a"], { memAvailMb: 100_000 });   // 8 cores; a heavy turn with no history requests 4
    const ids = Array.from({ length: 3 }, () => submit(h, { size: "heavy" }));
    const small = submit(h);
    await agrees(h);
    expect([...ids, small].map((id) => state(h, id))).toEqual(["running", "running", "queued", "queued"]);
    const q = h.sched.queue(hostViews(h.sched));
    expect(q.hosts[0].cpuRequested).toBe(8);
    expect(q.queued[0].waiting).toBe("a: cpu 8 of 8 cores requested, needs 4");
    expect(h.agent.started[0].b).toMatchObject({ cpuQuota: 8, cpuWeight: 400 });   // no history: twice the default request of 4
  });

  test("a host short of memory and CPU says both", async () => {
    const h = harness();
    const why = async (o: Parameters<typeof hb>[1]) => { h.sched.onHeartbeat(hb("a", o)); await h.sched.tick(); return h.sched.eligibility("o/app").a; };
    await ready(h, ["a"], { memAvailMb: 3000 });
    expect(await why({ memAvailMb: 3000 })).toBe("memory 3000 MB free, needs 2048+2048");
    expect(await why({ memAvailMb: 3000, load1: 20 })).toBe("memory 3000 MB free, needs 2048+2048, and cpu load 20 on 8 cores, limit 12");
    expect(await why({ memAvailMb: 3000, load1: 20, pressure: { avg10: 90, avg60: 90 } })).toBe("memory 3000 MB free, needs 2048+2048, and cpu pressure 90%, starts below 40%");
    expect(await why({ memAvailMb: 16000, load1: 20 })).toBe("cpu load 20 on 8 cores, limit 12");
  });

  test("a running turn counts the CPU request it started with, after history raises the estimate; one started before est_cpu counts it as it is now", async () => {
    const h = harness();
    await ready(h, ["a"], { memAvailMb: 100_000, cores: 16 });
    const ids = [submit(h, { size: "heavy" }), submit(h, { size: "heavy" })];
    await agrees(h);
    expect(h.db.turn(ids[0], 1)!.est_cpu).toBe(4);   // no history: heavy requests 4
    // Five heavy threads of the repo end that averaged 6 cores: the request is 6 now.
    history(h, "heavy", Array(5).fill([6]));
    expect(h.sched.estimate({ repo: "o/app", size: "heavy" }).cpu).toBe(6);
    const requested = () => hostViews(h.sched)[0].cpuRequested;
    expect(requested()).toBe(8);
    h.db.run("UPDATE turns SET est_cpu=NULL WHERE thread=?", ids[0]);   // a turn started before 0.4.59
    expect(requested()).toBe(10);
  });

  test("a CPU request is the median of the repo's turns' average use; a turn's quota is twice it and its weight 100 per core", async () => {
    const h = harness();
    await ready(h, ["a"], { memAvailMb: 60000 });
    const est = () => h.sched.estimate({ repo: "o/app", size: null });
    for (const avg of [0.5, 0.7, 0.2, 0.4, 1.9]) {
      expect(est()).toMatchObject({ mb: 2048, minMb: 2048, cpu: 1 });   // the default until five turns are measured
      const id = submit(h);
      await h.sched.tick();
      expect(h.agent.started.at(-1)!.b).toMatchObject({ cpuQuota: 2, cpuWeight: 100 });
      h.advance(10_000);
      h.sched.onTurnEnd(turnEnd("a", id, 1, 1));
      h.db.run("UPDATE turns SET cpu_ms=? WHERE thread=?", avg * 10_000, id);
    }
    expect(est().cpu).toBe(0.5);   // the median, 0.5 (the p90 would be 1.9)
    submit(h);
    await h.sched.tick();
    expect(h.agent.started.at(-1)!.b).toMatchObject({ cpuQuota: 1, cpuWeight: 50 });
    expect(h.sched.queue(hostViews(h.sched)).hosts[0].cpuRequested).toBe(0.5);
    expect(h.sched.estimate({ repo: "o/app", size: "heavy" }).cpu).toBe(4);   // each size its own
  });

  test("a turn's quota is at most the host's cores", async () => {
    const h = harness();
    await ready(h, ["a"], { memAvailMb: 100_000, cores: 8 });
    history(h, "heavy", Array(5).fill([5.5]));
    submit(h, { size: "heavy" });
    await h.sched.tick();
    expect(h.agent.started.at(-1)!.b).toMatchObject({ cpuQuota: 8, cpuWeight: 550 });   // 2 x 5.5 is 11, over the 8 cores
  });

  test("a heavy turn's quota is at least twice the heavy default, at most the host's cores; request and weight stay measured", async () => {
    const h = harness();
    await ready(h, ["a"], { memAvailMb: 100_000, cores: 12 });
    history(h, "heavy", Array(5).fill([1]));
    history(h, null, Array(5).fill([1]));
    const heavy = submit(h, { size: "heavy" }), small = submit(h);
    await h.sched.tick();
    expect(h.agent.started.map((s) => s.b)).toMatchObject([{ cpuQuota: 8, cpuWeight: 100 }, { cpuQuota: 2, cpuWeight: 100 }]);   // small: 2x its 1
    expect(h.db.turn(heavy, 1)).toMatchObject({ est_cpu: 1, cpu_max: 8 });
    expect(h.db.turn(small, 1)).toMatchObject({ est_cpu: 1, cpu_max: 2 });
    expect(hostViews(h.sched)[0].cpuRequested).toBe(2);   // admission counts the requests, not the quota
    const h6 = harness();
    await ready(h6, ["a"], { memAvailMb: 100_000, cores: 6 });
    submit(h6, { size: "heavy" });
    await h6.sched.tick();
    expect(h6.agent.started[0].b).toMatchObject({ cpuQuota: 6, cpuWeight: 400 });
  });

  test("a command's quota is at least half the host's cores; its request and weight stay measured, without short and idle runs", async () => {
    const h = harness();
    await ready(h, ["a"], { memAvailMb: 100_000, cores: 12, runners: ["command"], turns: [] });
    const old = (id: string, sec: number, avg: number) => {
      h.db.run("INSERT INTO threads(id, caller, repo, runner, state) VALUES(?, 'c', 'o/app', 'command', 'done')", id);
      h.db.run("INSERT INTO turns(thread, n, epoch, host, started, ended, cpu_ms) VALUES(?, 1, 1, 'a', 0, ?, ?)", id, sec * 1000, avg * sec * 1000);
    };
    const cpu = () => h.sched.estimate({ repo: "o/app", size: null, runner: "command", mem_mb: 1024 }).cpu;
    for (let i = 0; i < 20; i++) { old(`poll${i}`, 600, 0.01); old(`short${i}`, 59, 0.4); }
    expect(cpu()).toBe(1);   // none of them counts: the default
    for (let i = 0; i < 5; i++) old(`build${i}`, 60, 1.5);
    expect(cpu()).toBe(1.5);
    const id = submit(h, { runner: "command" });
    await h.sched.tick();
    expect(h.agent.started[0].b).toMatchObject({ cpuQuota: 6, cpuWeight: 150 });
    expect(h.db.turn(id, 1)).toMatchObject({ est_cpu: 1.5, cpu_max: 6 });
    expect(hostViews(h.sched)[0].cpuRequested).toBe(1.5);
  });

  test("a CPU request takes one sample per thread, so one thread's idle follow-ups do not set the median", async () => {
    const h = harness();
    const idle = Array(10).fill(0.02);
    history(h, "heavy", [[4, ...idle], [4], [4], [4]]);
    expect(h.sched.estimate({ repo: "o/app", size: "heavy" }).cpu).toBe(4);   // 4 threads: still the default
    history(h, null, [[4, ...idle], [4], [3, 5], [4], [0.4]]);
    // Per turn the median of 15 turns would be 0.02; per thread (CPU time over run time) it is 3.5, 4, 4, 4, 0.4 -> 4.
    expect(h.sched.estimate({ repo: "o/app", size: null }).cpu).toBe(4);
  });

  test("an even count of turns takes the mean of the middle two as the median request", async () => {
    const h = harness();
    await ready(h, ["a"], { memAvailMb: 60000, cores: 16 });
    for (const avg of [5.5, 8.4, 1.1, 5.9, 10.9, 3.4]) {
      const id = submit(h);
      await h.sched.tick();
      h.advance(10_000);
      h.sched.onTurnEnd(turnEnd("a", id, 1, 1));
      h.db.run("UPDATE turns SET cpu_ms=? WHERE thread=?", avg * 10_000, id);
    }
    expect(h.sched.estimate({ repo: "o/app", size: null }).cpu).toBe(6);   // (5.5 + 5.9) / 2 = 5.7, up to the half core; the p90 gave 11
  });


  test("equal hosts take turns: a host's score is split over the turns already on it", async () => {
    const h = harness();
    await ready(h, ["a"], { memAvailMb: 30000 });
    await ready(h, ["b"], { memAvailMb: 30000 });
    const t1 = submit(h), t2 = submit(h);
    await agrees(h);
    expect([h.db.thread(t1)!.host, h.db.thread(t2)!.host].sort()).toEqual(["a", "b"]);
  });

  test("estimates keep each size's own history: a small review is not sized like the repo's heavy builds", async () => {
    const h = harness();
    await ready(h, ["a"], { memAvailMb: 60000 });
    const b = submit(h, { size: "heavy" });
    await h.sched.tick();
    h.sched.onTurnEnd(turnEnd("a", b, 1, 1, { memPeakMb: 12000 }));
    expect(h.sched.estimate({ repo: "o/app", size: "heavy" }).mb).toBe(15000);
    expect(h.sched.estimate({ repo: "o/app", size: "small" }).mb).toBe(2048);
    expect(h.sched.estimate({ repo: "o/app", size: null }).mb).toBe(2048);   // no size is small
  });

  test("billing is session unless a thread asks for api, and the start always says which", async () => {
    const h = harness();
    await ready(h, ["a"], { memAvailMb: 60000 });
    const plain = submit(h), api = submit(h, { billing: "api" });
    await h.sched.tick();
    expect(h.db.thread(plain)!.billing).toBe("session");
    const sent = (id: string) => h.agent.started.find((s) => s.b.thread === id)!.b.billing;
    expect(sent(plain)).toBe("session");   // explicit: an agent before 0.4.11 reads a missing billing as api
    expect(sent(api)).toBe("api");
  });

  test("effort is stored and sent only when a thread asks for it; an unknown one is refused", async () => {
    const h = harness();
    await ready(h, ["a"], { memAvailMb: 60000 });
    const plain = submit(h), hard = submit(h, { effort: "xhigh" });
    await h.sched.tick();
    const sent = (id: string) => h.agent.started.find((s) => s.b.thread === id)!.b.effort;
    expect(sent(plain)).toBeUndefined();
    expect(sent(hard)).toBe("xhigh");
    expect(() => submit(h, { effort: "huge" as any })).toThrow("effort is one of");
    expect(() => submit(h, { tag: "--size=heavy" })).toThrow('tag "--size=heavy" starts with "-"');
  });

  test("placement prefers the host it would run fastest on, then the one with more memory to spare", async () => {
    const h = harness();
    await ready(h, ["a"], { memAvailMb: 30000, cpuScore: 200 });
    await ready(h, ["b"], { memAvailMb: 9000, cpuScore: 300 });
    const t1 = submit(h);
    await agrees(h);
    expect(h.db.thread(t1)!.host).toBe("b");   // faster, though a has more memory
    h.sched.onHeartbeat(hb("b", { memAvailMb: 9000, cpuScore: 300, load1: 7.9 }));   // b's cores are taken: it would get a sliver
    const t2 = submit(h);
    await agrees(h);
    expect(h.db.thread(t2)!.host).toBe("a");
    h.sched.onHeartbeat(hb("b", { memAvailMb: 40000, cpuScore: 205 }));   // within 5% of a: more memory wins
    const t3 = submit(h);
    await agrees(h);
    expect(h.db.thread(t3)!.host).toBe("b");
  });

  test("the first thread that fits nowhere holds the host its running turns will free; later ones start elsewhere", async () => {
    const h = harness();
    await ready(h, ["a"], { memAvailMb: 20000 });
    const t1 = submit(h);
    await agrees(h);
    const unit = [{ thread: t1, epoch: 1, turn: 1, running: true, cpuMs: 1, memPeakMb: 6000 }];
    h.sched.onHeartbeat(hb("a", { memAvailMb: 5000, units: unit }));
    const big = submit(h, { size: "heavy" }), small = submit(h);   // big needs 8192+2048; small needs 2048+2048
    await agrees(h);
    // small fits on a now, but once t1 ends big would have 5000+6000-8192-2048 = 760 MB to spare, less than small needs.
    expect([state(h, big), state(h, small)]).toEqual(["queued", "queued"]);
    const q = h.sched.queue([]);
    expect(q.queued.map((e) => e.holds)).toEqual(["a", null]);
    expect(q.queued[1].waiting).toBe(`a: held for ${big}`);
    await ready(h, ["b"], { memAvailMb: 5000 });
    await agrees(h);
    expect(h.db.thread(small)!.host).toBe("b");    // small work flows past on another host
    h.sched.onTurnEnd(turnEnd("a", t1, 1, 1, { memPeakMb: 6000 }));
    h.sched.onHeartbeat(hb("a", { memAvailMb: 19000 }));
    await agrees(h);
    expect(h.db.thread(big)!.host).toBe("a");
  });

  test("a held host takes a small thread whose memory the holder can spare, and keeps a thread slot for the holder", async () => {
    const h = harness();
    await ready(h, ["a"], { memAvailMb: 20000 });
    const t1 = submit(h);
    await agrees(h);
    const unit = [{ thread: t1, epoch: 1, turn: 1, running: true, cpuMs: 1, memPeakMb: 6000 }];
    h.sched.onHeartbeat(hb("a", { memAvailMb: 9000, units: unit }));
    // Once t1 ends big has 9000+6000-8192-2048 = 4760 MB to spare: two smalls of 2048. A third fits a now (9000-4096-2048
    // = 2856 >= 2048) but would leave big short.
    const big = submit(h, { size: "heavy" }), s1 = submit(h), s2 = submit(h), s3 = submit(h);
    await agrees(h);
    expect([big, s1, s2, s3].map((t) => state(h, t))).toEqual(["queued", "running", "running", "queued"]);
    expect(h.sched.queue([]).queued[0].holds).toBe("a");
    const g = harness();
    await ready(g, ["a"], { memAvailMb: 20000, maxThreads: 2 });
    const u1 = submit(g);
    await agrees(g);
    g.sched.onHeartbeat(hb("a", { memAvailMb: 9000, maxThreads: 2, units: [{ thread: u1, epoch: 1, turn: 1, running: true, cpuMs: 1, memPeakMb: 8192 }] }));
    const gbig = submit(g, { size: "heavy" }), gs = submit(g);
    await agrees(g);
    expect([state(g, gbig), state(g, gs)]).toEqual(["queued", "queued"]);   // the last slot stays for gbig
  });

  test("a thread no host could ever fit holds nothing", async () => {
    const h = harness();
    await ready(h, ["a"], { memAvailMb: 5000 });
    const big = submit(h, { size: "heavy" }), small = submit(h);
    await agrees(h);
    expect([state(h, big), state(h, small)]).toEqual(["queued", "running"]);
    expect(h.sched.queue([]).queued[0].holds).toBeNull();
  });

  test("reservations: a running turn holds the part of its estimate it has not used yet, however long it has run", async () => {
    const h = harness();
    await ready(h, ["a"], { memAvailMb: 5000 });   // fits one small (2048+2048) but not two
    const t1 = submit(h), t2 = submit(h);
    await agrees(h);
    expect([state(h, t1), state(h, t2)]).toEqual(["running", "queued"]);
    const unit = (memPeakMb: number) => [{ thread: t1, epoch: 1, turn: 1, running: true, cpuMs: memPeakMb, memPeakMb }];
    h.advance(10 * 60_000); h.sched.onHeartbeat(hb("a", { memAvailMb: 5000, units: unit(500) }));
    await agrees(h);
    expect(state(h, t2)).toBe("queued");             // 5000 - (2048-500) - 2048 < 2048: t1 may still grow into its estimate
    h.sched.onHeartbeat(hb("a", { memAvailMb: 5000, units: unit(2048) }));
    await agrees(h);
    expect(state(h, t2)).toBe("running");            // t1 has reached its estimate, so what the probe shows is what is left
  });

  test("the size hint is a floor under the p90 of past peaks, so light turns cannot shrink a heavy thread's memory cap", async () => {
    const h = harness();
    await ready(h, ["a"], { memAvailMb: 30000 });
    const light = submit(h);
    await h.sched.tick();
    h.sched.onTurnEnd(turnEnd("a", light, 1, 1, { memPeakMb: 265 }));
    const heavy = submit(h, { size: "heavy" }), small = submit(h);
    await h.sched.tick();
    expect(h.db.turn(heavy, 1)).toMatchObject({ est_mb: 8192, mem_max: 16384 });
    expect(h.db.turn(small, 1)).toMatchObject({ est_mb: 2048, mem_max: 4096 });
  });

  test("the first successful heavy turn replaces the cold floor", async () => {
    const h = harness();
    await ready(h, ["a"], { memAvailMb: 30000 });
    const peaks = [4000, 3000, 4300, 900, 3500];
    for (const [i, mb] of peaks.entries()) {
      expect(h.sched.estimate({ repo: "o/app", size: "heavy" }).mb).toBe([8192,5000,5000,5375,5375][i]);
      const t = submit(h, { size: "heavy" });
      await h.sched.tick();
      h.sched.onTurnEnd(turnEnd("a", t, 1, 1, { memPeakMb: mb }));
    }
    expect(h.sched.estimate({ repo: "o/app", size: "heavy" }).mb).toBe(5375);
    const next = submit(h, { size: "heavy" });
    await h.sched.tick();
    expect(h.db.turn(next, 1)).toMatchObject({ est_mb: 5375, mem_max: 16384 });   // placed by the estimate, capped by the hint
  });

  test("most free memory after the estimate wins; priority then FIFO ordering", async () => {
    const h = harness();
    await ready(h, ["a"], { memAvailMb: 10000 });
    await ready(h, ["b"], { memAvailMb: 12000 });
    const lo = submit(h);
    h.advance(10);
    const hi = submit(h, { priority: true });
    await agrees(h);
    expect(h.agent.started.map((s) => [s.b.thread, s.host])).toEqual([[hi, "b"], [lo, "a"]]);
  });

  test("p90 of past peaks replaces the default, and an OOM raises the next estimate", async () => {
    const h = harness();
    await ready(h, ["a"], { memAvailMb: 30000 });
    const t1 = submit(h);
    await h.sched.tick();
    h.sched.onTurnEnd(turnEnd("a", t1, 1, 1, { memPeakMb: 6000 }));
    const t2 = submit(h);
    await h.sched.tick();
    expect(h.db.turn(t2, 1)!.est_mb).toBe(7500);
    const line = JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "bun -e 'for(;;)a.push(1)'" } }] } });
    h.sched.onEvents({ host: "a", thread: t2, epoch: 1, turn: 1, offset: 0, lines: [line], nextOffset: line.length + 1 });
    h.sched.onTurnEnd(turnEnd("a", t2, 1, 1, { kind: "oom", result: null, memPeakMb: 100 }));
    expect(state(h, t2)).toBe("failed");
    expect(h.db.thread(t2)!.reason).toBe("oom: the turn reached its 15000 MB memory cap (2x its 7500 MB estimate; the host's free memory is not the limit)"
      + "; running: Bash: bun -e 'for(;;)a.push(1)'");
    const t3 = submit(h);
    await h.sched.tick();
    expect(h.db.turn(t3, 1)!.est_mb).toBeGreaterThan(6000);
  });

  test("a host's name is a label, so requires pins a thread to that host", async () => {
    const h = harness();
    await ready(h, ["a"], { memAvailMb: 30000 });
    await ready(h, ["b"], { memAvailMb: 9000 });
    const pinned = submit(h, { requires: ["b"] }), free = submit(h);
    await agrees(h);
    expect(h.db.thread(pinned)!.host).toBe("b");
    expect(h.db.thread(free)!.host).toBe("a");   // most free memory
    h.cfg.repos["o/rs"].requires = ["b"];   // a repo's requires apply to each of its threads
    const rs = submit(h, { repo: "o/rs" });
    await agrees(h);
    expect(h.db.thread(rs)!.host).toBe("b");
  });

  test("refused hosts (login problem) never get work", async () => {
    const h = harness();
    await ready(h, ["a"], { loginOk: false });
    const id = submit(h);
    await agrees(h);
    expect(state(h, id)).toBe("queued");
  });

  test("unreachable agent rolls back to queued; a rejecting agent fails the thread with a final report", async () => {
    const h = harness();
    await ready(h, ["a"]);
    h.agent.down.add("a");
    const id = submit(h);
    await h.sched.tick();
    expect(h.db.thread(id)).toMatchObject({ state: "queued", host: null, turns: 0 });
    expect(h.db.get("SELECT 1 FROM turns WHERE thread=?", id)).toBeNull();
    expect(h.agent.stopped).toEqual([{ host: "a", b: { thread: id, epoch: 1 } }]);   // the reply may be what was lost: a turn that did start is stopped
    h.agent.down.clear(); h.agent.rejectStart = "no such repo";
    await h.sched.tick();
    expect(state(h, id)).toBe("failed");
    const r = h.reports.pending("orch:x");
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ kind: "final", state: "failed", isError: true, reason: "no such repo" });
  });

  test("rate_limit_event rejected holds starts until reset and is reported", async () => {
    const h = harness();
    await ready(h, ["a"]);
    const t1 = submit(h, { billing: "session" });
    await h.sched.tick();
    const reset = Math.floor(h.clock.t / 1000) + 600;
    const line = JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: reset } });
    expect(h.sched.onEvents({ host: "a", thread: t1, epoch: 1, turn: 1, offset: 0, lines: [line], nextOffset: line.length + 1 })).toEqual({ committed: line.length + 1 });
    expect(h.reports.pending("orch:x")[0].reason).toContain("held");
    const t2 = submit(h, { billing: "session" });
    await h.sched.tick();
    expect(state(h, t2)).toBe("queued");
    h.advance(601_000); h.sched.onHeartbeat(hb("a"));
    await h.sched.tick();
    expect(state(h, t2)).toBe("running");
    const t3 = submit(h);   // api-billed: never waits on the subscription's hold
    await h.sched.tick();
    expect(state(h, t3)).toBe("running");
  });

  test("a rejected window with the overage allowed (usage credits) holds nothing", async () => {
    const h = harness();
    await ready(h, ["a"]);
    const t1 = submit(h, { billing: "session" });
    await h.sched.tick();
    const line = JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: Math.floor(h.clock.t / 1000) + 600, overageStatus: "allowed", isUsingOverage: true } });
    h.sched.onEvents({ host: "a", thread: t1, epoch: 1, turn: 1, offset: 0, lines: [line], nextOffset: line.length + 1 });
    expect(h.sched.holdOf("")).toBe(0);
    const t2 = submit(h, { billing: "session" });
    await h.sched.tick();
    expect(state(h, t2)).toBe("running");
  });
});

describe("Claude accounts", () => {
  const limit = (h: H, host: string, id: string, epoch: number, turn: number) => {
    const line = JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: Math.floor(h.clock.t / 1000) + 600 } });
    h.sched.onEvents({ host, thread: id, epoch, turn, offset: 0, lines: [line], nextOffset: line.length + 1 });
  };
  const acct = (h: H, id: string) => h.agent.started.filter((s) => s.b.thread === id).at(-1)!.b.account;

  test("turns spread over the accounts, and a limit holds only its own account", async () => {
    const h = harness();
    await ready(h, ["a"], { accounts: ["x", "y"], loginOk: false });   // the tokens stand in for the host's login
    const t1 = submit(h, { billing: "session" });
    await h.sched.tick();
    h.advance(10);
    const t2 = submit(h, { billing: "session" });
    await h.sched.tick();
    expect([acct(h, t1), acct(h, t2)]).toEqual(["x", "y"]);
    limit(h, "a", t1, 1, 1);
    expect(h.reports.pending("orch:x").at(-1)!.reason).toContain("account x held until");
    expect(h.db.meta("hold_until")).toBeNull();
    h.sched.onTurnEnd(turnEnd("a", t1, 1, 1));
    h.sched.send(t1, "more");   // its account is held: the follow-up moves to the free one
    const t3 = submit(h, { billing: "session" });
    await h.sched.tick();
    expect([acct(h, t1), acct(h, t3)]).toEqual(["y", "y"]);
    const api = submit(h, { billing: "api" });
    await h.sched.tick();
    expect(acct(h, api)).toBeUndefined();
    limit(h, "a", t3, 1, 1);
    const t4 = submit(h, { billing: "session" });
    await h.sched.tick();
    expect(state(h, t4)).toBe("queued");
    expect(h.sched.queue(hostViews(h.sched)).queued[0].waiting).toMatch(/^a: usage-limit hold: x until .*, y until /);
    h.advance(601_000); h.sched.onHeartbeat(hb("a", { accounts: ["x", "y"], loginOk: false }));
    await h.sched.tick();
    expect(state(h, t4)).toBe("running");
  });

  test("a follow-up keeps its account while it is free; a host without tokens uses its own login", async () => {
    const h = harness();
    await ready(h, ["a"], { accounts: ["x", "y"] });
    const t1 = submit(h, { billing: "session", requires: ["a"] });
    await h.sched.tick();
    h.sched.onTurnEnd(turnEnd("a", t1, 1, 1));
    h.advance(10);
    const t2 = submit(h, { billing: "session", requires: ["a"] });   // takes y, so x is now the least recently used
    await h.sched.tick();
    h.advance(10);
    h.sched.send(t1, "more");
    await h.sched.tick();
    expect([acct(h, t1), acct(h, t2)]).toEqual(["x", "y"]);
    await ready(h, ["b"]);
    const t3 = submit(h, { billing: "session", requires: ["b"] });
    await h.sched.tick();
    expect(acct(h, t3)).toBeUndefined();
    expect(h.db.thread(t3)!.account).toBeNull();
  });
});

describe("events and turn end", () => {
  test("events apply exactly once; gaps and stale epochs are refused", async () => {
    const h = harness();
    await ready(h, ["a"]);
    const id = submit(h);
    await h.sched.tick();
    const ev = (offset: number, next: number, epoch = 1) => ({ host: "a", thread: id, epoch, turn: 1, offset, lines: ["x"], nextOffset: next });
    expect(h.sched.onEvents(ev(0, 10))).toEqual({ committed: 10 });
    expect(h.sched.onEvents(ev(0, 10))).toEqual({ committed: 10 });      // resend
    expect(h.sched.onEvents(ev(50, 60))).toEqual({ committed: 10 });     // gap: agent must resend from 10
    expect(h.db.all("SELECT * FROM events WHERE thread=?", id)).toHaveLength(1);
    expect(h.sched.onEvents(ev(10, 20, 0))).toBeNull();
  });

  test("turn end: idle + turn report, cost is the difference of cumulative totals", async () => {
    const h = harness();
    await ready(h, ["a"]);
    const id = submit(h, { tag: "T1" });
    await h.sched.tick();
    expect(h.sched.onTurnEnd(turnEnd("a", id, 1, 1))).toBe(true);
    expect(h.sched.onTurnEnd(turnEnd("a", id, 1, 1))).toBe(true);        // retried delivery is harmless
    expect(h.reports.pending("orch:x")).toHaveLength(1);
    const t = h.db.thread(id)!;
    expect(t).toMatchObject({ state: "idle", head: "abc123", cost: 1, last_message: "done" });
    h.sched.send(id, "more");
    await h.sched.tick();
    expect(h.agent.started[1].b).toMatchObject({ resume: true, turn: 2, epoch: 2, prompt: "more", sessionId: t.session_id });
    h.sched.onTurnEnd(turnEnd("a", id, 2, 2, { result: { isError: false, text: "again", totalCostUsd: 2.5, durationMs: 1000 } }));
    const rs = h.reports.pending("orch:x");
    expect(rs[1]).toMatchObject({ kind: "turn", tag: "T1", turnCostUsd: 1.5, message: "again", pushed: true });
    expect(rs[1].turnSeconds).toBe((h.clock.t - h.db.turn(id, 2)!.started) / 1000);   // wall time, not claude's duration_ms
  });

  test("launch-failed, timeout and is_error are reported with their reasons", async () => {
    const h = harness();
    await ready(h, ["a"]);
    const a = submit(h), b = submit(h), c = submit(h);
    await h.sched.tick();
    h.sched.onTurnEnd(turnEnd("a", a, 1, 1, { kind: "launch-failed", result: null, stderrTail: "Not logged in" }));
    h.sched.onTurnEnd(turnEnd("a", b, 1, 1, { kind: "timeout", result: null }));
    h.sched.onTurnEnd(turnEnd("a", c, 1, 1, { result: { isError: true, text: "boom", totalCostUsd: 0, durationMs: 1 }, stderrTail: "err" }));
    expect([state(h, a), state(h, b), state(h, c)]).toEqual(["failed", "failed", "idle"]);
    expect(h.db.thread(a)!.reason).toBe("Not logged in");
    expect(h.db.thread(b)!.reason).toBe("cap: runtime limit reached");
    expect(h.reports.pending("orch:x").map((r) => r.isError)).toEqual([true, true, true]);
  });
});

describe("loss, sleep, stall", () => {
  test("a restarted coordinator counts a host's silence from its own start, not across its downtime", async () => {
    const h = harness();
    await ready(h, ["a"]);
    const id = submit(h);
    await h.sched.tick();
    h.advance(130_000);   // the coordinator was down this long
    const { Scheduler } = await import("../../src/coord/scheduler");
    const fresh = new Scheduler(h.db, h.cfg, h.agent, h.reports, () => h.clock.t), restart = h.clock.t;
    await fresh.tick();
    expect([h.db.host("a")!.state, h.db.thread(id)!.state]).toEqual(["ok", "running"]);
    h.advance(121_000);   // and now really silent
    await fresh.tick();
    expect(h.db.host("a")).toMatchObject({ state: "lost", reason: `no heartbeat since ${new Date(restart).toISOString()}` });
  });

  test("a linux host silent past lostAfterSec: its turns end, epoch stale, reconnecting agent told to stop, the thread resumes there", async () => {
    const h = harness();
    await ready(h, ["a"]);
    const id = submit(h);
    await h.sched.tick();
    h.advance(121_000);
    await h.sched.tick();
    expect(h.db.host("a")!.state).toBe("lost");
    expect(h.db.thread(id)).toMatchObject({ state: "idle", epoch: 2 });
    expect(h.reports.pending("orch:x")[0]).toMatchObject({ kind: "turn", state: "idle", reason: "host-restart: resuming" });
    await h.sched.tick();
    expect(h.agent.started).toHaveLength(1);   // the resume waits for the host
    // the host comes back still running the old epoch
    const reply = h.sched.onHeartbeat(hb("a", { units: [{ thread: id, epoch: 1, turn: 1, running: true, cpuMs: 5, memPeakMb: 1 }] }));
    expect(reply.stop).toEqual([{ thread: id, epoch: 1 }]);
    expect(h.sched.onTurnEnd(turnEnd("a", id, 1, 1))).toBe(true);        // already ended: ignored, nothing is double-applied
    expect(h.reports.pending("orch:x")).toHaveLength(1);
    // ended and the epoch moved on: a 409, so the agent drops the turn instead of resending the same batch forever
    expect(h.sched.onEvents({ host: "a", thread: id, epoch: 1, turn: 1, offset: 0, lines: ["x"], nextOffset: 2 })).toBeNull();
    expect(h.db.host("a")!.state).toBe("ok");
    await h.sched.tick();
    expect(h.agent.started[1]).toMatchObject({ host: "a", b: { thread: id, epoch: 3, resume: true } });
  });

  test("a darwin host goes asleep, not lost: one host-asleep report, placement skips it, wake clears it", async () => {
    const h = harness();
    await ready(h, ["a"], { os: "darwin" });
    const id = submit(h);
    await h.sched.tick();
    h.advance(121_000);
    await h.sched.tick(); await h.sched.tick();
    expect(h.db.host("a")!.state).toBe("asleep");
    expect(state(h, id)).toBe("running");
    const rs = h.reports.pending("orch:x");
    expect(rs).toHaveLength(1);
    expect(rs[0]).toMatchObject({ kind: "turn", reason: "host-asleep", state: "running" });
    const q = submit(h);
    await h.sched.tick();
    expect(state(h, q)).toBe("queued");
    h.sched.onHeartbeat(hb("a", { os: "darwin" }));
    expect(h.db.thread(id)!.reason).toBeNull();
    await h.sched.tick();
    expect(state(h, q)).toBe("running");
  });

  test("asleep for more than 6 h becomes lost: the turn ends and resumes when the host is back", async () => {
    const h = harness();
    await ready(h, ["a"], { os: "darwin" });
    const id = submit(h);
    await h.sched.tick();
    h.advance(6 * 3600_000 + 1000);
    await h.sched.tick();
    expect(state(h, id)).toBe("idle");
    expect(h.db.all("SELECT 1 FROM sends WHERE thread=?", id)).toHaveLength(1);
  });

  test("stall: no events and no real cpu use for stallMin; work keeps it alive", async () => {
    const h = harness();
    await ready(h, ["a"]);
    const busy = submit(h), dead = submit(h);
    await h.sched.tick();
    const unit = (t: string, cpu: number) => ({ thread: t, epoch: 1, turn: 1, running: true, cpuMs: cpu, memPeakMb: 10 });
    for (let i = 1; i <= 5; i++) {
      h.advance(5 * 60_000);
      h.sched.onHeartbeat(hb("a", { units: [unit(busy, i * 60_000), unit(dead, 0)] }));   // 0.2 cores
      await h.sched.tick();
    }
    expect(state(h, busy)).toBe("running");
    expect(state(h, dead)).toBe("stalled");
    expect(h.agent.stopped).toEqual([{ host: "a", b: { thread: dead, epoch: 1 } }]);
    expect(h.reports.pending("orch:x")[0]).toMatchObject({ state: "stalled", kind: "final" });
  });
});

describe("overload: CPU pressure", () => {
  const P = (avg10: number, avg60 = avg10) => ({ avg10, avg60 });
  const unit = (t: string, cpu: number, paused = false) => ({ thread: t, epoch: 1, turn: 1, running: true, cpuMs: cpu, memPeakMb: 10, paused });

  test("starts wait for pressure under pressureStart and for a heartbeat after the host's last start; load is ignored", async () => {
    const h = harness();
    await ready(h, ["a"], { pressure: P(50), load1: 100, memAvailMb: 30000 });
    const one = submit(h), two = submit(h);
    await agrees(h);
    expect(state(h, one)).toBe("queued");
    expect(h.sched.queue(hostViews(h.sched)).queued[0].waiting).toBe("a: cpu pressure 50%, starts below 40%");
    h.advance(15_000); h.sched.onHeartbeat(hb("a", { pressure: P(10), load1: 100, memAvailMb: 30000 }));
    await agrees(h);
    expect([state(h, one), state(h, two)]).toEqual(["running", "queued"]);
    expect(h.sched.queue(hostViews(h.sched)).queued[0].waiting).toBe("a: waiting for a heartbeat after its last start");
    h.advance(15_000); h.sched.onHeartbeat(hb("a", { pressure: P(10), memAvailMb: 30000, units: [unit(one, 0)] }));
    await agrees(h);
    expect(state(h, two)).toBe("running");
  });

  test("sustained pressure pauses the lowest-priority, busiest turn, one per pacingSec, never the last; low pressure resumes them first", async () => {
    const h = harness();
    await ready(h, ["a"], { memAvailMb: 30000 });
    const lo1 = submit(h), lo2 = submit(h), hi = submit(h, { priority: true });
    await h.sched.tick();
    const beat = (p: ReturnType<typeof P>, cpu: number, paused: string[] = []) =>
      h.sched.onHeartbeat(hb("a", { pressure: p, memAvailMb: 30000, units: [unit(lo1, cpu), unit(lo2, 2 * cpu), unit(hi, 4 * cpu)].map((u) => ({ ...u, paused: paused.includes(u.thread) })) }));
    beat(P(10), 0);
    h.advance(10_000);
    let r = beat(P(95, 90), 10_000);                 // lo2 used 2 cores, lo1 1, hi 4: lo2 is the lowest priority's busiest
    expect(r.pause).toEqual([{ thread: lo2, epoch: 1 }]);
    h.advance(10_000);
    r = beat(P(95, 90), 20_000);
    expect(r.pause).toEqual([{ thread: lo2, epoch: 1 }]);   // resent until the agent reports it paused; no second pause yet
    const late = submit(h);
    h.advance(60_000); r = beat(P(95, 90), 30_000, [lo2]);
    expect(r.pause).toEqual([{ thread: lo1, epoch: 1 }]);
    h.advance(60_000); r = beat(P(95, 90), 40_000, [lo1, lo2]);
    expect(r.pause).toEqual([]);                    // hi keeps running
    expect(h.sched.queue(hostViews(h.sched)).hosts[0]).toMatchObject({ paused: 2, threads: expect.arrayContaining([expect.objectContaining({ id: hi, paused: false }), expect.objectContaining({ id: lo2, paused: true })]) });
    h.advance(25 * 60_000); r = beat(P(95, 90), 50_000, [lo1, lo2]);
    await h.sched.tick();
    expect([state(h, lo1), state(h, lo2), state(h, late)]).toEqual(["running", "running", "queued"]);   // paused is not stalled
    expect(h.sched.queue(hostViews(h.sched)).queued[0].waiting).toBe("a: 2 paused turns resume first");
    h.advance(60_000); r = beat(P(20, 60), 60_000, [lo1, lo2]);
    expect(r.resume).toEqual([{ thread: lo2, epoch: 1 }]);      // paused longest first among equal priority
    h.advance(60_000); r = beat(P(20, 60), 70_000, [lo1]);
    expect(r.resume).toEqual([{ thread: lo1, epoch: 1 }]);
  });

  test("far over pressure, turns pause together until what the rest use fits in the cores", async () => {
    const h = harness();
    await ready(h, ["a"], { memAvailMb: 60000, cores: 4 });
    const ids = Array.from({ length: 4 }, () => submit(h));
    await h.sched.tick();
    const beat = (p: ReturnType<typeof P>, ms: number[], paused: string[] = []) =>
      h.sched.onHeartbeat(hb("a", { pressure: p, cores: 4, memAvailMb: 60000, units: ids.map((t, i) => ({ ...unit(t, ms[i]), paused: paused.includes(t) })) }));
    beat(P(10), [0, 0, 0, 0]);
    h.advance(10_000);
    const r = beat(P(99), [40_000, 30_000, 20_000, 10_000]);   // 4, 3, 2 and 1 cores: 10 on 4
    expect(r.pause).toEqual([{ thread: ids[0], epoch: 1 }, { thread: ids[1], epoch: 1 }]);   // 3 left
    h.advance(60_000);
    const pz = [ids[0], ids[1]];
    expect(beat(P(30), [40_000, 30_000, 170_000, 70_000], pz).resume).toEqual([]);   // 2.5 + 1 in use: a 1-core request does not fit
    h.advance(60_000);
    expect(beat(P(30), [40_000, 30_000, 230_000, 130_000], pz).resume).toEqual([{ thread: ids[0], epoch: 1 }]);   // 1 + 1
  });
});

describe("overload: pause log", () => {
  const P = (avg10: number, avg60 = avg10) => ({ avg10, avg60 });
  const unit = (t: string, cpu: number, paused = false) => ({ thread: t, epoch: 1, turn: 1, running: true, cpuMs: cpu, memPeakMb: 10, paused });
  // Two turns on host a; `busy` uses more CPU, so sustained pressure pauses it.
  async function two() {
    const h = harness();
    await ready(h, ["a"], { memAvailMb: 30000 });
    const calm = submit(h), busy = submit(h);
    await h.sched.tick();
    const beat = (p: ReturnType<typeof P>, cpu: number, paused: string[] = []) =>
      h.sched.onHeartbeat(hb("a", { pressure: p, memAvailMb: 30000, units: [unit(calm, cpu), unit(busy, 3 * cpu)].map((u) => ({ ...u, paused: paused.includes(u.thread) })) }));
    beat(P(10), 0);
    h.advance(10_000);
    expect(beat(P(95, 90), 10_000).pause).toEqual([{ thread: busy, epoch: 1 }]);
    return { h, calm, busy, beat, status: async (id: string) => (await (await makeHandler(h.sched, h.reports)(new Request(`http://x/threads/${id}`, { headers: { authorization: "Bearer ct" } }))).json()) as any };
  }

  test("pause then resume: the turn report and the thread's status carry each interval and the total", async () => {
    const { h, calm, busy, beat, status } = await two();
    const t0 = h.clock.t;
    expect(await status(busy)).toMatchObject({ pausedSec: 0, pauses: [{ start: t0, end: t0 }] });   // open: ends now
    h.advance(90_000);
    expect(beat(P(10), 20_000, [busy]).resume).toEqual([{ thread: busy, epoch: 1 }]);
    const t1 = h.clock.t;
    h.advance(60_000);
    h.sched.onTurnEnd(turnEnd("a", busy, 1, 1));
    const r = h.reports.pending("orch:x").find((x) => x.thread === busy)!;
    expect(r).toMatchObject({ kind: "turn", pausedSec: 90, pauses: [{ start: t0, end: t1 }] });
    expect(reportText(r)).toContain("paused=90s");
    h.advance(600_000);
    expect(await status(busy)).toMatchObject({ pausedSec: 90, pauses: [{ start: t0, end: t1 }] });
    h.sched.onTurnEnd(turnEnd("a", calm, 1, 1));
    const c = h.reports.pending("orch:x").find((x) => x.thread === calm)!;
    expect([c.pausedSec, c.pauses, (await status(calm)).pauses]).toEqual([undefined, undefined, undefined]);   // never paused
  });

  test("a pause still open when the turn ends is closed at the end, in the report and afterwards", async () => {
    const { h, busy, status } = await two();
    const t0 = h.clock.t;
    h.advance(120_000);
    await h.sched.cancel(busy);
    const r = h.reports.pending("orch:x").find((x) => x.thread === busy)!;
    expect(r).toMatchObject({ kind: "final", state: "cancelled", pausedSec: 120, pauses: [{ start: t0, end: t0 + 120_000 }] });
    h.advance(600_000);
    expect(await status(busy)).toMatchObject({ pausedSec: 120, pauses: [{ start: t0, end: t0 + 120_000 }] });
    expect(h.db.get<{ n: number }>("SELECT COUNT(*) n FROM pauses WHERE ended IS NULL")!.n).toBe(0);
  });
});

describe("overload: pressure needs a busy host; long pauses tighten quotas", () => {
  const P = (avg10: number, avg60 = avg10) => ({ avg10, avg60 });
  const unit = (t: string, cpu: number, o: { paused?: boolean; cpuQuota?: number } = {}) => ({ thread: t, epoch: 1, turn: 1, running: true, cpuMs: cpu, memPeakMb: 10, ...o });

  test("pressure on a host with idle cores pauses nothing and refuses no start; on a busy host it pauses as before", async () => {
    const h = harness();
    await ready(h, ["a"], { pressure: P(70, 85), busy: 75, memAvailMb: 30000 });
    const one = submit(h), two = submit(h);
    await h.sched.tick();
    h.advance(15_000);
    const beat = (busy: number, ms: number) => h.sched.onHeartbeat(hb("a", { pressure: P(70, 85), busy, memAvailMb: 30000, units: [unit(one, ms), unit(two, ms)] }));
    expect(beat(75, 0).pause).toEqual([]);
    await h.sched.tick();
    expect([state(h, one), state(h, two)]).toEqual(["running", "running"]);
    h.advance(60_000);
    expect(beat(75, 30_000).pause).toEqual([]);
    h.advance(60_000);
    expect(beat(95, 60_000).pause).toHaveLength(1);
  });

  // Three small turns on 12 cores (request 1, quota 2); `lo` is paused once the pressure is high on a busy host.
  // With heavy, the turns are heavy ones measured at 1 core: request 1, quota the heavy floor of 8.
  async function held(size?: "heavy") {
    const h = harness(), full = size ? 8 : 2;
    await ready(h, ["a"], { memAvailMb: 30000, cores: 12 });
    if (size) history(h, size, Array(5).fill([1]));
    const lo = submit(h, { size }), b = submit(h, { priority: true, size }), c = submit(h, { priority: true, size });
    await h.sched.tick();
    expect(h.agent.started.map((s) => s.b.cpuQuota)).toEqual([full, full, full]);
    let q: Record<string, number> = { [lo]: full, [b]: full, [c]: full }, ms = 0;
    const beat = (p: ReturnType<typeof P>, busy: number, paused: string[] = []) => {
      ms += 60_000;
      const r = h.sched.onHeartbeat(hb("a", { pressure: p, busy, cores: 12, memAvailMb: 30000, units: [lo, b, c].map((t) => unit(t, ms, { paused: paused.includes(t), cpuQuota: q[t] })) }));
      for (const x of r.quota ?? []) q = { ...q, [x.thread]: x.cores };   // the agent applies it
      return r;
    };
    beat(P(10), 50);
    h.advance(10_000);
    expect(beat(P(95, 90), 100).pause).toEqual([{ thread: lo, epoch: 1 }]);
    return { h, lo, b, c, beat };
  }

  test("below the hold time quotas stay; past it every turn, the paused one too, gets its request", async () => {
    const { h, lo, b, c, beat } = await held();
    h.advance(9 * 60_000);
    expect(beat(P(70), 100, [lo]).quota).toEqual([]);
    h.advance(2 * 60_000);
    expect(beat(P(70), 100, [lo]).quota).toEqual([{ thread: lo, epoch: 1, cores: 1 }, { thread: b, epoch: 1, cores: 1 }, { thread: c, epoch: 1, cores: 1 }]);
    h.advance(60_000);
    expect(beat(P(70), 100, [lo]).quota).toEqual([]);   // the agent reports them set
  });

  test("the hold outlasts the resume until no turn has been paused for the hold time; then 2x returns", async () => {
    const { h, lo, b, c, beat } = await held();
    h.advance(11 * 60_000);
    expect(beat(P(70), 100, [lo]).quota).toHaveLength(3);
    h.advance(60_000);
    const r = beat(P(60), 70, [lo]);                     // the cores have room now: lo resumes, the quotas stay
    expect(r.resume).toEqual([{ thread: lo, epoch: 1 }]);
    expect(r.quota).toEqual([]);
    h.advance(8 * 60_000);
    expect(beat(P(10), 50).quota).toEqual([]);           // 9 min since a turn was last seen paused
    h.advance(60_000);
    expect(beat(P(10), 50).quota).toEqual([{ thread: lo, epoch: 1, cores: 2 }, { thread: b, epoch: 1, cores: 2 }, { thread: c, epoch: 1, cores: 2 }]);
  });

  test("a hold clamps heavy turns to their request and gives back the heavy floor they started with", async () => {
    const { h, lo, b, c, beat } = await held("heavy");
    h.advance(11 * 60_000);
    expect(beat(P(70), 100, [lo]).quota).toEqual([lo, b, c].map((thread) => ({ thread, epoch: 1, cores: 1 })));
    h.advance(60_000);
    expect(beat(P(10), 50, [lo]).resume).toEqual([{ thread: lo, epoch: 1 }]);
    h.advance(10 * 60_000);
    expect(beat(P(10), 50).quota).toEqual([lo, b, c].map((thread) => ({ thread, epoch: 1, cores: 8 })));
  });

  test("a hold lowers commands to their request but not under 2 cores, an agent turn to its request, then gives back each start quota", async () => {
    const h = harness();
    await ready(h, ["a"], { memAvailMb: 100_000, cores: 12, runners: ["command"], turns: [] });
    for (let i = 0; i < 5; i++) {   // o/rs: commands measured at 4 cores
      h.db.run("INSERT INTO threads(id, caller, repo, runner, state) VALUES(?, 'c', 'o/rs', 'command', 'done')", `big${i}`);
      h.db.run("INSERT INTO turns(thread, n, epoch, host, started, ended, cpu_ms) VALUES(?, 1, 1, 'a', 0, 60000, 240000)", `big${i}`);
    }
    const lo = submit(h, { runner: "command" }), cmd = submit(h, { runner: "command", priority: true });
    const big = submit(h, { runner: "command", repo: "o/rs", priority: true }), agent = submit(h, { priority: true });
    await h.sched.tick();
    const started = () => h.agent.started.map((s) => s.b), quotas = () => Object.fromEntries(started().map((t) => [t.thread, t.cpuQuota!]));
    expect(quotas()).toEqual({ [lo]: 6, [cmd]: 6, [big]: 8, [agent]: 2 });
    const applied: Record<string, number> = {};
    let ms = 0;
    const beat = (p: number, busy: number, paused: string[] = []) => {
      ms += 60_000;
      const r = h.sched.onHeartbeat(hb("a", { pressure: P(p), busy, cores: 12, memAvailMb: 100_000, runners: ["command"], turns: started().map(turnKey),
        units: started().map((t) => unit(t.thread, ms, { paused: paused.includes(t.thread), cpuQuota: applied[t.thread] ?? t.cpuQuota })) }));
      for (const x of r.quota ?? []) applied[x.thread] = x.cores;   // the agent applies it
      return r;
    };
    const set = (r: ReturnType<typeof beat>) => Object.fromEntries(r.quota!.map((x) => [x.thread, x.cores]));
    h.advance(61_000);
    expect(beat(95, 100).pause).toEqual([{ thread: lo, epoch: 1 }]);
    h.advance(11 * 60_000);
    expect(set(beat(70, 100, [lo]))).toEqual({ [lo]: 2, [cmd]: 2, [big]: 4, [agent]: 1 });
    h.advance(60_000);
    expect(beat(10, 50, [lo]).resume).toEqual([{ thread: lo, epoch: 1 }]);
    const late = submit(h, { runner: "command" });
    await h.sched.tick();
    expect(started().at(-1)).toMatchObject({ thread: late, cpuQuota: 2 });
    expect(h.db.turn(late, 1)!.cpu_max).toBe(6);
    h.advance(10 * 60_000);
    expect(set(beat(10, 50))).toEqual({ [lo]: 6, [cmd]: 6, [big]: 8, [agent]: 2, [late]: 6 });
  });

  test("a pause during the hold extends it; the paused turn ending does not end it", async () => {
    const { h, lo, b, c, beat } = await held();
    h.advance(11 * 60_000);
    expect(beat(P(70), 100, [lo]).quota).toHaveLength(3);
    h.advance(5 * 60_000);
    beat(P(70), 100, [lo]);                              // still paused 5 min later
    h.sched.onTurnEnd(turnEnd("a", lo, 1, 1));
    h.advance(9 * 60_000);
    expect(beat(P(10), 50).quota).toEqual([]);
    h.advance(60_000);
    expect(beat(P(10), 50).quota).toEqual([{ thread: b, epoch: 1, cores: 2 }, { thread: c, epoch: 1, cores: 2 }]);
  });
});

describe("sends and cleanup", () => {
  test("send on an idle thread runs on the same host; if that host is lost the follow-up waits; removed, the thread is lost", async () => {
    const h = harness();
    await ready(h, ["a", "b"], { memAvailMb: 9000 });
    h.sched.onHeartbeat(hb("b", { memAvailMb: 30000 }));
    const id = submit(h);
    await h.sched.tick();
    expect(h.agent.started[0].host).toBe("b");
    h.sched.onTurnEnd(turnEnd("b", id, 1, 1));
    h.sched.send(id, "one"); h.sched.send(id, "two");
    await h.sched.tick();
    expect(h.agent.started[1]).toMatchObject({ host: "b", b: { prompt: "one\n\ntwo", resume: true } });
    expect(h.db.all("SELECT * FROM sends")).toHaveLength(0);
    h.sched.onTurnEnd(turnEnd("b", id, 2, 2));
    h.sched.send(id, "three");
    h.advance(121_000); h.sched.onHeartbeat(hb("a", { memAvailMb: 9000 }));
    await h.sched.tick();
    expect(state(h, id)).toBe("idle");
    expect(h.agent.started).toHaveLength(2);
    h.db.run("DELETE FROM hosts WHERE name='b'");   // wd host rm
    await h.sched.tick();
    expect(h.db.thread(id)).toMatchObject({ state: "lost", reason: "host removed before the follow-up could start" });
  });

  test("send to a busy thread is queued; to a final thread is a 409", async () => {
    const h = harness();
    await ready(h, ["a"]);
    const id = submit(h);
    await h.sched.tick();
    expect(await h.sched.send(id, "later")).toEqual({ queued: 1, state: "queued" });
    await h.sched.cancel(id);
    await expect(h.sched.send(id, "x")).rejects.toThrow("cannot send");
  });

  test("a send to a running turn is delivered into it and stops being a follow-up once a result lists it", async () => {
    const h = harness();
    await ready(h, ["a"]);
    const id = submit(h);
    await h.sched.tick();
    h.agent.takes = true;
    expect(await h.sched.send(id, "also Y")).toEqual({ queued: 1, state: "delivered" });
    const uuid = "00000000-0000-4000-8000-000000000001";
    expect(h.agent.delivered).toEqual([{ host: "a", b: { thread: id, epoch: 1, turn: 1, uuid, text: expect.stringContaining("also Y") } }]);
    expect(h.sched.queue([]).followUps[0]).toMatchObject({ id, waiting: "delivered, not read yet: claude reads it after its current tool call" });
    await h.sched.tick();
    expect(h.agent.delivered).toHaveLength(1);   // offered once per turn
    const line = JSON.stringify({ subtype: "success", type: "result", is_error: false, result: "done", user_message_uuids: ["11111111-2222-4333-8444-555555555555", uuid] });
    h.sched.onEvents({ host: "a", thread: id, epoch: 1, turn: 1, offset: 0, lines: [line], nextOffset: line.length + 1 });
    expect(h.db.all("SELECT * FROM sends")).toHaveLength(0);
    h.sched.onTurnEnd(turnEnd("a", id, 1, 1));
    await h.sched.tick();
    expect(h.agent.started).toHaveLength(1);   // answered in turn 1: no follow-up
  });

  test("a send near a turn's end reaches claude exactly once: unread or refused, it is the follow-up", async () => {
    const h = harness();
    await ready(h, ["a"]);
    const read = submit(h), unread = submit(h), refused = submit(h);
    await h.sched.tick();
    h.agent.takes = true;
    await h.sched.send(read, "r"); await h.sched.send(unread, "u");
    h.agent.takes = false;
    expect(await h.sched.send(refused, "f")).toMatchObject({ state: "queued" });
    const line = JSON.stringify({ type: "result", result: "done", user_message_uuids: ["00000000-0000-4000-8000-000000000001"] });
    h.sched.onEvents({ host: "a", thread: read, epoch: 1, turn: 1, offset: 0, lines: [line], nextOffset: line.length + 1 });
    for (const id of [read, unread, refused]) h.sched.onTurnEnd(turnEnd("a", id, 1, 1));
    await h.sched.tick();
    const next = h.agent.started.slice(3).map((s) => [s.b.thread, s.b.prompt]);
    expect(next).toEqual([[unread, "u"], [refused, "f"]]);
    expect(h.db.all("SELECT * FROM sends")).toHaveLength(0);
  });

  test("a send the agent could not be reached for is offered again on the next tick", async () => {
    const h = harness();
    await ready(h, ["a"]);
    const id = submit(h);
    await h.sched.tick();
    h.agent.takes = true; h.agent.down.add("a");
    expect(await h.sched.send(id, "x")).toMatchObject({ state: "queued" });
    h.agent.down.delete("a");
    await h.sched.tick();
    expect(h.agent.delivered.map((d) => d.b.uuid)).toEqual(["00000000-0000-4000-8000-000000000001"]);
  });

  test("messages sent while a thread is queued join its first turn, and the queue says so", async () => {
    const h = harness();
    const id = submit(h, { requires: ["b"] });
    expect(await h.sched.send(id, "one")).toEqual({ queued: 1, state: "queued" });
    h.sched.send(id, "two");
    expect(h.sched.queue(hostViews(h.sched)).followUps[0]).toMatchObject({ id, count: 2, waiting: "joins the first turn" });
    await ready(h, ["b"]);
    await h.sched.tick();
    expect(h.agent.started).toHaveLength(1);
    expect(h.agent.started[0].b).toMatchObject({ prompt: "do it\n\none\n\ntwo", resume: false });
    expect(h.db.all("SELECT * FROM sends")).toHaveLength(0);
    expect(h.db.thread(id)!.prompt).toBe("do it");
  });

  test("cancel: running turn is stopped with the old epoch, then the epoch is stale", async () => {
    const h = harness();
    await ready(h, ["a"]);
    const id = submit(h), q = submit(h, { requires: ["none"] });
    await h.sched.tick();
    await h.sched.cancel(id); await h.sched.cancel(q);
    expect(h.agent.stopped[0].b).toEqual({ thread: id, epoch: 1 });
    expect([state(h, id), state(h, q)]).toEqual(["cancelled", "cancelled"]);
    expect(h.sched.onTurnEnd(turnEnd("a", id, 1, 1))).toBe(true);
    expect(h.reports.pending("orch:x")).toHaveLength(2);
  });

  test("send now: the running turn is stopped, the thread stays idle and the follow-up starts at once with resume", async () => {
    const h = harness();
    await ready(h, ["a"]);
    const id = submit(h), idle = submit(h);
    await h.sched.tick();
    h.sched.onTurnEnd(turnEnd("a", idle, 1, 1));
    expect(await h.sched.send(id, "stop, do this", true)).toEqual({ queued: 1, state: "queued" });
    expect(h.agent.stopped).toEqual([{ host: "a", b: { thread: id, epoch: 1 } }]);
    expect(state(h, id)).toBe("idle");
    expect(h.sched.onTurnEnd(turnEnd("a", id, 1, 1))).toBe(true);   // the stopped turn's end is stale
    expect(h.reports.pending("orch:x")).toHaveLength(1);              // only idle's turn report
    h.sched.send(idle, "more", true);                                // not running: an ordinary follow-up
    expect(h.agent.stopped).toHaveLength(1);
    await h.sched.tick();
    const next = h.agent.started.filter((s) => s.b.thread === id);
    expect(next).toHaveLength(2);
    expect(next[1].b).toMatchObject({ epoch: 3, turn: 2, resume: true });
    expect(next[1].b.prompt).toContain("stop, do this");
    expect(h.agent.started.filter((s) => s.b.thread === idle)[1].b.prompt).toBe("more");
  });

  test("events of a thread that ended over 3 days ago are deleted; a running thread's stay", async () => {
    const h = harness();
    await ready(h, ["a"]);
    const ev = (id: string) => { const line = JSON.stringify({ type: "assistant" }); h.sched.onEvents({ host: "a", thread: id, epoch: 1, turn: 1, offset: 0, lines: [line], nextOffset: line.length + 1 }); };
    const old = submit(h);
    await h.sched.tick(); ev(old);
    await h.sched.cancel(old);
    h.advance(3 * 86_400_000 + 60_000); h.sched.onHeartbeat(hb("a"));
    const live = submit(h);
    await h.sched.tick(); ev(live);
    await h.sched.tick();
    expect(h.db.all<{ thread: string }>("SELECT thread FROM events").map((e) => e.thread)).toEqual([live]);
    expect(h.db.get<{ auto_vacuum: number }>("PRAGMA auto_vacuum")!.auto_vacuum).toBe(2);
  });

  test("release: idle thread becomes done without a report (the caller asked) and the agent frees the worktree; failures retry", async () => {
    const h = harness();
    await ready(h, ["a"]);
    const id = submit(h);
    await h.sched.tick();
    h.sched.onTurnEnd(turnEnd("a", id, 1, 1));
    h.agent.down.add("a");
    await h.sched.release(id);
    expect(h.db.thread(id)).toMatchObject({ state: "done", released: 0 });
    h.agent.down.clear();
    await h.sched.tick();
    expect(h.agent.released).toEqual([]);   // a failed release is tried again 10 min later
    h.advance(10 * 60_000); h.sched.onHeartbeat(hb("a"));
    await h.sched.tick();
    expect(h.agent.released).toEqual([{ host: "a", b: { thread: id } }]);
    expect(h.db.thread(id)!.released).toBe(1);
    expect(h.reports.pending("orch:x").map((r) => r.kind)).toEqual(["turn"]);
    expect(() => h.sched.release("nope")).toThrow();
  });

  test("ttl: an idle thread past ttlHours becomes done and is released; a cancelled thread and one that never launched at once", async () => {
    const h = harness();
    await ready(h, ["a"]);
    const id = submit(h, { ttlHours: 1 }), f = submit(h), c = submit(h);
    await h.sched.tick();
    h.sched.onTurnEnd(turnEnd("a", id, 1, 1));
    h.sched.onTurnEnd(turnEnd("a", f, 1, 1, { kind: "launch-failed", result: null }));
    await h.sched.cancel(c);
    await h.sched.tick();
    expect(h.agent.released.map((r) => r.b.thread).sort()).toEqual([c, f].sort());
    h.advance(3_700_000); h.sched.onHeartbeat(hb("a"));
    await h.sched.tick();
    expect(state(h, id)).toBe("done");
    expect(h.agent.released.map((r) => r.b.thread).slice(2)).toEqual([id]);
  });

  test("a turn that was killed keeps its worktree: a send goes on in the same session, and without one its ttl releases it", async () => {
    for (const kind of ["oom", "timeout", "killed", "exited"] as const) {
      const h = harness();
      await ready(h, ["a"]);
      const id = submit(h), left = submit(h, { ttlHours: 1 });
      await h.sched.tick();
      for (const t of [id, left]) h.sched.onTurnEnd(turnEnd("a", t, 1, 1, { kind, result: null }));
      await h.sched.tick();
      expect([id, left].map((t) => state(h, t))).toEqual(["failed", "failed"]);
      expect(h.reports.pending("orch:x").map((r) => r.kind)).toEqual(["final", "final"]);
      expect(h.agent.released).toEqual([]);
      await h.sched.send(id, "use less memory");
      expect(state(h, id)).toBe("idle");
      h.sched.onHeartbeat(hb("a")); await h.sched.tick();
      expect(h.agent.started.at(-1)!.b).toMatchObject({ thread: id, turn: 2, resume: true, prompt: "use less memory", sessionId: h.db.thread(id)!.session_id });
      h.advance(3_700_000); h.sched.onHeartbeat(hb("a"));
      await h.sched.tick();
      expect(h.agent.released.map((r) => r.b.thread)).toEqual([left]);
      expect(state(h, left)).toBe("failed");
      await expect(h.sched.send(left, "too late")).rejects.toThrow("released");
    }
  });

  test("a stalled thread and one lost twice keep their worktree too; a release by the caller frees it at once, and is retried after 10 min", async () => {
    const h = harness();
    await ready(h, ["a"]);
    const st = submit(h), lo = submit(h);
    await h.sched.tick();
    h.sched.onTurnEnd(turnEnd("a", lo, 1, 1, { kind: "lost", result: null }));
    h.sched.onHeartbeat(hb("a")); await h.sched.tick();
    h.sched.onTurnEnd(turnEnd("a", lo, 2, 2, { kind: "lost", result: null }));
    h.advance(21 * 60_000); h.sched.onHeartbeat(hb("a")); await h.sched.tick(); await h.sched.tick();
    expect([st, lo].map((t) => state(h, t))).toEqual(["stalled", "lost"]);
    expect(h.agent.released).toEqual([]);
    h.agent.down.add("a");
    await h.sched.release(st);
    h.agent.down.clear();
    h.advance(10 * 60_000); h.sched.onHeartbeat(hb("a")); await h.sched.tick();
    expect(h.agent.released.map((r) => r.b.thread)).toEqual([st]);
    expect(h.db.thread(st)).toMatchObject({ state: "stalled", released: 1 });
    await h.sched.send(lo, "go on"); await h.sched.tick();
    expect(h.agent.started.at(-1)!.b).toMatchObject({ thread: lo, turn: 3, resume: true });
  });

  test("a send while a failed thread's worktree is being released is refused, not queued on a worktree that is going", async () => {
    const h = harness();
    await ready(h, ["a"]);
    const id = submit(h);
    await h.sched.tick();
    h.sched.onTurnEnd(turnEnd("a", id, 1, 1, { kind: "oom", result: null }));
    const free = h.agent.release.bind(h.agent);
    let go = () => {};
    h.agent.release = async (host, b) => { await new Promise<void>((r) => { go = r; }); return free(host, b); };
    const releasing = h.sched.release(id);
    await expect(h.sched.send(id, "go on")).rejects.toThrow("released");
    go(); await releasing;
    expect(h.db.thread(id)).toMatchObject({ state: "failed", released: 1 });
  });

  test("a release that failed or timed out may still be running on the host: no send goes on there, and a restarted coordinator retries it", async () => {
    const h = harness();
    await ready(h, ["a"]);
    const id = submit(h, { ttlHours: 100 });
    await h.sched.tick();
    h.sched.onTurnEnd(turnEnd("a", id, 1, 1, { kind: "oom", result: null }));
    h.agent.down.add("a");
    await h.sched.release(id);
    h.agent.down.clear();
    await expect(h.sched.send(id, "go on")).rejects.toThrow("released");
    expect(h.sched.liveThreads("a")).toContain(id);   // the orphan sweep leaves it to the release
    const { Scheduler } = await import("../../src/coord/scheduler");
    const again = new Scheduler(h.db, h.sched.cfg, h.agent, h.reports, h.sched.now);
    await again.tick();
    expect(h.agent.released.map((r) => r.b.thread)).toEqual([id]);
    expect(h.db.thread(id)!.released).toBe(1);
  });

  test("a thread sent to while cleanup waits for another release keeps its worktree", async () => {
    const h = harness();
    await ready(h, ["a"]);
    const ids = [submit(h, { ttlHours: 1 }), submit(h, { ttlHours: 1 })];
    await h.sched.tick();
    for (const t of ids) h.sched.onTurnEnd(turnEnd("a", t, 1, 1, { kind: "oom", result: null }));
    h.advance(3_700_000); h.sched.onHeartbeat(hb("a"));
    const free = h.agent.release.bind(h.agent);
    let sent = "";
    h.agent.release = async (host, b) => { if (!sent) { sent = ids.find((x) => x !== b.thread)!; await h.sched.send(sent, "go on"); } return free(host, b); };
    await h.sched.tick();
    expect(h.agent.released.map((r) => r.b.thread)).toEqual(ids.filter((x) => x !== sent));
    expect(h.db.thread(sent)).toMatchObject({ state: "idle", released: 0 });
  });

  test("a host refused for a full disk still gets its releases, a failed one is retried after 10 min and shown; new threads wait", async () => {
    const h = harness();
    await ready(h, ["a"]);
    const id = submit(h, { ttlHours: 1 }), f = submit(h);
    await h.sched.tick();
    h.sched.onTurnEnd(turnEnd("a", id, 1, 1));
    const full = { diskFreeGb: 10, problems: ["disk almost full (2% free)"] };   // as the agent's probe reports it under diskMinPct
    h.advance(3_700_000);
    expect(h.sched.onHeartbeat(hb("a", full)).diskFloorBytes).toBe(25e9);   // 5% of the 500 GB disk is over 20 GB
    expect(h.db.host("a")!.state).toBe("refused");
    h.agent.down.add("a");
    await h.sched.tick();
    expect(state(h, id)).toBe("done");
    expect(h.db.thread(id)!.released).toBe(0);
    expect(hostViews(h.sched).find((x) => x.name === "a")!.releaseFailed).toEqual([`${id}: unreachable`]);
    h.agent.down.clear();
    const later = submit(h);
    await h.sched.tick();
    expect(h.agent.released).toEqual([]);   // not before 10 min
    h.advance(10 * 60_000); h.sched.onHeartbeat(hb("a", full));
    await h.sched.tick();
    expect(h.agent.released.map((r) => r.b.thread)).toEqual([id]);
    expect(h.db.thread(id)!.released).toBe(1);
    expect(hostViews(h.sched).find((x) => x.name === "a")!.releaseFailed).toEqual([]);
    h.sched.onTurnEnd(turnEnd("a", f, 1, 1, { kind: "launch-failed", result: null }));   // failed: released at once
    h.sched.onHeartbeat(hb("a", { diskFreeGb: 22 }));   // back over diskMinPct, still under the floor
    await h.sched.tick();
    expect(h.agent.released.map((r) => r.b.thread)).toEqual([id, f]);
    expect(state(h, later)).toBe("queued");
    expect(h.agent.started).toHaveLength(2);
    expect(h.sched.eligibility("o/app")).toEqual({ a: "disk 22 GB free, floor 25 GB" });
  });

  test("ttl: without ttlHours an idle thread lives 6 h; an explicit ttlHours still holds", async () => {
    const h = harness();
    await ready(h, ["a"]);
    const id = submit(h), keep = submit(h, { ttlHours: 24 });
    await h.sched.tick();
    for (const t of [id, keep]) h.sched.onTurnEnd(turnEnd("a", t, 1, 1));
    expect(h.db.thread(id)!.ttl_hours).toBeNull();
    h.advance(5 * 3600_000); h.sched.onHeartbeat(hb("a"));
    await h.sched.tick();
    expect([id, keep].map((t) => state(h, t))).toEqual(["idle", "idle"]);
    h.advance(1.1 * 3600_000); h.sched.onHeartbeat(hb("a"));
    await h.sched.tick();
    expect([id, keep].map((t) => state(h, t))).toEqual(["done", "idle"]);
  });
});

describe("review fixes", () => {
  test("a batch overlapping the committed offset is not accepted: the agent is told where to resume", async () => {
    const h = harness();
    await ready(h, ["a"]);
    const id = submit(h);
    await h.sched.tick();
    const ev = (offset: number, next: number, lines: string[]) => ({ host: "a", thread: id, epoch: 1, turn: 1, offset, lines, nextOffset: next });
    expect(h.sched.onEvents(ev(0, 10, ["a"]))).toEqual({ committed: 10 });
    expect(h.sched.onEvents(ev(0, 30, ["a", "b", "c"]))).toEqual({ committed: 10 });   // reply of the first was lost, resent with more
    expect(h.db.turn(id, 1)!.committed).toBe(10);
    expect(h.sched.onEvents(ev(10, 30, ["b", "c"]))).toEqual({ committed: 30 });
    expect(h.db.all<{ offset: number }>('SELECT "offset" FROM events WHERE thread=? ORDER BY "offset"', id).map((r) => r.offset)).toEqual([0, 10]);
  });

  test("a stalled or cancelled turn's events get a 409 too", async () => {
    const h = harness();
    await ready(h, ["a"]);
    const id = submit(h);
    await h.sched.tick();
    await h.sched.cancel(id);
    expect(h.sched.onEvents({ host: "a", thread: id, epoch: 1, turn: 1, offset: 0, lines: ["x"], nextOffset: 2 })).toBeNull();
  });

  test("cancel of a queued thread while another start is in flight: it stays cancelled", async () => {
    const h = harness();
    await ready(h, ["a"]);
    const a = submit(h), b = submit(h);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const orig = h.agent.start.bind(h.agent);
    h.agent.start = async (host, body) => { if (body.thread === a) await gate; return orig(host, body); };
    const tick = h.sched.tick();
    await Bun.sleep(20);
    await h.sched.cancel(b);
    release();
    await tick;
    expect(state(h, b)).toBe("cancelled");
    expect(h.agent.started.map((x) => x.b.thread)).toEqual([a]);
    expect(h.db.thread(b)!.turns).toBe(0);
  });

  test("cancel of a thread whose start then fails: no rollback to queued, no second start", async () => {
    const h = harness();
    await ready(h, ["a"]);
    const id = submit(h);
    let fail!: () => void;
    const gate = new Promise<void>((_, rej) => (fail = () => rej(new Error("timeout"))));
    h.agent.start = async () => { await gate; return { ok: true }; };
    const tick = h.sched.tick();
    await Bun.sleep(20);
    await h.sched.cancel(id);
    fail();
    await tick;
    expect(state(h, id)).toBe("cancelled");
    expect(h.reports.pending("orch:x")).toHaveLength(1);
    await h.sched.tick();
    expect(state(h, id)).toBe("cancelled");
  });

  test("release or cancel of an idle thread during sends() skips its follow-up and does not throw", async () => {
    const h = harness();
    await ready(h, ["a"]);
    const x = submit(h), y = submit(h);
    await h.sched.tick();
    h.sched.onTurnEnd(turnEnd("a", x, 1, 1)); h.sched.onTurnEnd(turnEnd("a", y, 1, 1));
    h.sched.send(x, "one"); h.sched.send(y, "two");
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const orig = h.agent.start.bind(h.agent);
    h.agent.start = async (host, body) => { if (body.thread === x) await gate; return orig(host, body); };
    const tick = h.sched.tick();
    await Bun.sleep(20);
    await h.sched.release(y);
    release();
    await tick;
    expect(state(h, y)).toBe("done");
    expect(h.agent.started.filter((s) => s.b.thread === y)).toHaveLength(1);   // only its first turn
  });

  test("follow-up turns are held during a rate-limit hold", async () => {
    const h = harness();
    await ready(h, ["a"]);
    const id = submit(h, { billing: "session" });
    await h.sched.tick();
    h.sched.onTurnEnd(turnEnd("a", id, 1, 1));
    h.db.setMeta("hold_until", String(h.clock.t + 600_000));
    h.sched.send(id, "more");
    await h.sched.tick();
    expect(h.agent.started).toHaveLength(1);
    h.advance(601_000); h.sched.onHeartbeat(hb("a"));
    await h.sched.tick();
    expect(h.agent.started).toHaveLength(2);
  });

  test("stall: a session idling on a hung command is stalled; its CPU trickle and tool_progress events don't count", async () => {
    const h = harness();
    await ready(h, ["a"]);
    const hung = submit(h), talking = submit(h);
    await h.sched.tick();
    const unit = (t: string, cpu: number) => ({ thread: t, epoch: 1, turn: 1, running: true, cpuMs: cpu, memPeakMb: 10 });
    const progress = '{"type":"tool_progress","tool_use_id":"x","tool_name":"Bash","elapsed_time_seconds":30}';
    const said = '{"type":"assistant","message":{"content":[{"type":"text","text":"working"}]}}';
    const off = { [hung]: 0, [talking]: 0 };
    const send = (t: string, line: string) => { h.sched.onEvents({ host: "a", thread: t, epoch: 1, turn: 1, offset: off[t], lines: [line], nextOffset: off[t] + line.length + 1 }); off[t] += line.length + 1; };
    for (let i = 1; i <= 5; i++) {
      h.advance(5 * 60_000);
      send(hung, progress); send(talking, said);
      h.sched.onHeartbeat(hb("a", { units: [unit(hung, i * 3000), unit(talking, i * 3000)] }));   // 0.01 cores each
      await h.sched.tick();
    }
    expect(state(h, hung)).toBe("stalled");
    expect(state(h, talking)).toBe("running");
  });

  test("stall: an open Bash call holds it off until its timeout, then the usual window; a finished call does not", async () => {
    const h = harness();
    await ready(h, ["a"]);
    const waiting = submit(h), done = submit(h);
    await h.sched.tick();
    const unit = (t: string) => ({ thread: t, epoch: 1, turn: 1, running: true, cpuMs: 0, memPeakMb: 10 });
    const bash = (id: string, input: object) => JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "Bash", input }] } });
    const result = (id: string) => JSON.stringify({ type: "user", message: { role: "user", content: [{ tool_use_id: id, type: "tool_result", content: "ok", is_error: false }] } });
    const progress = (id: string) => JSON.stringify({ type: "tool_progress", tool_use_id: id, tool_name: "Bash", elapsed_time_seconds: 30 });
    const off = { [waiting]: 0, [done]: 0 };
    const send = (t: string, ...lines: string[]) => {
      const next = off[t]! + lines.reduce((n, l) => n + l.length + 1, 0);
      h.sched.onEvents({ host: "a", thread: t, epoch: 1, turn: 1, offset: off[t]!, lines, nextOffset: next }); off[t] = next;
    };
    send(waiting, bash("toolu_w", { command: "docker compose run gate", timeout: 26 * 60_000 }));
    send(done, bash("toolu_d", { command: "ls", timeout: 26 * 60_000 }), result("toolu_d"));
    let elapsed = 0;   // minutes since the call started
    const step = async (min: number) => {
      h.advance(min * 60_000); elapsed += min;
      send(waiting, progress("toolu_w"));
      h.sched.onHeartbeat(hb("a", { units: [unit(waiting), unit(done)] }));
      await h.sched.tick();
    };
    for (let i = 0; i < 4; i++) await step(5);   // 20 min
    await step(1);
    expect(state(h, done)).toBe("stalled");
    expect(state(h, waiting)).toBe("running");
    while (elapsed < 26 + 20 - 1) await step(1);   // the deadline plus the window, less a minute
    expect(state(h, waiting)).toBe("running");
    await step(2);
    expect(state(h, waiting)).toBe("stalled");
  });

  test("stall: a hung Bash call without a timeout does not hold it off, and the report names the message it never read", async () => {
    const h = harness();
    h.agent.takes = true;
    await ready(h, ["a"]);
    const id = submit(h);
    await h.sched.tick();
    // The turn's output is fake-claude's, in the shape real claude gave on two such turns: a Bash tool_use with no
    // timeout, then only tool_progress, and the delivered message queued behind the call, never read.
    const p = Bun.spawn([process.execPath, join(import.meta.dir, "../fake-claude.ts"), "-p", "--verbose", "--input-format", "stream-json", "--output-format", "stream-json"],
      { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    p.stdin.write(userLine(crypto.randomUUID(), "BASHHANG wait for the lock"));
    p.stdin.flush();
    expect((await h.sched.send(id, "also this")).state).toBe("delivered");
    const d = h.agent.delivered[0]!.b;
    p.stdin.write(userLine(d.uuid, d.text));
    p.stdin.flush();
    let out = "";
    const reader = p.stdout.getReader();
    while (!(out.includes(`"command_uuid":"${d.uuid}","state":"queued"`) && out.includes('"tool_progress"'))) out += new TextDecoder().decode((await reader.read()).value);
    p.kill();
    const lines = out.split("\n").filter(Boolean);
    expect(lines.some((l) => l.includes(`"result"`) || l.includes("read mid-turn"))).toBe(false);
    h.sched.onEvents({ host: "a", thread: id, epoch: 1, turn: 1, offset: 0, lines, nextOffset: out.length });
    const unit = { thread: id, epoch: 1, turn: 1, running: true, cpuMs: 0, memPeakMb: 10 };
    const step = async (min: number) => { h.advance(min * 60_000); h.sched.onHeartbeat(hb("a", { units: [unit] })); await h.sched.tick(); };
    for (let i = 0; i < 19; i++) await step(1);
    expect(state(h, id)).toBe("running");
    expect(h.sched.queue([]).followUps[0]).toMatchObject({ id, waiting: "delivered, not read yet: claude reads it after its current tool call" });
    await step(2);
    expect(state(h, id)).toBe("stalled");
    expect(h.db.thread(id)!.reason).toBe("stalled: no events and no CPU for 20 min; 1 message(s) sent to it never read");
  });

  test("stall after a result: the report carries the result's cost and text and the commit the last periodic push sent", async () => {
    const h = harness();
    await ready(h, ["a"]);
    const id = submit(h);
    await h.sched.tick();
    const result = '{"subtype":"success","is_error":false,"result":"answered; waiting on the build","total_cost_usd":1.25,"type":"result"}';
    const lines = ['{"type":"assistant","message":{"content":[{"type":"text","text":"x"}]}}', result, '{"type":"system","subtype":"task_started","task_id":"b1"}'];
    h.sched.onEvents({ host: "a", thread: id, epoch: 1, turn: 1, offset: 0, lines, nextOffset: 400 });
    for (let i = 1; i <= 5; i++) {
      h.advance(5 * 60_000);
      h.sched.onHeartbeat(hb("a", { units: [{ thread: id, epoch: 1, turn: 1, running: true, cpuMs: 0, memPeakMb: 10, pushed: "abc123" }] }));
      await h.sched.tick();
    }
    expect(state(h, id)).toBe("stalled");
    expect(h.reports.pending("orch:x")[0]).toMatchObject({ state: "stalled", turnCostUsd: 1.25, message: "answered; waiting on the build", head: "abc123", pushed: true });
    expect(h.db.thread(id)).toMatchObject({ cost: 1.25, head: "abc123", last_message: "answered; waiting on the build" });
  });
});


test("daily windows include the repeated hour and skip nonexistent minutes", () => {
  const why = (off: string, at: string, marginMin: number) => offWhy({ off, tz: "America/New_York", marginMin }, Date.parse(at));
  expect(why("01:10-01:20", "2026-11-01T05:50:00Z", 30)).toContain("in 20 min");
  expect(why("02:15-02:45", "2026-03-08T06:45:00Z", 60)).toBeNull();
  expect(why("02:15-02:45", "2026-03-08T06:45:00Z", 2880)).toContain("in 1410 min");
  expect(why("02:15-03:15", "2026-03-08T06:45:00Z", 20)).toContain("in 15 min");
});
