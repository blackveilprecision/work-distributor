import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { checkDelivery, deliver, idle, inbox, isKeepalive, pump, receipts, readThread, type Next, type Opts } from "../contrib/t3/wake";
import type { Report } from "../src/shared/types";

const thread = "thread:example";
const view = { threadId: thread, status: "completed", activeRunId: null, latestRunId: "run1", title: "Coordinator",
  archived: false, settled: false, snoozed: false, pendingRequestCount: 0 };
const report = { id: 7, createdAt: 123, thread: "abcd1234", caller: inbox(thread), kind: "final", state: "done", message: "private", tag: "private" } as Report;

test("only the exact completed recipient with no holds or approvals", () => {
  expect(idle(view, thread)).toBe(true);
  for (const patch of [{status:"running"}, {status:"waiting"}, {status:"interrupted"}, {threadId:"other"},
    {pendingRequestCount:1}, {pendingRequestCount:undefined}, {pendingQuestionRequestIds:["q"]}, {archived:true},
    {settled:true}, {snoozed:true}, {activeRunId:"new"}, {title:"RETIRED coordinator"}, {title:"HELD"}, {title:"on hold"}, {title:"on_hold"}])
    expect(idle({...view, ...patch}, thread)).toBe(false);
});

test("concurrent delivery, reconnect, failed jobs, acknowledgment and recipient changes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wake-"));
  try {
    const messages: string[] = [];
    const send = (s: string) => { messages.push(s); };
    const pending = async () => [report, {...report, id:8, state:"failed" as const},
      {...report, id:9, caller:inbox("thread:other")}, {...expiry, id:10, kind:"turn" as const, state:"queued" as const, reason:"queued 15 min: busy"}];
    const run = () => deliver(thread, dir, pending, () => view, send);
    writeFileSync(join(dir, "hold"), "");
    await run();
    rmSync(join(dir, "hold"));
    let reads = 0;
    await deliver(thread, dir, async () => ++reads === 1 ? [report] : [], () => view, send);
    await deliver(thread, dir, pending, () => ({...view, latestRunId: String(++reads)}), send);
    expect(messages).toHaveLength(0);
    await Promise.all([run(), run()]);
    await run();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("7, 8 are pending");
    expect(messages[0]).not.toContain("private");
    const more = async () => [{...report,id:11}];
    await deliver(thread, dir, more, () => view, send);
    expect(messages).toHaveLength(1);
    const retry = () => deliver(thread, dir, more, () => ({...view, latestRunId:"run2"}),
      s => { send(s); throw Error("lost reply"); });
    await retry();
    await retry();
    expect(messages).toHaveLength(2);
    expect(receipts(dir).path).toBeNull();
    await deliver(thread, dir, more, () => ({...view, latestRunId:"run3"}), send);
    expect(messages).toHaveLength(2);
    rmSync(join(dir,"batch-2")); // operator confirmed the attempted send was never accepted
    await deliver(thread, dir, async () => [{...report,createdAt:456}], () => ({...view, latestRunId:"run4"}), send);
    expect(messages).toHaveLength(3);
  } finally { rmSync(dir, {recursive:true, force:true}); }
});

test("separate processes can only claim one batch for a completed run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wake-"));
  try {
    const launch = (id: number) => Bun.spawn([process.execPath, "-e", `
      import { deliver } from "./contrib/t3/wake.ts";
      await deliver(${JSON.stringify(thread)}, ${JSON.stringify(dir)},
        async () => [${JSON.stringify({...report, id})}], () => (${JSON.stringify(view)}),
        () => console.log("delivered"));
    `], {cwd: join(import.meta.dir, ".."), stdout: "pipe"});
    const children = [launch(7), launch(8)];
    expect(await Promise.all(children.map(p => p.exited))).toEqual([0, 0]);
    const output = await Promise.all(children.map(p => new Response(p.stdout).text()));
    expect(output.filter(s => s.includes("delivered"))).toHaveLength(1);
    const sent: string[] = [];
    await deliver(thread, dir, async () => [report, {...report,id:8}],
      () => ({...view,latestRunId:"next"}), s => { sent.push(s); });
    expect(sent).toHaveLength(1);
    expect(receipts(dir).seen.size).toBe(2);
  } finally { rmSync(dir, {recursive:true, force:true}); }
});

