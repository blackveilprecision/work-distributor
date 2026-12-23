import { describe, expect, test } from "bun:test";
import { hostViews, makeHandler } from "../../src/coord/api";
import { usage } from "../../src/coord/usage";
import { harness, hb, ready, submit, turnEnd, type H } from "./helpers";

const states = (h: H, host: string) => hostViews(h.sched).find((v) => v.name === host)!.accountStates;
const limit = (h: H, host: string, id: string, turn = 1) => {   // turn n runs at epoch n here
  const line = JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: Math.floor(h.clock.t / 1000) + 600 } });
  h.sched.onEvents({ host, thread: id, epoch: turn, turn, offset: 0, lines: [line], nextOffset: line.length + 1 });
};

describe("account drift", () => {
  test("each expected account is ok, held, unhealthy, absent or disabled per host; absent and unhealthy are reported once", async () => {
    const h = harness();
    await ready(h, ["a"], { accounts: ["x", "y"] });
    const id = submit(h, { billing: "session", requires: ["a"] });
    await h.sched.tick();
    limit(h, "a", id);
    const n = h.reports.pending("orch:x").length;
    h.sched.onHeartbeat(hb("b", { accounts: ["x"] }));
    h.sched.onHeartbeat({ ...hb("c", { accounts: ["x"] }), disabledAccounts: ["y"] });
    h.sched.onHeartbeat(hb("b", { accounts: ["x"] }));   // still absent: no second report
    expect(states(h, "a")).toEqual([{ name: "x", state: "held", until: expect.any(Number) }, { name: "y", state: "ok" }]);
    expect(states(h, "b")).toEqual([{ name: "x", state: "held", until: expect.any(Number) }, { name: "y", state: "absent" }]);   // a hold is per account, on every host
    expect(states(h, "c")[1]).toEqual({ name: "y", state: "disabled" });
    const bad = hb("a", { accounts: ["x", "y"], loginOk: false });
    bad.probe.loginError = "account x: OAuth token has expired";
    h.sched.onHeartbeat(bad);
    expect(states(h, "a")[0]).toEqual({ name: "x", state: "unhealthy", error: "OAuth token has expired" });
    const r = h.reports.pending("orch:x").slice(n).map((x) => x.reason);
    // The only thread runs on a: b's drift is not that caller's concern, a's is.
    expect(r).toEqual(["account x on a: unhealthy, its login check fails: OAuth token has expired; wd hosts shows it"]);
    // A queued thread's caller hears of drift anywhere, once per change.
    submit(h, { billing: "session", requires: ["zzz"] });
    h.sched.onHeartbeat(hb("b", { accounts: [] }));      // a host with no tokens bills its own login: no accounts to drift
    h.sched.onHeartbeat(hb("b", { accounts: ["y"] }));   // x absent now, y back
    h.sched.onHeartbeat(hb("b", { accounts: ["y"] }));
    const r2 = h.reports.pending("orch:x").slice(n).map((x) => x.reason);
    expect(r2.slice(1)).toEqual(["account x on b: absent, no x.token there (other hosts have it); wd hosts shows it"]);
    expect(JSON.stringify(h.reports.pending("orch:x"))).not.toContain("token\":");
  });
});

describe("usage-limit turn report", () => {
  test("says the turn stopped on a usage limit, that a send continues on the free account, and when the next one frees", async () => {
    const h = harness();
    await ready(h, ["a"], { accounts: ["x", "y"] });
    const id = submit(h, { billing: "session", requires: ["a"] });
    await h.sched.tick();
    limit(h, "a", id);
    h.sched.onTurnEnd(turnEnd("a", id, 1, 1, { result: { isError: true, text: "Claude AI usage limit reached", totalCostUsd: 0, durationMs: 1 } }));
    const r = h.reports.pending("orch:x").at(-1)!;
    expect(r.reason).toMatch(/^usage limit: the turn stopped because account x hit its usage limit \(resets .*\)\. A send continues the same session on a on account y, free now; wd does not retry by itself\.$/);
    expect(r.usageLimit).toEqual({ account: "x", resetsAt: h.clock.t + 600_000, nextFreeAt: h.clock.t });
    // Both held: the send waits for the first reset.
    h.sched.send(id, "go on");
    await h.sched.tick();
    limit(h, "a", id, 2);
    h.sched.onTurnEnd(turnEnd("a", id, 2, 2, { result: { isError: true, text: "You're out of usage credits. /model to switch models.", totalCostUsd: 0, durationMs: 1 } }));
    expect(h.reports.pending("orch:x").at(-1)!.usageLimit).toEqual({ account: "y", resetsAt: h.clock.t + 600_000, nextFreeAt: h.clock.t + 600_000 });
  });
});

describe("wd usage", () => {
  test("sampled reasons, no ready work, and holds from reports before sampling began", async () => {
    const h = harness();
    const t0 = h.clock.t;
    await ready(h, ["a"], { accounts: ["x"] });
    h.advance(60_000);
    h.db.setMeta("drain:a", "1");
    const t1 = submit(h, { billing: "session" });
    submit(h, { billing: "session", requires: ["gpu"] });   // no host has the label: not counted against a
    for (let i = 0; i < 3; i++) { h.sched.onHeartbeat(hb("a", { accounts: ["x"] })); await h.sched.tick(); h.advance(60_000); }
    h.db.run("DELETE FROM meta WHERE k='drain:a'");
    h.sched.onHeartbeat(hb("a", { accounts: ["x"] }));
    await h.sched.tick();
    expect(h.db.thread(t1)!.state).toBe("running");
    h.advance(60_000);
    let u = usage(h.db, t0, h.clock.t, h.sched.expected());
    expect(u.spans.map((s) => [s.kind, s.reasons, (s.to - s.from) / 1000])).toEqual([[ "zero", ["no ready work"], 60], ["zero", ["host draining"], 180]]);
    expect(u.totals).toEqual({ "no ready work": 60, "host draining": 180 });
    expect(u.lostSec).toBe(180);
    expect(u.recordedFrom).toBe(t0);

    // A limit holds x; the next thread waits on it. Without samples the span is "account hold" (every account held).
    limit(h, "a", t1);
    h.sched.onTurnEnd(turnEnd("a", t1, 1, 1));
    const from = h.clock.t;
    submit(h, { billing: "session" });
    for (let i = 0; i < 3; i++) { h.sched.onHeartbeat(hb("a", { accounts: ["x"] })); await h.sched.tick(); h.advance(60_000); }
    u = usage(h.db, from, h.clock.t, h.sched.expected());
    expect(u.spans.map((s) => [s.reasons, s.holds])).toEqual([[["account hold"], ["x"]]]);
    h.db.run("DELETE FROM usage");
    u = usage(h.db, from, h.clock.t, h.sched.expected());
    expect(u.spans.map((s) => [s.kind, s.reasons, s.holds, (s.to - s.from) / 1000])).toEqual([["zero", ["account hold"], ["x"], 180]]);
    expect(u.notes.join(" ")).toContain("Host reasons are sampled from the next coordinator tick");
    u = usage(h.db, from, h.clock.t, ["x", "y"]);   // y expected but not held: the records cannot say why nothing ran
    expect(u.spans[0].reasons).toEqual(["unknown"]);

    const handle = makeHandler(h.sched, h.reports);
    const res = await handle(new Request(`http://x/usage?since=${from}`, { headers: { authorization: "Bearer ct" } }));
    expect(((await res.json()) as any).spans).toHaveLength(1);
    expect((await handle(new Request(`http://x/usage?since=${h.clock.t + 1}`, { headers: { authorization: "Bearer ct" } }))).status).toBe(400);
  });
});
