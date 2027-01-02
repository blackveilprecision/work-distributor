import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUSY, buildView, gb, isOff, memoryLine, newAlerts, shortReason, splitReasons, usedOf, type Alert } from "../contrib/orca/wd-monitor/src/model";
import { start } from "../contrib/orca/wd-monitor/src/monitor";
import { BUSY as COORD_BUSY } from "../src/coord/scheduler";
import type { QueueView } from "../src/shared/types";

const NOW = Date.parse("2026-01-15T12:00:00Z"), MIN = 60_000, OPTS = { quietMinutes: 30, diskPercent: 10 };
const host = (name: string, over: object = {}) => ({ name, state: "ok", reason: null, cores: 8, cpuRequested: 0, diskFreePct: 50, diskFreeGb: 500, paused: 0,
  draining: false, reservedFor: null, schedule: null, accountStates: [{ name: "one", state: "ok" }], doctorFailed: [], threads: [], repos: {}, ...over });
const thread = (id: string, over: object = {}) => ({ id, caller: "me", repo: "acme/shop", tag: null, turn: 1, startedAt: NOW - 60 * MIN, activity: { at: NOW - MIN, text: "Bash: bun test" }, paused: false, ...over });
const queued = (id: string, waiting: string | null, since = NOW - 10 * MIN) => ({ id, caller: "me", repo: "acme/shop", tag: null, host: null, since, waiting, prompt: "do it" });
const queue = (over: object = {}) => ({ holdUntil: null, accountHolds: {}, queued: [], followUps: [], idle: [], silentCallers: [], hosts: [host("worker-a")], ...over }) as unknown as QueueView;
const keys = (q: QueueView, notify = true) => buildView(q, OPTS, NOW).alerts.filter((a) => a.notify === notify).map((a) => a.key);

test("its copy of the coordinator's busy reasons is the same", () => expect(BUSY.source).toBe(COORD_BUSY.source));

test("the off-window is in the schedule's own time zone, wraps midnight and has a grace after it", () => {
  const s = { off: "22:00-07:00", tz: "America/New_York" } as any;
  expect(isOff(s, Date.parse("2026-01-15T11:00:00Z"))).toBe(true);    // 06:00
  expect(isOff(s, Date.parse("2026-01-15T12:10:00Z"))).toBe(true);    // 07:10
  expect(isOff(s, Date.parse("2026-01-15T12:20:00Z"))).toBe(false);   // 07:20
  expect(isOff(s, Date.parse("2026-01-16T03:30:00Z"))).toBe(true);    // 22:30
  expect(isOff(null, NOW)).toBe(false);
});

test("a reason that holds a semicolon stays with its host", () => {
  expect(splitReasons("worker-a: no login; run it again; worker-b: draining", ["worker-a", "worker-b"]))
    .toEqual([{ host: "worker-a", why: "no login; run it again" }, { host: "worker-b", why: "draining" }]);
});

test("a healthy queue raises nothing", () => {
  const v = buildView(queue({ hosts: [host("worker-a", { threads: [thread("t1")] })] }), OPTS, NOW);
  expect(v.alerts).toEqual([]);
  expect(v.status).toMatchObject({ text: "wd 1 running · 0 queued", tone: "neutral" });
});

test("threads sit under their host with their memory, by tag, title or id", () => {
  const q = queue({ hosts: [host("worker-a", { threads: [
    thread("t1", { tag: "build", title: "no", runner: "command", currentMb: 0, chargedMb: 3000, capMb: 8192, memPeakMb: 900 }),
    thread("t2", { title: "Fix the cart", runner: "claude", paused: true }), thread("t3")] }), host("worker-b", { state: "asleep", threads: [thread("t4")] })] });
  const v = buildView(q, OPTS, NOW), [a, b] = v.hosts;
  expect(v.running).toBe(4);
  expect(a!.threads.map((t) => [t.name, t.runner, t.state])).toEqual([["build", "command", "Running"], ["Fix the cart", "claude", "Paused"], ["t3", "", "Running"]]);
  expect(a!.threads[0]!.memory).toEqual({ used: 0, charged: 3000, cap: 8192, peak: 900 });
  expect(a!.threads[2]!.memory).toEqual({ used: null, charged: null, cap: null, peak: null });
  expect(b!.threads[0]!.state).toBe("No contact");
});