test("different stale run views cannot claim the same completion", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wake-"));
  try {
    const sent: string[] = [];
    const run = (latestRunId: string) => deliver(thread, dir, async () => [report],
      () => ({...view, latestRunId}), text => { sent.push(text); });
    await Promise.all([run("old"), run("new")]);
    expect(sent).toHaveLength(1);
  } finally { rmSync(dir, {recursive:true, force:true}); }
});

test("only distinct awaited watches on linked PRs permit a waiting recipient", async () => {
  const pr = { host: "github.com", repository: "acme/shop", number: 42, watching: true };
  const task = { kind: "monitor", awaited: true, taskId: "pull-request-watch:github.com/acme/shop#42" };
  const detail = { ...view, status: "waiting", projectId: "project", updatedAt: "now", pullRequests: [pr] };
  const row = { threadId: thread, status: "waiting", projectId: "project", latestRunId: "run1", updatedAt: "now",
    settled: false, snoozed: false, blockedOnThreadWait: false, waitingForInput: false, pendingBackgroundTasks: [task] };
  const read = (patch = {}, change = {}) => readThread(thread, args =>
    args[0] === "show" ? {thread: {...detail,...change}} : [{...row,...patch}]);
  expect(idle(await read(), thread)).toBe(true);
  for (const patch of [{status:"queued"}, {threadId:"other"}, {projectId:"other"}, {updatedAt:"later"},
    {latestRunId:"other"}, {waitingForInput:true}, {blockedOnThreadWait:true}, {pendingBackgroundTasks:[]},
    ...[{...task,awaited:false}, {...task,kind:"subagent"}, {...task,taskId:"other"}]
      .map(t => ({pendingBackgroundTasks:[t]})), {pendingBackgroundTasks:[task,task]}])
    expect(idle(await read(patch), thread)).toBe(false);
  for (const change of [{activeRunId:"busy"}, {pendingRequestCount:1}, {queuedMessageCount:1}, {pendingQuestionRequestIds:["q"]},
    {title:"HELD"}, {archived:true}, {pullRequests:[{...pr,watching:false}]}])
    expect(idle(await read({},change), thread)).toBe(false);
  const other = { ...pr, repository: "acme/tools" };
  const second = { ...task, taskId: "pull-request-watch:github.com/acme/tools#42" };
  const pair = (patch = {}, change = {}) => read({pendingBackgroundTasks:[task,second], ...patch},
    {pullRequests:[pr,other], ...change});
  expect(idle(await pair(), thread)).toBe(true);
  for (const extra of [{...second,kind:"subagent"}, {...second,awaited:false}, {...second,taskId:"unknown"}, {...task}])
    expect(idle(await pair({pendingBackgroundTasks:[task,extra]}), thread)).toBe(false);
  expect(idle(await pair({}, {pullRequests:[pr,{...other,watching:false}]}), thread)).toBe(false);
  expect(idle(await pair({waitingForInput:true}), thread)).toBe(false);
  const dir = mkdtempSync(join(tmpdir(), "monitor-"));
  try {
    const messages: string[] = [];
    const run = (show: () => Promise<Record<string, unknown>>) =>
      deliver(thread, dir, async () => [report], show, s => { messages.push(s); });
    let calls = 0;
    await run(() => pair({}, {pendingRequestCount:calls++}));
    expect(messages).toHaveLength(0);
    await run(() => pair());
    await run(() => pair());
    expect(messages).toHaveLength(1);
    expect(pr.watching && other.watching).toBe(true);
  } finally { rmSync(dir, {recursive:true, force:true}); }
});

const expiry: Report = { ...report, kind: "final", state: "done", reason: "ttl", message: null, isError: false,
  branch: "wd/example", head: null, host: "worker-a", pushed: false, truncated: false, turnCostUsd: 0, turnSeconds: 0 };

test("expiry waits without claiming a receipt, then accompanies an undelivered turn", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wake-"));
  try {
    const messages: string[] = [];
    const send = (s: string) => { messages.push(s); };
    const turn: Report = {...report, id:6, kind:"turn", state:"idle"};
    const pending: Report[] = [expiry, {...expiry, id:8}];
    await deliver(thread, dir, async () => pending, () => view, send);
    pending.push({...expiry, id:9, kind:"turn", state:"running", reason:"host-asleep"});
    let reads = 0;
    await deliver(thread, dir, async () => ++reads === 1 ? [turn, ...pending] : pending, () => view, send);
    expect(messages).toHaveLength(0);
    expect(receipts(dir).seen.size).toBe(0);
    await deliver(thread, dir, async () => [turn, ...pending], () => view, send);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("6, 7, 8 are pending");
    expect(receipts(dir).seen.size).toBe(3);
  } finally { rmSync(dir, {recursive:true, force:true}); }
});

