import { describe, expect, test } from "bun:test";
import { hostViews, makeHandler } from "../../src/coord/api";
import { queueText } from "../../src/cli/main";
import { agrees, harness, hb, ready, submit, turnEnd, type H } from "./helpers";

const queue = (h: H) => h.sched.queue(hostViews(h.sched));

describe("GET /queue", () => {
  test("running threads per host, with capacity, and queued threads in placement order with why they wait", async () => {
    const h = harness();
    await ready(h, ["a"], { maxThreads: 1 });
    const run = submit(h, { tag: "r" });
    await h.sched.tick();
    h.advance(10);
    const lo = submit(h, { tag: "lo" });
    h.advance(10);
    const hi = submit(h, { priority: true });
    const q = queue(h);
    expect(q.holdUntil).toBeNull();
    expect(q.queued.map((t) => [t.id, t.priority, t.estimateMb, t.waiting])).toEqual([[hi, true, 2048, "a: full 1/1"], [lo, false, 2048, "a: full 1/1"]]);
    const a = q.hosts.find((x) => x.name === "a")!;
    expect(a).toMatchObject({ state: "ok", running: 1, maxThreads: 1 });
    expect(a.threads).toEqual([{ id: run, caller: "orch:x", repo: "o/app", tag: "r", title: undefined, runner: "claude", chargedMb: 2048, turn: 1, startedAt: h.clock.t - 20, activity: null, cpu: 0, currentMb: undefined, requestMb: 2048, capMb: 4096, memPeakMb: 0, paused: false }]);
    expect(q.hosts.find((x) => x.name === "b")).toMatchObject({ state: "lost", reason: "never seen", threads: [] });
  });

  test("a heartbeat row of a host no longer configured is never placed on nor named", async () => {
    const h = harness();
    await ready(h, ["a"], { maxThreads: 1 });
    h.sched.onHeartbeat(hb("mac"));
    const run = submit(h), wait = submit(h);
    await h.sched.tick();
    expect([h.sched.get(run).host, h.sched.get(wait).state]).toEqual(["a", "queued"]);
    expect(queue(h).queued[0].waiting).toBe("a: full 1/1");
    expect(h.sched.snapshot().has("mac")).toBe(false);
  });

  test("each host's reason: labels, doctor, disk, memory; null once some host fits", async () => {
    const h = harness();
    h.agent.doctorOk.set("b|o/app", false);
    await ready(h, ["a"], { memAvailMb: 3000 });
    await ready(h, ["b"]);
    await ready(h, ["c"], { diskFreeGb: 5 });
    h.sched.onHeartbeat(hb("a", { memAvailMb: 3000 }));
    const id = submit(h);
    const gpu = submit(h, { requires: ["gpu"] });
    const q = queue(h);
    expect(q.queued.find((t) => t.id === id)!.waiting).toBe("a: memory 3000 MB free, needs 2048+2048; b: doctor failed: missing tool; c: disk 5 GB free, floor 25 GB");
    expect(q.queued.find((t) => t.id === gpu)!.waiting).toMatch(/^a: lacks label gpu; b: lacks label gpu; c: lacks label gpu$/);
    h.sched.onHeartbeat(hb("a", { memAvailMb: 9000 }));
    expect(queue(h).queued.find((t) => t.id === id)!.waiting).toBeNull();
  });

  test("the disk floor is the larger of floors.diskFreeGb and floors.diskFreePct of the disk", async () => {
    const h = harness();
    const why = () => { const id = submit(h); return queue(h).queued.find((t) => t.id === id)!.waiting; };
    await ready(h, ["a"], { diskFreeGb: 24 });   // 500 GB disk: 5% is 25 GB
    expect(why()).toBe("a: disk 24 GB free, floor 25 GB");
    h.sched.onHeartbeat(hb("a", { diskFreeGb: 26 }));
    expect(why()).toBeNull();
    const small = { ...hb("a", { diskFreeGb: 19 }) };   // 100 GB disk: 5% is 5 GB, the fixed 20 GB wins
    small.probe = { ...small.probe, diskTotalBytes: 100e9, diskFreePct: 19 };
    h.sched.onHeartbeat(small);
    expect(why()).toBe("a: disk 19 GB free, floor 20 GB");
    h.sched.onHeartbeat(hb("a", { diskFreePct: 4 }));   // an agent that reports only the percentage
    expect(why()).toBe("a: disk 4% free, floor 5%");
    h.sched.onHeartbeat(hb("a", { diskFreePct: 6 }));
    expect(why()).toBeNull();
  });

  test("a usage-limit hold and an empty fleet are the reason", async () => {
    const h = harness();
    const id = submit(h, { billing: "session" });
    expect(queue(h).queued[0].waiting).toBe("no host has reported");
    h.db.setMeta("hold_until", String(h.clock.t + 60_000));
    h.db.setMeta("hold:x", String(h.clock.t + 90_000));
    await ready(h, ["a"]);
    const q = queue(h);
    expect(q.holdUntil).toBe(h.clock.t + 60_000);
    expect(q.accountHolds).toEqual({ x: h.clock.t + 90_000 });
    expect(q.queued[0]).toMatchObject({ id, waiting: expect.stringMatching(/^a: usage-limit hold: host login until /) });
    expect(queueText(q)).toContain("usage-limit hold on account x until");
  });

  test("follow-ups wait for the running turn, then for room on their host", async () => {
    const h = harness();
    await ready(h, ["a"], { maxThreads: 1 });
    const t1 = submit(h);
    await agrees(h);
    h.sched.send(t1, "more"); h.sched.send(t1, "and more");
    expect(queue(h).followUps).toEqual([expect.objectContaining({ id: t1, host: "a", count: 2, waiting: "current turn still running" })]);
    h.sched.onTurnEnd(turnEnd("a", t1, 1, 1));
    expect(queue(h).followUps[0].waiting).toBeNull();
    h.sched.onHeartbeat(hb("a", { maxThreads: 0 }));
    expect(queue(h).followUps[0].waiting).toBe("host a: full 0/0");
    h.sched.onHeartbeat(hb("a", { memAvailMb: 3000 }));
    expect(queue(h).followUps[0].waiting).toBe("host a: memory 3000 MB free, needs 2048+2048");
    await agrees(h);
    expect(h.db.thread(t1)!.state).toBe("idle");   // it does not start without room
    h.sched.onHeartbeat(hb("a"));
    await agrees(h);
    expect(h.db.thread(t1)!.state).toBe("running");
  });

  test("served over HTTP with the caller token, and printed by wd queue", async () => {
    const h = harness();
    await ready(h, ["a"], { maxThreads: 1 });
    const id = submit(h, { tag: "T" });
    await h.sched.tick();
    const q2 = submit(h);
    const handle = makeHandler(h.sched, h.reports);
    expect((await handle(new Request("http://x/queue", { headers: { authorization: "Bearer nope" } }))).status).toBe(401);
    const body = await (await handle(new Request("http://x/queue", { headers: { authorization: "Bearer ct" } }))).json();
    expect(body.queued.map((t: any) => t.id)).toEqual([q2]);
    const text = queueText(body);
    expect(text).toContain(`queued (1)\n  ${q2}  o/app  -  orch:x`);
    expect(text).toContain("a: full 1/1");
    expect(text).toMatch(new RegExp(`  a  ok  1/1  requested=1/8 load=0\\.0  mem=16768/32768MB  WD current=0MB outstanding=2048MB  disk=250 GB \\(50% free\\)\\n    ${id}  o/app  T  orch:x  turn 1  `));
  });

  test("what a click opens: each host's eligibility per repo, a follow-up's waiting text, a queued prompt, and idle threads", async () => {
    const h = harness();
    h.agent.doctorOk.set("b|o/app", false);
    await ready(h, ["a", "b"], { maxThreads: 1 });
    const t1 = submit(h, { tag: "one" });
    await h.sched.tick();
    const t2 = submit(h, { tag: "two" });
    await h.sched.tick();   // b fails o/app's doctor, a is full: t2 waits
    const t3 = submit(h, { repo: "o/rs", prompt: "p".repeat(600) });
    h.sched.send(t1, "and also this");
    let q = queue(h);
    expect(q.hosts.find((x) => x.name === "b")!.repos).toEqual({ "o/app": "doctor failed: missing tool", "o/rs": null });
    expect(q.hosts.find((x) => x.name === "a")!.repos).toEqual({ "o/app": "full 1/1", "o/rs": "full 1/1" });
    expect(q.followUps[0]).toMatchObject({ id: t1, texts: ["and also this"] });
    expect(q.queued.map((e) => [e.id, e.prompt.length])).toEqual([[t2, 5], [t3, 500]]);
    expect(q.idle).toEqual([]);
    await h.sched.tick();   // t3 starts on b; t1's follow-up waits for its running turn
    h.sched.onTurnEnd(turnEnd("a", t1, 1, 1));
    h.sched.onTurnEnd(turnEnd("b", t3, 1, 1, { result: { isError: false, text: "r".repeat(700), totalCostUsd: 1, durationMs: 1 } }));
    q = queue(h);
    expect(q.idle).toEqual([{ id: t3, caller: "orch:x", repo: "o/rs", tag: null, host: "b", since: h.clock.t, turns: 1, lastMessage: "r".repeat(600) }]);   // t1 has a follow-up waiting
    expect(queueText(q)).toContain(`idle (1)\n  ${t3}  b  -  1 turn  `);
  });

  test("queue() and plan() say exactly what the next tick starts", async () => {
    const waits = (h: H) => queue(h).queued.map((e) => e.waiting);
    const P = (avg10: number) => ({ avg10, avg60: avg10 });
    let h = harness();   // each start is counted before the next thread is checked
    await ready(h, ["a"], { memAvailMb: 5000 });
    submit(h, { repo: "o/rs" }); submit(h, { repo: "o/rs" });
    expect(waits(h)).toEqual([null, "a: memory 2952 MB free, needs 2048+2048"]);
    await agrees(h);
    expect(h.agent.started).toHaveLength(1);

    h = harness();   // CPU requests
    await ready(h, ["a"], { memAvailMb: 100_000, cores: 8 });
    for (const size of ["heavy", "heavy", "heavy", "small"]) submit(h, { size });
    expect(waits(h)).toEqual([null, null, "a: cpu 8 of 8 cores requested, needs 4", "a: cpu 8 of 8 cores requested, needs 1"]);
    await agrees(h);

    h = harness();   // thread cap
    await ready(h, ["a"], { maxThreads: 2 });
    submit(h); submit(h); submit(h);
    expect(waits(h)).toEqual([null, null, "a: full 2/2"]);
    await agrees(h);

    h = harness();   // pressure: one start per heartbeat
    await ready(h, ["a"], { pressure: P(10), memAvailMb: 30000 });
    submit(h); submit(h);
    expect(waits(h)).toEqual([null, "a: waiting for a heartbeat after its last start"]);
    await agrees(h);

    h = harness();   // equal hosts
    await ready(h, ["a", "b"], { memAvailMb: 30000 });
    submit(h); submit(h);
    expect(h.sched.plan().queued.map((s) => s.host?.row.name)).toEqual(["a", "b"]);
    await agrees(h);

    h = harness();   // a follow-up is placed ahead of the queue
    await ready(h, ["a"], { memAvailMb: 5000 });
    const t1 = submit(h);
    await h.sched.tick();
    h.sched.onTurnEnd(turnEnd("a", t1, 1, 1));
    h.sched.send(t1, "more");
    submit(h);
    expect(queue(h).followUps[0]).toMatchObject({ id: t1, waiting: null });
    expect(waits(h)).toEqual(["a: memory 2952 MB free, needs 2048+2048"]);
    await agrees(h);
    expect(h.agent.started.map((s) => s.b.thread)).toEqual([t1, t1]);

    h = harness();   // a start that fails keeps its room for the tick; the next tick's plan starts afresh
    await ready(h, ["a"], { memAvailMb: 5000 });
    const ids = [submit(h, { repo: "o/rs" }), submit(h, { repo: "o/rs" })];
    h.agent.down.add("a");
    await h.sched.tick();
    expect(ids.map((id) => h.db.thread(id)!.state)).toEqual(["queued", "queued"]);
    expect(h.db.get("SELECT 1 FROM turns")).toBeNull();
    expect(waits(h)).toEqual([null, "a: memory 2952 MB free, needs 2048+2048"]);
    h.agent.down.clear();
    await agrees(h);
  });

  test("callers with a report unacknowledged for over 30 min are named, with whether anything listens", async () => {
    const h = harness();
    await ready(h, ["a"]);
    const t = submit(h);
    await h.sched.tick();
    h.sched.onTurnEnd(turnEnd("a", t, 1, 1));
    expect(queue(h).silentCallers).toEqual([]);
    h.advance(31 * 60_000);
    let q = queue(h);
    expect(q.silentCallers).toEqual([{ caller: "orch:x", unacked: 1, oldestUnackedReportSec: 31 * 60, listening: false }]);
    expect(queueText(q)).toContain("callers not reading reports (1)\n  orch:x  1 unacked, oldest ");
    for (const r of h.reports.pending(null)) h.reports.ack(r.id);
    expect(queue(h).silentCallers).toEqual([]);
  });
});