test("host memory: the coordinator's numbers, unknown when it does not send them, and the last reading of a host that is away", () => {
  const mem = { memTotalMb: 32000, memAvailMb: 20000, lastSeenAt: NOW - 3 * 60 * MIN }, full = { reservedMb: 4000, currentMb: 9000, chargedMb: 13000, memReserveMb: 2048, growthMb: 0, placeableMb: 13952 };
  const of = (over: object) => buildView(queue({ hosts: [host("worker-a", over)] }), OPTS, NOW).hosts[0]!;
  expect(of({ ...mem, ...full }).memory).toEqual({ total: 32000, used: 12000, wdUsed: 9000, charged: 13000, unused: 4000, reserve: 2048, growth: 0, left: 13952 });
  expect(of(mem).memory).toEqual({ total: 32000, used: 12000, wdUsed: null, charged: null, unused: null, reserve: null, growth: null, left: null });
  expect(of({ ...mem, ...full, state: "lost" })).toMatchObject({ live: false, seenAt: mem.lastSeenAt, state: "Lost", memory: { used: 12000 } });
  expect(of({ state: "lost", memTotalMb: 0, memAvailMb: 0, lastSeenAt: null })).toMatchObject({ live: false, seenAt: null, memory: null });
  expect([gb(null), gb(0), gb(1536), gb(-512), gb(65536)]).toEqual(["–", "0 GB", "1.5 GB", "-0.5 GB", "64 GB"]);
});

test("the memory lines are short, and never show unknown as 0", () => {
  const m = { total: 65536, used: 22528, wdUsed: null, charged: null, unused: 13312, reserve: 2048, growth: 0, left: 20480 }, t = { cap: null, peak: null };
  expect(memoryLine(m)).toEqual(["22 of 64 GB used", "+13 reserved", "20 left"]);
  expect(memoryLine({ ...m, unused: 0, left: -3072 })).toEqual(["22 of 64 GB used", "3 over"]);
  expect(memoryLine({ ...m, unused: null })).toEqual(["22 of 64 GB used", "unknown reserved", "20 left"]);
  expect(memoryLine({ ...m, unused: null, left: null })).toEqual(["22 of 64 GB used", "rest unknown"]);
  expect([usedOf({ ...t, used: 3072, charged: 8500 }), usedOf({ ...t, used: 0, charged: null }), usedOf({ ...t, used: null, charged: 1024 }), usedOf({ ...t, used: null, charged: null })])
    .toEqual(["3 / 8.3 GB", "0 / ? GB", "? / 1 GB", "memory unknown"]);
});

test("a problem shows once: on its host or thread, with hosts in trouble first and the ones with nothing to show in one line", () => {
  const v = buildView(queue({ freeze: { note: "moving", until: null }, hosts: [host("worker-a", { state: "asleep", repos: { "acme/shop": "disk 3% free" } }), host("worker-f"), host("worker-b", { repos: { "acme/shop": "disk 3% free" } }),
    host("worker-c", { state: "lost", threads: [thread("t1")] }), host("worker-d", { state: "lost" }), host("worker-e", { state: "refused", reason: "wrong token" })] }), OPTS, NOW);
  expect(v.hosts.map((h) => [h.name, h.brief, h.note])).toEqual([["worker-b", false, "Too little disk for new work"], ["worker-c", false, ""], ["worker-d", true, ""], ["worker-e", false, "wrong token"], ["worker-f", false, ""], ["worker-a", true, ""]]);
  expect(v.alerts.filter((a) => !a.inPlace).map((a) => a.key)).toEqual(["freeze"]);
  expect(v.alerts.length).toBe(5);
});

test("a stuck thread is in the waiting list however many wait before it", () => {
  const v = buildView(queue({ queued: [...Array.from({ length: 55 }, (_, i) => queued(`t${i}`, "worker-a: memory 1 MB free")), queued("stuck", "worker-a: lacks label gpu")] }), OPTS, NOW);
  expect(v.waiting.slice(0, 3).map((w) => w.id)).toEqual(["stuck", "t0", "t1"]);
  expect([v.waiting.length, v.moreWaiting]).toEqual([50, 6]);
  expect(v.alerts.map((a) => [a.key, a.inPlace])).toEqual([["stuck:stuck", true]]);
});