test("failure states, errors, results and unfamiliar reports still notify", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wake-"));
  try {
    const messages: string[] = [];
    let id = 0;
    for (const patch of [{state:"failed"}, {state:"stalled"}, {state:"lost"}, {state:"cancelled"},
      {isError:true}, {message:"result"}, {reason:null}, {isError:undefined}, {kind:"unknown"},
      {kind:"turn", state:"queued", reason:"unknown"}, {kind:"turn", state:"running", reason:"host-asleep", isError:true},
      {kind:"turn", state:"queued", reason:"queued 15 min: busy", message:"work"}, {truncated:true}, {extra:"result"}]) {
      const row = {...expiry, ...patch, id:++id} as Report;
      await deliver(thread, dir, async () => [row], () => ({...view, latestRunId:String(id)}), s => messages.push(s));
      expect(messages).toHaveLength(id);
    }
  } finally { rmSync(dir, {recursive:true, force:true}); }
});

test("a failed state read stays subscribed, redacts details and retries only once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "retry-"));
  const messages: string[] = [], logs: string[] = [];
  const original = console.error;
  try {
    console.error = (...args) => { logs.push(args.join(" ")); };
    let reads = 0;
    const check = () => deliver(thread, dir, async () => [report], async () => {
      if (++reads === 2) throw Error("private");
      return view;
    }, async text => { messages.push(text); });
    await checkDelivery(check);
    expect(receipts(dir).seen.size).toBe(0);
    expect(logs.join(" ")).not.toContain("private");
    expect(logs.join(" ")).toContain("keepalive");
    await checkDelivery(check);
    await checkDelivery(check);
    expect(messages).toHaveLength(1);
    expect(receipts(dir).seen.size).toBe(1);
  } finally { console.error = original; rmSync(dir, {recursive:true, force:true}); }
});

// A clean success, as the coordinator writes it for a finished turn. Burst times are offsets in seconds.
const T0 = 1_000_000_000_000;
const routine = (id: number, at: number, patch = {}): Report => ({ ...report, id, createdAt: T0 + at * 1000, kind: "final", state: "done", exitCode: 0,
  isError: false, message: "done", truncated: false, reason: null, branch: "wd/example", head: "abc", host: "worker-a", pushed: true,
  turnCostUsd: 0.1, turnSeconds: 30, ...patch } as Report);

test("routine results wait one window from the first, then go together without lookups in between", async () => {
  const dir = mkdtempSync(join(tmpdir(), "burst-"));
  try {
    const messages: string[] = [], inbox: Report[] = [];
    let shows = 0, clock = T0;
    const first: Opts["first"] = new Map();
    const run = (at: number) => { clock = T0 + at * 1000; return deliver(thread, dir, async () => inbox, () => { shows++; return view; },
      s => { messages.push(s); }, { now: () => clock, first }); };
    inbox.push(routine(1, 0));
    expect(await run(0)).toEqual({ at: T0 + 45_000 });
    inbox.push(routine(2, 10), routine(3, 20));
    // Later arrivals never move the deadline of the first.
    expect(await run(10)).toEqual({ at: T0 + 45_000 });
    expect(await run(44.9)).toEqual({ at: T0 + 45_000 });
    expect(shows + messages.length + receipts(dir).seen.size).toBe(0);
    expect(await run(45)).toEqual({});
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("1, 2, 3 are pending");
    expect(shows).toBe(2);
    expect(receipts(dir).seen.size).toBe(3);
    expect(first.size).toBe(3);
    expect(await run(46)).toEqual({});
    expect(first.size).toBe(0);
  } finally { rmSync(dir, {recursive:true, force:true}); }
});

