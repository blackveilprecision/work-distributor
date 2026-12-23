import { describe, expect, test } from "bun:test";
import { makeHandler } from "../../src/coord/api";
import { VERSION } from "../../src/shared/version";
import { harness, hb, ready, submit, turnEnd } from "./helpers";

async function frozen(allow: string[] = []) {
  const h = harness();
  const handle = makeHandler(h.sched, h.reports);
  const call = async (method: string, path: string, body?: unknown, token = "ct") => {
    const r = await handle(new Request("http://x" + path, { method, headers: { authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) }));
    return { status: r.status, body: await r.json().catch(() => null) as any };
  };
  await ready(h, ["a"]);
  return { h, call, freeze: (ids = allow) => call("PUT", "/freeze", { allow: ids }), thaw: () => call("DELETE", "/freeze") };
}
const state = (h: ReturnType<typeof harness>, id: string) => h.db.thread(id)!.state;

describe("wd freeze", () => {
  test("set, show and end; the allow-list names existing threads; since stays when the list is replaced", async () => {
    const { h, call, freeze, thaw } = await frozen();
    const id = submit(h);
    expect((await call("GET", "/freeze")).body).toBeNull();
    expect((await call("PUT", "/freeze", { allow: ["nope"] })).status).toBe(400);
    expect((await call("PUT", "/freeze", { allow: "x" })).status).toBe(400);
    const f = (await freeze([])).body;
    expect(f).toEqual({ allow: [], since: expect.any(Number), until: h.clock.t + 7_200_000 });
    h.advance(1000);
    expect((await call("PUT", "/freeze", { allow: [id], note: "incident" })).body).toEqual({ allow: [id], since: f.since, note: "incident", until: h.clock.t + 7_200_000 });
    expect((await call("GET", "/queue")).body.freeze).toMatchObject({ allow: [id] });
    await thaw();
    expect((await call("GET", "/freeze")).body).toBeNull();
  });

  test("a queued thread not allowed waits as frozen, holding no host; an allowed one starts; undo places the rest", async () => {
    const { h, call, freeze, thaw } = await frozen();
    const held = submit(h), ok = submit(h);
    await freeze([ok]);
    await h.sched.tick();
    expect(h.agent.started.map((s) => s.b.thread)).toEqual([ok]);
    const q = (await call("GET", "/queue")).body;
    expect(q.queued).toMatchObject([{ id: held, waiting: "a: frozen", holds: null }]);
    h.advance(16 * 60_000); h.sched.onHeartbeat(hb("a"));
    await h.sched.tick();
    expect(state(h, held)).toBe("queued");
    expect(h.reports.pending("orch:x").filter((r) => r.thread === held)).toEqual([]);   // no queue-wait report: nothing to act on
    await thaw();
    h.sched.onHeartbeat(hb("a"));
    await h.sched.tick();
    expect(h.agent.started.map((s) => s.b.thread)).toEqual([ok, held]);
  });

  test("follow-ups stay pending, idle threads outlive their ttl, and one whose host is lost is not finished", async () => {
    const { h, call, freeze, thaw } = await frozen();
    const a = submit(h, { ttlHours: 1 }), b = submit(h), allowed = submit(h);
    await h.sched.tick();
    for (const id of [a, b, allowed]) h.sched.onTurnEnd(turnEnd("a", id, 1, 1));
    await freeze([allowed]);
    await h.sched.send(b, "more"); await h.sched.send(allowed, "more");
    h.advance(3_700_000); h.sched.onHeartbeat(hb("a"));
    await h.sched.tick();
    expect(h.agent.started.filter((s) => s.b.turn === 2).map((s) => s.b.thread)).toEqual([allowed]);
    expect([state(h, a), state(h, b)]).toEqual(["idle", "idle"]);
    expect((await call("GET", "/queue")).body.followUps).toMatchObject([{ id: b, waiting: "host a: frozen" }]);
    h.advance(200_000); await h.sched.tick();   // host a is lost now
    expect(h.db.host("a")!.state).toBe("lost");
    expect(state(h, b)).toBe("idle");
    expect(h.db.all("SELECT * FROM sends WHERE thread=?", b)).toHaveLength(1);
    await thaw();
    await h.sched.tick();
    expect(state(h, a)).toBe("done");          // ttl, now the freeze is over
    expect(state(h, b)).toBe("idle");          // the follow-up waits for its host
  });

  test("a frozen turn with no events and no CPU is not stopped as stalled; an allowed one is", async () => {
    const { h, freeze } = await frozen();
    const quiet = submit(h), allowed = submit(h);
    await h.sched.tick();
    await freeze([allowed]);
    const unit = (t: string) => ({ thread: t, epoch: 1, turn: 1, running: true, cpuMs: 0, memPeakMb: 10 });
    for (let i = 0; i < 5; i++) { h.advance(5 * 60_000); h.sched.onHeartbeat(hb("a", { units: [unit(quiet), unit(allowed)] })); await h.sched.tick(); }
    expect([state(h, quiet), state(h, allowed)]).toEqual(["running", "stalled"]);
  });

  test("no thread is released while frozen, allowed ones neither; releases resume after undo", async () => {
    const { h, call, freeze, thaw } = await frozen();
    const f = submit(h), c = submit(h), i = submit(h);
    await h.sched.tick();
    h.sched.onTurnEnd(turnEnd("a", f, 1, 1, { kind: "launch-failed", result: null }));
    h.sched.onTurnEnd(turnEnd("a", i, 1, 1));
    await freeze([c, i]);
    await h.sched.cancel(c);
    await h.sched.tick();
    expect((await call("POST", `/threads/${i}/release`)).status).toBe(409);
    expect(state(h, i)).toBe("idle");
    expect(h.agent.released).toEqual([]);
    expect([f, c].map((id) => h.db.thread(id)!.released)).toEqual([0, 0]);
    await thaw();
    await h.sched.tick();
    expect(h.agent.released.map((r) => r.b.thread).sort()).toEqual([c, f].sort());
  });

  test("a thread already lost on a lost host stays unreleased when the host comes back; the sweep list keeps it", async () => {
    const { h, call, freeze } = await frozen();
    const id = submit(h);
    await h.sched.tick();
    h.sched.onTurnEnd(turnEnd("a", id, 1, 1));
    h.advance(200_000); await h.sched.tick();
    h.db.setThread(id, { state: "lost", reason: "host lost before the follow-up could start", final_at: h.db.thread(id)!.updated });   // as wd before 0.4.84 left it
    await freeze();
    h.sched.onHeartbeat(hb("a"));
    await h.sched.tick(); h.advance(60_000); await h.sched.tick();
    expect(h.db.host("a")!.state).toBe("ok");
    expect(h.agent.released).toEqual([]);
    expect(h.db.thread(id)!.released).toBe(0);
    expect((await call("GET", "/agent/threads?host=a", undefined, "ta")).status).toBe(409);   // the sweep removes nothing
    expect(h.sched.liveThreads("a")).toContain(id);   // and the list, once unfrozen, still names it until it is released
  });

  test("revive: a lost thread not released is idle again with its epoch and session, and resumes on the next send", async () => {
    const { h, call } = await frozen();
    const id = submit(h), done = submit(h);
    await h.sched.tick();
    h.sched.onTurnEnd(turnEnd("a", id, 1, 1)); h.sched.onTurnEnd(turnEnd("a", done, 1, 1));
    h.advance(200_000); await h.sched.tick();
    h.db.setThread(id, { state: "lost", reason: "host lost before the follow-up could start", final_at: 1 });   // as wd before 0.4.84 left it
    const lost = h.db.thread(id)!;
    expect(lost).toMatchObject({ state: "lost", released: 0 });
    expect((await call("POST", `/threads/${done}/revive`)).status).toBe(409);   // idle, not lost
    expect((await call("POST", `/threads/${id}/revive`)).body).toMatchObject({ state: "idle", epoch: lost.epoch, turns: 1 });
    expect(h.db.thread(id)).toMatchObject({ final_at: null, session_id: lost.session_id, branch: lost.branch });
    await ready(h, ["a"]); await h.sched.send(id, "again"); await h.sched.tick();
    expect(h.agent.started.at(-1)!.b).toMatchObject({ thread: id, turn: 2 });
    expect(state(h, id)).toBe("running");
    h.db.setThread(done, { state: "lost", released: 1 });
    expect((await call("POST", `/threads/${done}/revive`)).status).toBe(409);
  });

  test("revive: a thread whose running turn its host lost (plain host lost) resumes its session on the next send", async () => {
    const { h, call } = await frozen();
    const id = submit(h);
    await h.sched.tick();
    h.advance(200_000); await h.sched.tick();
    h.db.run("DELETE FROM sends WHERE thread=?", id);
    h.db.setThread(id, { state: "lost", reason: "host lost", final_at: 1 });   // as wd before 0.4.84 left it
    const lost = h.db.thread(id)!;
    expect(lost).toMatchObject({ released: 0 });
    expect((await call("POST", `/threads/${id}/revive`)).body).toMatchObject({ state: "idle", epoch: lost.epoch });
    await ready(h, ["a"]); await h.sched.send(id, "go on"); await h.sched.tick();
    expect(h.agent.started.at(-1)!.b).toMatchObject({ thread: id, turn: 2, resume: true, sessionId: lost.session_id, branch: lost.branch });
  });

  test("agents: the heartbeat says frozen, an older agent gets no disk floor (it would empty .wd-tmp), and the orphan sweep gets no list", async () => {
    const { call, freeze, thaw } = await frozen();
    const beat = async (agentVersion: string) => (await call("POST", "/agent/heartbeat", { ...hb("a"), agentVersion }, "ta")).body;
    await freeze();
    expect(await beat("0.0.1")).toMatchObject({ frozen: true });
    expect((await beat("0.0.1")).diskFloorBytes).toBeUndefined();
    expect(await beat(VERSION)).toMatchObject({ frozen: true, diskFloorBytes: 25e9 });
    expect((await call("GET", "/agent/threads?host=a", undefined, "ta")).status).toBe(409);
    await thaw();
    expect(await beat("0.0.1")).toMatchObject({ diskFloorBytes: 25e9 });
    expect((await beat("0.0.1")).frozen).toBeUndefined();
    expect((await call("GET", "/agent/threads?host=a", undefined, "ta")).status).toBe(200);
  });
});