test("waiting work gives one short reason in plain words", () => {
  const short = (w: string | null, kind: "queued" | "followUps" = "queued") => buildView(queue({ hosts: ["worker-a", "worker-b", "worker-c"].map((n) => host(n)),
    [kind]: [kind === "queued" ? queued("t1", w) : { ...queued("t1", w), texts: ["more"] }] }), OPTS, NOW).waiting[0]!.short;
  expect(short(null)).toBe("Starts next");
  expect(short("worker-a: memory 900 MB free, needs 8000+2048; worker-b: draining")).toBe("Needs memory on worker-a");
  const both = "memory 900 MB free, needs 8000+2048, and cpu 8 of 8 cores requested, needs 2";
  expect(short(`worker-a: ${both}; worker-b: draining`)).toBe("Needs memory and CPU on worker-a");
  expect(short(`worker-a: ${both}; worker-b: memory 900 MB free, needs 8000+2048`)).toBe("Needs memory on worker-a or worker-b");
  expect(short("worker-a: full 4/4; worker-b: full 2/2")).toBe("Needs a slot on worker-a or worker-b");
  expect(short("worker-a: cpu 8 of 8 cores requested, needs 2; worker-b: load 9 > 4; worker-c: 1 paused turn resume first")).toBe("Needs CPU on 3 hosts");
  expect(short("worker-a: lacks label gpu; worker-b: lacks label gpu")).toBe("No host can take it: lacks label gpu");
  expect(short("worker-a: lacks label gpu; worker-b: draining")).toBe("No host can take it");
  expect(short("host worker-b: draining", "followUps")).toBe("worker-b is draining");
  expect(short("current turn still running", "followUps")).toBe("Current turn still running");
  // Each reason the coordinator calls busy has words of its own.
  for (const w of ["full 1/1", "memory 1 MB free", "cpu pressure 90%", "load 9 > 4", "2 paused turns resume first", "waiting for a heartbeat after its last start", "held for t-9", "doctor not run yet", "frozen", "project paused"]) {
    expect(BUSY.test(w)).toBe(true);
    expect(shortReason([{ host: "worker-a", why: w }], false)).not.toBe(`worker-a: ${w}`);
  }
});

test("a lost host needs attention unless it is scheduled off", () => {
  expect(keys(queue({ hosts: [host("worker-a", { state: "lost" })] }))).toEqual(["lost:worker-a"]);
  expect(keys(queue({ hosts: [host("worker-a", { state: "lost", schedule: { off: "11:00-13:00", tz: "UTC" } })] }))).toEqual([]);
  expect(keys(queue({ hosts: [host("worker-a", { state: "asleep" })] }))).toEqual([]);
});

test("accounts need attention only when none is left on a host that answers", () => {
  const until = NOW + 60 * MIN, held = { name: "one", state: "held", until }, ok = { name: "two", state: "ok" };
  expect(keys(queue({ accountHolds: { one: until }, hosts: [host("worker-a", { accountStates: [held, ok] })] }))).toEqual([]);
  expect(keys(queue({ accountHolds: { one: until }, hosts: [host("worker-a", { accountStates: [held] }), host("worker-b", { state: "asleep", accountStates: [ok] })] }))).toEqual(["accounts"]);
});

test("low disk: by the setting, or under wd's own floor", () => {
  expect(keys(queue({ hosts: [host("worker-a", { diskFreePct: 9 })] }))).toEqual(["disk:worker-a"]);
  const v = buildView(queue({ hosts: [host("worker-a", { diskFreePct: 12, repos: { "acme/shop": "disk 12% free" } })] }), OPTS, NOW);
  expect(v.alerts).toMatchObject([{ key: "disk:worker-a", tone: "danger" }]);
});

test("a thread is quiet by its last step, and not while it is paused or its host is away", () => {
  const old = { activity: { at: NOW - 31 * MIN, text: "x" } }, on = (t: object, h: object = {}) => keys(queue({ hosts: [host("worker-a", { threads: [t], ...h })] }));
  expect(on(thread("t1", old))).toEqual(["quiet:t1:1"]);
  expect(on(thread("t1"))).toEqual([]);
  expect(on(thread("t1", { activity: null }))).toEqual(["quiet:t1:1"]);
  expect(on(thread("t1", { ...old, paused: true }))).toEqual([]);
  expect(on(thread("t1", old), { state: "asleep" })).toEqual([]);
});