test("a busy lead, a restart or a skewed clock never extend the window", async () => {
  const dir = mkdtempSync(join(tmpdir(), "burst-"));
  try {
    const messages: string[] = [];
    let busy = true, clock = T0;
    const inbox: Report[] = [routine(1, 0)];
    const run = (at: number, first: Opts["first"]) => { clock = T0 + at * 1000; return deliver(thread, dir, async () => inbox,
      () => ({ ...view, latestRunId: "run" + messages.length, status: busy ? "running" : "completed", activeRunId: busy ? "r" : null }),
      s => { messages.push(s); }, { now: () => clock, first }); };
    const first: Opts["first"] = new Map();
    expect(await run(0, first)).toEqual({ at: T0 + 45_000 });
    expect(await run(45, first)).toEqual({ retry: true });
    inbox.push(routine(2, 80));
    expect(await run(81, first)).toEqual({ retry: true });
    busy = false;
    // The deadline long passed: the first check that finds the lead idle sends both.
    expect(await run(82, first)).toEqual({});
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("1, 2 are pending");
    // A restarted listener has no first-seen map. The report's own time still counts: no new window.
    inbox.push(routine(3, 90));
    expect(await run(200, new Map())).toEqual({});
    expect(messages).toHaveLength(2);
    // A report stamped ahead of this clock waits at most one window from first sight.
    inbox.push(routine(4, 3600));
    const skewed: Opts["first"] = new Map();
    expect(await run(300, skewed)).toEqual({ at: T0 + 345_000 });
    expect(await run(345, skewed)).toEqual({});
    expect(messages).toHaveLength(3);
  } finally { rmSync(dir, {recursive:true, force:true}); }
});

test("anything but a clean success is delivered at once with the results waiting", async () => {
  const dir = mkdtempSync(join(tmpdir(), "burst-"));
  try {
    const messages: string[] = [];
    let id = 100;
    for (const patch of [{state:"failed"}, {state:"stalled"}, {state:"lost"}, {state:"cancelled"}, {isError:true}, {isError:undefined},
      {reason:"push failed: x"}, {reason:"usage limit: x"}, {reason:"host-restart: resuming"}, {reason:"x; 1 message(s) sent to it never read"},
      {usageLimit:{account:null, resetsAt:null, nextFreeAt:null}}, {verdict:{verdict:"approve"}}, {exitCode:1}, {exitCode:null}, {truncated:true}, {kind:"turn",state:"idle",message:"Approval?"}, {kind:"unknown"},
      {state:"running"}, {extra:"unknown"}, {message:undefined}, {truncated:undefined}, {kind:"final", state:"idle"}]) {
      const waiting = routine(1, 0, {id: ++id}), urgent = routine(2, 0, {id: ++id, ...patch}) as Report;
      const first: Opts["first"] = new Map(), inbox = [waiting];
      const run = () => deliver(thread, dir, async () => inbox, () => ({...view, latestRunId: String(id)}), s => { messages.push(s); }, { now: () => T0, first });
      expect(await run()).toEqual({ at: T0 + 45_000 });
      inbox.push(urgent);
      const before = messages.length;
      await run();
      const sent = messages.length - before;
      // A state that is not delivered at all (unfinished turn notices) must not wake either.
      if (messages.length > before) expect(messages.at(-1)).toContain(`${waiting.id}, ${urgent.id} are pending`);
      else expect(patch).toEqual({ state: "running" });
      expect(sent).toBeLessThanOrEqual(1);
    }
  } finally { rmSync(dir, {recursive:true, force:true}); }
});

test("keepalives and bursts of events share checks", async () => {
  let checks = 0, now = 0, release = () => {};
  const timers: { at: number; fn: () => void; live: boolean }[] = [];
  const after = (ms: number, fn: () => void) => { const t = { at: now + ms, fn, live: true }; timers.push(t); return () => { t.live = false; }; };
  let outcome: Next = {};
  const p = pump(async () => { checks++; await new Promise<void>(r => { release = r; }); return outcome; }, () => now, after);
  const settle = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };
  // Five events during one check make one follow-up.
  for (let i = 0; i < 5; i++) void p.report();
  await settle();
  expect(checks).toBe(1);
  release(); await settle();
  expect(checks).toBe(2);
  release(); await settle();
  // Nothing eligible: keepalives never check.
  now = 15_000; p.keepalive(); now = 30_000; p.keepalive(); await settle();
  expect(checks).toBe(2);
  // Busy lead: a keepalive checks only 25 s after the last check.
  outcome = { retry: true };
  void p.report(); await settle(); release(); await settle();
  expect(checks).toBe(3);
  now = 40_000; p.keepalive(); await settle();
  expect(checks).toBe(3);
  now = 55_000; p.keepalive(); await settle();
  expect(checks).toBe(4);
  p.keepalive(); await settle();   // already running
  expect(checks).toBe(4);
  // A deferred burst is checked by its own timer, not by keepalives, and a newer check replaces the timer.
  outcome = { at: 80_000 };
  release(); await settle();
  expect(timers.filter(t => t.live).map(t => t.at)).toEqual([80_000]);
  now = 70_000; p.keepalive(); await settle();
  expect(checks).toBe(4);
  now = 80_000; timers.find(t => t.live)!.fn(); await settle();
  expect(checks).toBe(5);
  outcome = { at: 90_000 };
  void p.report(); await settle(); release(); await settle(); release(); await settle();
  expect(timers.filter(t => t.live).map(t => t.at)).toEqual([90_000]);
  p.stop();
  expect(timers.filter(t => t.live)).toHaveLength(0);
});

