import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Db, endings } from "../../src/coord/db";
import { type H, harness, hb as beat, ready, submit, turnEnd } from "./helpers";

// A heartbeat of an agent that lists its turns.
const hb = (host: string, turns: string[], o: Parameters<typeof beat>[1] = {}) => ({ ...beat(host, o), turns });
const unit = (thread: string, epoch: number, turn: number, o = {}) => ({ thread, epoch, turn, running: true, cpuMs: 5, memPeakMb: 1, ...o });
const start = async (h: H, o = {}) => { const id = submit(h, o); await h.sched.tick(); return id; };
// `host`'s heartbeats leave a turn out for longer than a minute.
const leaveOut = (h: H, host: string) => { for (const ms of [0, 30_000, 31_000]) { h.advance(ms); h.sched.onHeartbeat(hb(host, [])); } };
const listing = async (names: string[]) => { const h = harness(); await ready(h, names); for (const n of names) h.sched.onHeartbeat(hb(n, [])); return h; };

describe("a turn's ending", () => {
  test("is stored whole for a turn that exits, fails or is stopped from here", async () => {
    const h = await listing(["a"]);
    const ok = await start(h);
    h.sched.onTurnEnd(turnEnd("a", ok, 1, 1, { runner: "claude" }));
    expect(endings(h.db, ok)).toEqual([{ turn: 1, host: "a", startedAt: h.clock.t, endedAt: h.clock.t, kind: "exited", exitCode: 0, isError: false, error: null, head: "abc123", pushed: true, pushError: null, runner: "claude" }]);
    const bad = await start(h);
    h.sched.onTurnEnd(turnEnd("a", bad, 1, 1, { exitCode: 3, result: null, stderrTail: "boom", pushed: false, pushError: "refused" }));
    expect(endings(h.db, bad)[0]).toMatchObject({ kind: "exited", exitCode: 3, isError: null, error: "boom", pushed: false, pushError: "refused", runner: null });
    const said = await start(h), end = turnEnd("a", said, 1, 1);
    h.sched.onTurnEnd({ ...end, stderrTail: "", result: { ...end.result!, isError: true } });
    expect(endings(h.db, said)[0]).toMatchObject({ isError: true, error: "claude reported is_error" });
    const gone = await start(h);
    h.sched.onHeartbeat(hb("a", [`${gone}-1-1`], { units: [unit(gone, 1, 1, { pushed: "def456" })] }));
    await h.sched.cancel(gone);
    expect(endings(h.db, gone)[0]).toMatchObject({ kind: "killed", error: "cancelled by caller", head: "def456", pushed: true });
  });

  test("a database from before keeps its rows, whose new fields are null", () => {
    const dir = mkdtempSync(join(tmpdir(), "wd-db-")), path = join(dir, "wd.sqlite");
    try {
      new Db(path).raw.close();
      const old = new Database(path);
      for (const c of ["exit_code", "is_error", "error", "head", "pushed", "push_error", "runner", "taken"]) old.exec(`ALTER TABLE turns DROP COLUMN ${c}`);
      old.exec("INSERT INTO turns(thread,n,epoch,host,started,ended,kind) VALUES('t',1,1,'a',5,6,'exited')");
      old.close();
      expect(endings(new Db(path), "t")).toMatchObject([{ turn: 1, startedAt: 5, endedAt: 6, kind: "exited", exitCode: null, isError: null, pushed: null, runner: null }]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("a start whose answer is lost", () => {
  test("keeps its turn when the host turns out to run it, and is not started a second time", async () => {
    const h = await listing(["a", "b"]);
    h.agent.down.add("a").add("b");
    const id = await start(h), host = h.db.thread(id)!.host!;
    expect(h.db.thread(id)).toMatchObject({ state: "running", turns: 1, epoch: 1 });
    h.agent.down.clear();
    h.sched.onHeartbeat(hb(host, []));   // sent before the start arrived
    h.advance(50_000); h.sched.onHeartbeat(hb(host, [`${id}-1-1`]));
    h.advance(50_000); h.sched.onHeartbeat(hb(host, [`${id}-1-1`]));
    await h.sched.tick();
    expect(h.agent.started).toEqual([]);
    expect(h.agent.stopped).toEqual([]);
    h.sched.onTurnEnd(turnEnd(host, id, 1, 1));
    expect(h.db.thread(id)!.state).toBe("idle");
    expect(endings(h.db, id)).toMatchObject([{ kind: "exited", error: null }]);
  });

  test("is made again, with its messages, once the host has not listed it for a minute; the record stays", async () => {
    const h = await listing(["a"]);
    h.agent.down.add("a");
    const id = submit(h);
    await h.sched.send(id, "and this");
    await h.sched.tick();
    const session = h.db.thread(id)!.session_id;
    h.agent.down.clear();
    leaveOut(h, "a");
    expect(h.db.thread(id)).toMatchObject({ state: "queued", host: null, epoch: 2 });
    await h.sched.tick();
    expect(h.agent.started).toMatchObject([{ b: { thread: id, epoch: 3, turn: 2, resume: false, prompt: "do it\n\nand this" } }]);
    expect(h.agent.started[0].b.sessionId).not.toBe(session);
    expect(endings(h.db, id)).toMatchObject([{ turn: 1, kind: "never-started" }]);
    expect(h.sched.onTurnEnd(turnEnd("a", id, 1, 1))).toBe(true);   // late: changes nothing
    expect(h.db.thread(id)!.state).toBe("running");
  });

  test("is made again too when the host has meanwhile gone back to an agent that lists no turns", async () => {
    const h = await listing(["a", "b"]);
    h.agent.down.add("a").add("b");
    const id = await start(h), host = h.db.thread(id)!.host!, ran = await start(h), other = h.db.thread(ran)!.host!;
    h.agent.down.clear();
    for (const ms of [0, 30_000, 31_000]) {
      h.advance(ms);
      h.sched.onHeartbeat(beat(host, other === host ? { units: [unit(ran, 1, 1)] } : {}));
      if (other !== host) h.sched.onHeartbeat(beat(other, { units: [unit(ran, 1, 1)] }));
    }
    expect(h.db.thread(id)).toMatchObject({ state: "queued", host: null });
    expect(endings(h.db, id)).toMatchObject([{ kind: "never-started" }]);
    expect(h.db.thread(ran)!.state).toBe("running");
  });

  test("ends a once thread there: such an agent does not say what it still prepares", async () => {
    const h = await listing(["a"]);
    h.agent.down.add("a");
    const id = await start(h, { once: true });
    h.agent.down.clear();
    for (const ms of [0, 61_000]) { h.advance(ms); h.sched.onHeartbeat(beat("a")); }
    expect(h.db.thread(id)).toMatchObject({ state: "lost", turns: 1 });
  });

  test("a follow-up goes back to the thread's queue and resumes its session on its host", async () => {
    const h = await listing(["a", "b"]);
    const id = await start(h), host = h.db.thread(id)!.host!;
    h.sched.onTurnEnd(turnEnd(host, id, 1, 1));
    h.agent.down.add(host);
    await h.sched.send(id, "more");
    await h.sched.tick();
    h.agent.down.clear();
    leaveOut(h, host);
    expect(h.db.thread(id)).toMatchObject({ state: "idle", host });
    await h.sched.tick();
    expect(h.agent.started[1]).toMatchObject({ host, b: { turn: 3, resume: true, prompt: "more" } });
  });

  test("goes to another host when its host is lost before it answered", async () => {
    const h = await listing(["a", "b"]);
    h.agent.down.add("a").add("b");
    const id = await start(h), host = h.db.thread(id)!.host!, other = host === "a" ? "b" : "a";
    h.agent.down.delete(other);
    h.advance(121_000); h.sched.onHeartbeat(hb(other, []));
    await h.sched.tick();
    expect(h.agent.started).toMatchObject([{ host: other, b: { thread: id, resume: false, prompt: "do it" } }]);
    // the first host comes back with the turn after all: it is told to stop
    expect(h.sched.onHeartbeat(hb(host, [`${id}-1-1`], { units: [unit(id, 1, 1)] })).stop).toEqual([{ thread: id, epoch: 1 }]);
  });

  test("is a started one again once its host lists it, whatever happens to the host then", async () => {
    const h = await listing(["a", "b"]);
    h.agent.down.add("a").add("b");
    const id = await start(h), host = h.db.thread(id)!.host!, other = host === "a" ? "b" : "a";
    h.agent.down.clear();
    h.sched.onHeartbeat(hb(host, [`${id}-1-1`]));   // still being prepared: no unit yet
    h.advance(121_000); h.sched.onHeartbeat(hb(other, []));
    await h.sched.tick();
    expect(h.agent.started).toEqual([]);
    expect(h.db.thread(id)).toMatchObject({ host, reason: "host-restart: resuming" });
  });

  test("is made next on another host that fits, though the first sends heartbeats", async () => {
    const h = await listing(["a", "b", "c"]);
    h.agent.down.add("a").add("b").add("c");
    const id = submit(h), tried: string[] = [];
    for (let i = 0; i < 3; i++) {
      await h.sched.tick();
      const host = h.db.thread(id)!.host!;
      tried.push(host);
      for (const ms of [0, 30_000, 31_000]) { h.advance(ms); for (const n of ["a", "b", "c"]) h.sched.onHeartbeat(hb(n, [])); }
    }
    expect(tried.sort()).toEqual(["a", "b", "c"]);
    h.agent.down.clear();
    await h.sched.tick();   // all three failed it: any will do
    expect(h.agent.started).toHaveLength(1);
  });

  test("five in a row that never started fail the thread", async () => {
    const h = await listing(["a"]);
    h.agent.down.add("a");
    const id = submit(h);
    for (let i = 0; i < 5; i++) { expect(h.db.thread(id)!.state).toBe("queued"); await h.sched.tick(); leaveOut(h, "a"); }
    expect(h.db.thread(id)).toMatchObject({ state: "failed" });
    expect(h.reports.pending("orch:x")).toMatchObject([{ kind: "final", isError: true, reason: expect.stringContaining("never started, 5 times in a row") }]);
  });
});

describe("a turn its host no longer lists", () => {
  test("that was heard of resumes as after a restart; never-started turns in between do not hide that it was lost twice", async () => {
    const h = await listing(["a"]);
    const id = await start(h);
    h.sched.onHeartbeat(hb("a", [`${id}-1-1`], { units: [unit(id, 1, 1)] }));
    leaveOut(h, "a");
    expect(h.db.thread(id)).toMatchObject({ state: "idle", reason: "host-restart: resuming" });
    expect(endings(h.db, id)).toMatchObject([{ kind: "lost", error: "host-restart" }]);
    h.agent.down.add("a");
    await h.sched.tick(); leaveOut(h, "a");   // the resume's start is never answered
    h.agent.down.clear();
    await h.sched.tick();
    expect(h.agent.started[1]).toMatchObject({ b: { turn: 3, resume: true } });
    h.sched.onHeartbeat(hb("a", [`${id}-5-3`], { units: [unit(id, 5, 3)] }));
    leaveOut(h, "a");
    expect(h.db.thread(id)).toMatchObject({ state: "lost", reason: "lost twice" });
  });

  test("an older agent, which lists none, loses none", async () => {
    const h = harness();
    await ready(h, ["a"]);
    const id = await start(h);
    for (let i = 0; i < 5; i++) { h.advance(30_000); h.sched.onHeartbeat(beat("a")); }
    expect(h.db.thread(id)).toMatchObject({ state: "running", epoch: 1 });
  });
});

describe("--once", () => {
  test("ends with its one turn and takes no messages, before or after", async () => {
    const h = await listing(["a"]);
    const id = await start(h, { once: true }), bad = await start(h, { once: true });
    await expect(h.sched.send(id, "x")).rejects.toThrow("run once");
    h.sched.onTurnEnd(turnEnd("a", id, 1, 1));
    expect(h.db.thread(id)!.state).toBe("done");
    h.sched.onTurnEnd(turnEnd("a", bad, 1, 1, { result: { isError: true, text: "no", totalCostUsd: 1, durationMs: 1 } }));
    expect(h.db.thread(bad)!.state).toBe("failed");
    await expect(h.sched.send(bad, "x")).rejects.toThrow("run once");
    expect(() => h.sched.revive(bad)).toThrow("run once");
    expect(h.reports.pending("orch:x").map((r) => r.kind)).toEqual(["final", "final"]);
  });

  test("waits for an agent that lists its turns: a lost start is made again through an older one", async () => {
    const h = harness();
    await ready(h, ["a"]);
    const id = await start(h, { once: true });
    expect(h.agent.started).toEqual([]);
    expect(h.sched.queue([]).queued).toMatchObject([{ id, waiting: expect.stringContaining("older than 0.4.88") }]);
    h.sched.onHeartbeat(hb("a", []));
    await h.sched.tick();
    expect(h.agent.started).toHaveLength(1);
  });

  test("survives ten minutes without its host, then is lost and not started again", async () => {
    const h = await listing(["a", "b"]);
    const id = await start(h, { once: true }), host = h.db.thread(id)!.host!;
    h.advance(590_000); await h.sched.tick();
    expect(h.db.host(host)!.state).toBe("lost");
    expect(h.db.thread(id)).toMatchObject({ state: "running", epoch: 1 });
    expect(h.sched.onHeartbeat(hb(host, [`${id}-1-1`], { units: [unit(id, 1, 1)] })).stop).toEqual([]);   // back in time: it goes on
    h.advance(601_000); await h.sched.tick();
    expect(h.db.thread(id)!.state).toBe("lost");
    h.sched.onHeartbeat(hb("a", [])); h.sched.onHeartbeat(hb("b", []));
    await h.sched.tick();
    expect(h.agent.started).toHaveLength(1);
  });
});

test("--no-push reaches the agent, and never one that would push all the same; every start names the default branch", async () => {
  const h = await listing(["a"]);
  h.sched.onHeartbeat(beat("a"));   // an agent from before 0.4.88 lists no turns
  const id = submit(h, { noPush: true }), other = submit(h);
  expect(h.sched.queue([]).queued.find((q) => q.id === id)!.waiting).toContain("agent older than 0.4.88, which would push");
  await h.sched.tick();
  expect(h.agent.started.map((s) => s.b.thread)).toEqual([other]);
  expect(h.agent.started[0].b).toMatchObject({ defaultRef: "main", noPush: undefined });
  h.sched.onHeartbeat(hb("a", [`${other}-1-1`]));
  await h.sched.tick();
  expect(h.agent.started[1].b).toMatchObject({ thread: id, defaultRef: "main", noPush: true });
  expect(() => submit(h, { noPush: "yes" })).toThrow("noPush is true or false");
});

test("--hold-memory: the estimate stays reserved after the peak, less what it uses now", async () => {
  const h = await listing(["a"]);
  const id = await start(h, { holdMemory: true }), est = h.db.turn(id, 1)!.est_mb;
  const reserved = (o: object) => { h.sched.onHeartbeat(hb("a", [`${id}-1-1`], { units: [unit(id, 1, 1, { memPeakMb: est, ...o })] })); return h.sched.snapshot().get("a")!.reserved; };
  expect(reserved({ memMb: 100 })).toBe(est - 100);
  expect(reserved({ memMb: est })).toBe(0);
  expect(reserved({})).toBe(est);   // an agent that does not say
  h.db.run("UPDATE threads SET hold_mem=NULL");
  expect(reserved({ memMb: 100 })).toBe(0);
});