test("queued work is stuck only when no reason clears by itself", () => {
  const q = (w: string | null, over: object = {}) => keys(queue({ queued: [queued("t1", w)], hosts: [host("worker-a"), host("worker-b", over)] }));
  expect(q("worker-a: draining; worker-b: missing label gpu")).toEqual(["stuck:t1"]);
  expect(q("worker-a: draining; worker-b: full 4/4")).toEqual([]);
  expect(q("worker-a: draining; worker-b: usage-limit hold until 2026-01-15T17:00:00.000Z")).toEqual([]);
  expect(q("worker-a: draining; worker-b: lost", { state: "lost", schedule: { off: "11:00-13:00", tz: "UTC" } })).toEqual([]);
  expect(q(null)).toEqual([]);
  const fresh = buildView(queue({ queued: [queued("t1", "worker-a: draining", NOW - MIN)] }), OPTS, NOW);
  expect([fresh.waiting[0]!.stuck, fresh.alerts.length]).toEqual([true, 0]);
});

test("one problem notifies once, also when it flaps", () => {
  const a = { key: "lost:worker-a", notify: true } as Alert;
  let r = newAlerts([a], {}, 0);
  expect(r.fresh).toEqual([a]);
  r = newAlerts([a], r.told, MIN); expect(r.fresh).toEqual([]);
  r = newAlerts([], r.told, 2 * MIN);
  r = newAlerts([a], r.told, 5 * MIN); expect(r.fresh).toEqual([]);
  r = newAlerts([], r.told, 6 * MIN);
  r = newAlerts([a], r.told, 30 * MIN); expect(r.fresh).toEqual([a]);
  expect(newAlerts([{ ...a, notify: false }], {}, 0)).toEqual({ fresh: [], told: {} });
});

test("the worker reads with the client's token, notifies, and keeps the last view when the coordinator is gone", async () => {
  const seen: string[] = [], calls: [string, any][] = [], store: Record<string, unknown> = {}, handlers: Record<string, (i: any) => Promise<any>> = {};
  let up = true;
  const coord = Bun.serve({ port: 0, fetch(r) {
    seen.push(`${r.method} ${new URL(r.url).pathname} ${r.headers.get("authorization")}`);
    if (!up) return new Response("", { status: 503 });
    return Response.json(r.url.includes("/steps") ? { steps: [{ at: 1, text: "hi" }] } : queue({ hosts: [host("worker-a", { state: "lost" })] }));
  } });
  const file = join(mkdtempSync(join(tmpdir(), "wd-monitor-")), "client.json"), before = process.env.WD_CLIENT_CONFIG;
  writeFileSync(file, JSON.stringify({ url: `http://localhost:${coord.port}`, token: "test-token" }));
  process.env.WD_CLIENT_CONFIG = file;
  const posts: any[] = [];
  const stop = start({
    log() {}, host: { async call(m, p) { calls.push([m, p]); if (m === "notifications.show") throw Error("muted"); } },
    panels: { handle(n, fn) { handlers[n] = fn; }, post(_, p) { posts.push(p); } }, commands: { register() {} },
    settings: { async get() { return undefined; } }, storage: { async get(k) { return store[k]; }, async set(k, v) { store[k] = v; } },
  }, 20);
  const until = async (ok: () => boolean) => { for (let i = 0; i < 200 && !ok(); i++) await Bun.sleep(10); expect(ok()).toBe(true); };
  try {
    expect((await handlers.snapshot!({})).view.alerts[0].key).toBe("lost:worker-a");
    expect(await handlers.steps!({ id: "t1" })).toEqual([{ at: 1, text: "hi" }]);
    await until(() => posts.length > 3);
    expect(calls.filter(([m]) => m === "notifications.show").length).toBe(1);
    up = false;
    await until(() => posts.at(-1).error !== null);
    expect(posts.at(-1)).toMatchObject({ view: { hosts: [{ name: "worker-a" }] }, error: "Cannot read wd: the coordinator answered 503" });
    await until(() => calls.at(-1)![1].text === "wd unreachable");
    expect(seen.every((s) => s.startsWith("GET ") && s.endsWith(" Bearer test-token"))).toBe(true);
  } finally {
    stop(); coord.stop(true);
    if (before === undefined) delete process.env.WD_CLIENT_CONFIG; else process.env.WD_CLIENT_CONFIG = before;
  }
});