test("a failed check is retried on a later keepalive and keepalive chunks are recognised", async () => {
  const logs: string[] = [], original = console.error;
  try {
    console.error = (...args) => { logs.push(args.join(" ")); };
    expect(await checkDelivery(async () => { throw Error("private"); })).toEqual({ retry: true });
    expect(logs.join(" ")).not.toContain("private");
    expect(await checkDelivery(async () => ({ at: 5 }))).toEqual({ at: 5 });
  } finally { console.error = original; }
  for (const chunk of [": keepalive\n\n", ": keepalive\n\n: keepalive\n\n", "\n"]) expect(isKeepalive(chunk)).toBe(true);
  for (const chunk of [":", "id: 1\ndata: {}\n\n", ": keepalive\n\nid: 1\ndata: {}\n\n", "data: {}", ""]) expect(isKeepalive(chunk)).toBe(false);
});

// Deterministic replay of a day's pattern: reports arrive, keepalives come every 15 s, and the lead is busy for 60 s after each wake.
async function replay(window: number, arrivals: number[], leadSeconds = 60) {
  const dir = mkdtempSync(join(tmpdir(), "replay-"));
  try {
    let clock = T0, wakes = 0, lookups = 0, busyUntil = 0, inboxReads = 0;
    const inbox: Report[] = [], first: Opts["first"] = new Map();
    const timers: { at: number; fn: () => void; live: boolean }[] = [];
    const show = () => { lookups++; return { ...view, latestRunId: "run" + wakes, status: clock < busyUntil ? "running" : "completed", activeRunId: clock < busyUntil ? "r" : null }; };
    const send = () => { wakes++; busyUntil = clock + leadSeconds * 1000; };
    const p = pump(() => deliver(thread, dir, async () => { inboxReads++; return inbox; }, show, send, { now: () => clock, window, first }), () => clock,
      (ms, fn) => { const t = { at: clock + ms, fn, live: true }; timers.push(t); return () => { t.live = false; }; });
    const events = [...arrivals.map(a => ({ at: a * 1000, kind: "report", id: 0 })), ...Array.from({ length: 41 }, (_, i) => ({ at: (i + 1) * 15_000, kind: "keepalive", id: 0 }))]
      .sort((a, b) => a.at - b.at);
    let n = 0;
    for (let at = 0; at <= 600_000; at += 500) {
      clock = T0 + at;
      for (const t of timers) if (t.live && t.at <= clock) { t.live = false; t.fn(); }
      for (const e of events.filter(e => e.at === at)) {
        if (e.kind === "report") { inbox.push(routine(++n, at / 1000)); void p.report(); }
        else p.keepalive();
      }
      for (let i = 0; i < 20; i++) await Promise.resolve();
      await new Promise(r => setImmediate(r));
    }
    p.stop();
    return { wakes, lookups, inboxReads, delivered: receipts(dir).seen.size };
  } finally { rmSync(dir, {recursive:true, force:true}); }
}

test("clustered results wake the lead once and look up T3 less often", async () => {
  // Five jobs finish within 20 s, the lead needs 60 s per wake. Then a second cluster, and a spread-out run.
  const cluster = [0, 3, 8, 14, 20, 300, 305, 312];
  const base = await replay(0, cluster), burst = await replay(45_000, cluster);
  expect(base).toMatchObject({ wakes: 4, delivered: 8 });
  expect(burst).toMatchObject({ wakes: 2, delivered: 8 });
  expect(burst.lookups).toBeLessThan(base.lookups);
  const spread = [0, 4, 9, 15, 27, 40, 41, 70];
  const a = await replay(0, spread), b = await replay(45_000, spread);
  expect(b.delivered).toBe(8);
  expect(b.wakes).toBeLessThanOrEqual(a.wakes);
});
