import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeHandler } from "../../src/coord/api";
import { backup, copyDb } from "../../src/coord/backup";
import { VERSION } from "../../src/shared/version";
import { harness as agentHarness } from "../agent/harness";
import { harness, hb, ready, submit, turnEnd } from "./helpers";

const HOUR = 3_600_000;
function api(over: Record<string, unknown> = {}) {
  const h = harness(over), handle = makeHandler(h.sched, h.reports);
  const call = async (method: string, path: string, body?: unknown, token = "ct") => {
    const r = await handle(new Request("http://x" + path, { method, headers: { authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) }));
    return { status: r.status, body: await r.json().catch(() => null) as any };
  };
  // Time passes with every host reporting, then a round.
  const pass = async (ms: number, ...hosts: string[]) => { h.advance(ms); for (const n of hosts) h.sched.onHeartbeat(hb(n)); await h.sched.tick(); };
  return { h, call, pass };
}

describe("a hold ends", () => {
  test("two hours after it was last set: drain, reservation and freeze", async () => {
    const { h, call, pass } = api();
    await ready(h, ["a"]);
    expect((await call("PUT", "/hosts/a/drain")).body).toMatchObject({ draining: true, drainUntil: h.clock.t + 2 * HOUR });
    expect((await call("PUT", "/hosts/a/reserve", { caller: "other" })).body).toMatchObject({ reservedFor: "other", reservedUntil: h.clock.t + 2 * HOUR });
    await call("PUT", "/freeze", { allow: [] });
    const id = submit(h);
    await pass(1.5 * HOUR, "a");
    await call("PUT", "/hosts/a/drain");   // renewed
    await pass(0.6 * HOUR, "a");
    const [a] = (await call("GET", "/hosts")).body;
    expect(a).toMatchObject({ draining: true, drainUntil: h.clock.t + 1.4 * HOUR, reservedFor: null, reservedUntil: null });
    expect((await call("GET", "/freeze")).body).toBeNull();
    expect(h.db.thread(id)!.state).toBe("queued");
    await pass(1.5 * HOUR, "a");
    expect(h.db.thread(id)!.state).toBe("running");
  });

  test("one set before holds had an end gets one at the first round, not an immediate end", async () => {
    const { h, call, pass } = api();
    h.db.setMeta("drain:a", "1"); h.db.setMeta("reserve:a", "other");
    await pass(0, "a");
    expect((await call("GET", "/hosts")).body[0]).toMatchObject({ draining: true, drainUntil: h.clock.t + 2 * HOUR, reservedFor: "other", reservedUntil: h.clock.t + 2 * HOUR });
    await pass(2 * HOUR, "a");
    expect((await call("GET", "/hosts")).body[0]).toMatchObject({ draining: false, reservedFor: null });
  });

  test("undone and set again, it has a full two hours", async () => {
    const { h, call } = api();
    await call("PUT", "/hosts/a/drain"); await call("DELETE", "/hosts/a/drain");
    expect(h.db.meta("ends:drain:a")).toBeNull();
    h.advance(HOUR);
    expect((await call("PUT", "/hosts/a/drain")).body.drainUntil).toBe(h.clock.t + 2 * HOUR);
  });
});

test("a hold set while an older coordinator ran does not take over an older hold's end", async () => {
  const { h, call, pass } = api();
  await call("PUT", "/hosts/a/drain"); await call("PUT", "/freeze", { allow: [] });
  h.advance(3 * HOUR);   // 0.4.86 knows no ends: it undoes and sets the hold, and leaves them
  h.db.setMeta("drain:a", String(h.clock.t)); h.db.setMeta("freeze", JSON.stringify({ allow: [], since: h.clock.t }));
  await pass(0, "a");
  expect((await call("GET", "/hosts")).body[0].drainUntil).toBe(h.clock.t + 2 * HOUR);
  expect((await call("GET", "/freeze")).body.until).toBe(h.clock.t + 2 * HOUR);
});

test("nor one set again for the same caller, once that end is past", async () => {
  const h = harness();
  h.db.setMeta("reserve:a", "x"); h.db.setMeta("ends:reserve:a", `${h.clock.t - HOUR} x`);
  await h.sched.tick();
  expect(h.sched.holdEnds("reserve:a")).toBe(h.clock.t + 2 * HOUR);
});

test("a freeze or reservation set during a round's first start stops the starts after it", async () => {
  for (const [path, body] of [["/freeze", { allow: [] }], ["/hosts/a/reserve", { caller: "other" }], ["/hosts/a/update", { back: true }]] as const) {
    const { h, call } = api();
    await ready(h, ["a"]);
    h.db.run("UPDATE hosts SET hb=json_set(hb,'$.agentVersion','0.4.88')"); h.db.setMeta("prev:a", "0.4.86");
    const first = submit(h), second = submit(h, { repo: "o/rs" });
    const start = h.agent.start.bind(h.agent);
    h.agent.start = async (host, b) => { await call("PUT", path, body); return start(host, b); };
    await h.sched.tick();
    expect(h.agent.started.map((s) => s.b.thread)).toEqual([first]);
    expect(h.db.thread(second)!.state).toBe("queued");
  }
});

test("a removed host leaves no hold or release behind", async () => {
  const { h, call } = api({ hosts: {} });
  await call("PUT", "/hosts/n", { url: "http://n:1" });
  h.db.run("INSERT INTO hosts(name,state,hb,seen) VALUES('n','ok',?,?)", JSON.stringify({ ...hb("n"), agentVersion: "0.0.1" }), h.clock.t);
  await call("PUT", "/hosts/n/drain"); await call("PUT", "/hosts/n/reserve", { caller: "x" }); await call("PUT", "/hosts/n/update", {});
  expect(h.db.all("SELECT k FROM meta WHERE k LIKE '%:n'")).toHaveLength(6);
  expect((await call("DELETE", "/hosts/n")).status).toBe(200);
  expect(h.db.all("SELECT k FROM meta WHERE k LIKE '%:n'")).toEqual([]);
});

describe("a paused project", () => {
  test("starts no turn, new or follow-up, holds no host, and has no end; the others go on", async () => {
    const { h, call, pass } = api();
    await ready(h, ["a"]);
    const ran = submit(h);
    await h.sched.tick();
    h.sched.onTurnEnd(turnEnd("a", ran, 1, 1));
    expect((await call("PUT", "/pauses/nope", {})).status).toBe(404);
    expect((await call("PUT", "/pauses/o%2Fapp", { note: "broken main" })).body).toEqual([expect.stringContaining("PAUSED: o/app since")]);
    await h.sched.send(ran, "more");
    const held = submit(h), other = submit(h, { repo: "o/rs" });
    await h.sched.tick();
    expect(h.agent.started.map((s) => s.b.thread)).toEqual([ran, other]);
    const q = (await call("GET", "/queue")).body;
    expect(q.queued).toMatchObject([{ id: held, waiting: "a: project paused", holds: null }]);
    expect(q.notices[0]).toContain("(broken main)");
    expect((await call("GET", "/hosts?repo=o%2Fapp")).body[0].why).toBe("project paused");
    for (let i = 0; i < 5; i++) await pass(HOUR, "a");
    expect(h.agent.started).toHaveLength(2);
    expect(h.reports.pending("orch:x").filter((r) => r.thread === held)).toEqual([]);
    expect((await call("DELETE", "/pauses/o%2Fapp")).body).toEqual([]);
    await pass(0, "a");
    expect(h.agent.started.slice(2).map((s) => [s.b.thread, s.b.turn]).sort()).toEqual([[held, 1], [ran, 2]].sort());
  });

  test("every status names it first", async () => {
    const { h, call } = api();
    await ready(h, ["a"]);
    const id = submit(h), mcp = async (name: string, args = {}) => (await call("POST", "/mcp/call", { name, arguments: args, caller: "orch:x" })).body;
    expect(Array.isArray(await mcp("wd_hosts"))).toBe(true);
    await call("PUT", "/pauses/o%2Fapp", {});
    const n = (await call("GET", "/notices")).body;
    expect(n).toHaveLength(1);
    expect(await mcp("wd_hosts")).toMatchObject({ notices: n, result: [{ name: "a" }, {}, {}] });
    expect(Object.keys(await mcp("wd_status", { thread: id }))).toEqual(["notices", "result"]);
    expect((await mcp("wd_queue")).notices).toEqual(n);
  });
});

describe("a host changes its release when told", () => {
  test("its heartbeat reply names the version until it runs it, and --back names the one before", async () => {
    const { h, call } = api();
    const beat = async (agentVersion: string) => { const r = (await call("POST", "/agent/heartbeat", { ...hb("a"), agentVersion }, "ta")).body; expect(r.version).toBe(r.update); return r.update; };
    expect((await call("PUT", "/hosts/a/update", {})).status).toBe(409);   // never seen
    expect(await beat("0.0.1")).toBeUndefined();
    expect((await call("PUT", "/hosts/a/update", { back: true })).status).toBe(409);
    expect((await call("PUT", "/hosts/a/update", {})).body).toMatchObject({ agentVersion: "0.0.1", updateTo: VERSION });
    expect([await beat("0.0.1"), await beat("0.0.1"), await beat(VERSION), await beat(VERSION)]).toEqual([VERSION, VERSION, undefined, undefined]);
    expect((await call("PUT", "/hosts/a/update", { back: true })).body.updateTo).toBe("0.0.1");
    expect([await beat(VERSION), await beat("0.0.1"), await beat("0.0.1")]).toEqual(["0.0.1", undefined, undefined]);
    expect((await call("GET", "/hosts")).body[0].updateTo).toBeNull();
    expect((await call("PUT", "/hosts/zzz/update", {})).status).toBe(404);
  });
});

test("healthz answers ok only while rounds begin", async () => {
  const { h, call } = api();
  const health = async () => (await call("GET", "/healthz", undefined, "")).status;
  expect(await health()).toBe(503);
  await h.sched.tick();
  h.advance(60_000);
  expect(await health()).toBe(200);
  h.advance(1);
  expect(await health()).toBe(503);
});

test("a host with a no-push thread does not go back to a release that would push it", async () => {
  const { h, call } = api();
  await ready(h, ["a"]);
  h.sched.onHeartbeat({ ...hb("a"), turns: [] });
  const id = submit(h, { noPush: true });
  await h.sched.tick();
  expect(h.db.thread(id)!.host).toBe("a");
  h.db.setMeta("prev:a", "0.4.86");
  const no = await call("PUT", "/hosts/a/update", { back: true });
  expect([no.status, no.body.error]).toEqual([409, expect.stringContaining(id)]);
  h.db.setMeta("prev:a", "0.4.88");
  expect((await call("PUT", "/hosts/a/update", { back: true })).status).toBe(200);
  h.db.setMeta("prev:a", "0.4.86"); h.db.run("UPDATE threads SET released=1 WHERE id=?", id);
  expect((await call("PUT", "/hosts/a/update", { back: true })).status).toBe(200);
  expect(h.sched.eligibility("o/app").a).toBe("going back to 0.4.86");   // until it runs that
  h.sched.onHeartbeat({ ...hb("a"), agentVersion: "0.4.86" });
  expect(h.sched.eligibility("o/app").a).toBeNull();
});

test("nor does one that may still hold what an unanswered start of such a thread left there", async () => {
  const { h, call } = api();
  await ready(h, ["a", "b"]);
  h.sched.onHeartbeat({ ...hb("a"), turns: [] });
  h.db.setMeta("prev:a", "0.4.86");
  const id = submit(h, { noPush: true });
  h.db.run("UPDATE threads SET state='running', host='b', turns=2 WHERE id=?", id);
  h.db.run("INSERT INTO turns(thread,n,host,kind,ended) VALUES(?,1,'a','never-started',?)", id, h.clock.t);
  const back = async () => (await call("PUT", "/hosts/a/update", { back: true })).status;
  h.advance(72 * HOUR);
  expect(await back()).toBe(409);   // not ended yet, so the sweep there has kept it
  h.db.run("UPDATE threads SET state='done', released=1, final_at=? WHERE id=?", h.clock.t, id);
  expect(await back()).toBe(409);
  h.advance(49 * HOUR);
  expect(await back()).toBe(200);
});

test("a host that changed its release since the plan was made gets no start from it", async () => {
  const h = harness(); await ready(h, ["a", "b"]);
  h.sched.onHeartbeat({ ...hb("b"), turns: [] });   // new enough for a no-push thread
  submit(h, { requires: ["a"] }); const second = submit(h, { requires: ["b"], noPush: true });
  const start = h.agent.start.bind(h.agent);
  h.agent.start = async (host, b) => { h.sched.onHeartbeat({ ...hb("b"), agentVersion: "0.4.87" }); return start(host, b); };   // while the first start is on its way
  await h.sched.tick();
  expect(h.agent.started.map((s) => s.host)).toEqual(["a"]);
  expect(h.db.thread(second)!.state).toBe("queued");
});

describe("the database copy", () => {
  test("lands on the other host with the settings, readable only by its user, and opens", async () => {
    const box = await agentHarness(), dir = mkdtempSync(join(tmpdir(), "wd-copy-"));
    try {
      const file = join(dir, "coord.json");
      writeFileSync(file, '{"callerToken":"secret"}');
      const { h } = api({ backupHost: "box", db: join(dir, "wd.sqlite"), hosts: { box: { url: `http://127.0.0.1:${box.agent.port}`, token: "tok" } } });
      const id = submit(h);
      for (let i = 0; i < 2; i++) {   // the second one replaces the first
        await backup(h.sched, file);
        expect(h.sched.backupError).toBeNull();
      }
      const to = join(box.cfg.dataDir, "coord"), copy = new Database(join(to, "wd.sqlite"), { readonly: true });
      expect(copy.query("SELECT id FROM threads").all()).toEqual([{ id }]);
      copy.close();
      expect(readFileSync(join(to, "coord.json"), "utf8")).toBe('{"callerToken":"secret"}');
      expect([to, join(to, "wd.sqlite"), join(to, "coord.json")].map((f) => (statSync(f).mode & 0o777).toString(8))).toEqual(["700", "600", "600"]);
      expect(existsSync(join(dir, "wd.sqlite.copy"))).toBe(false);
      const big = await fetch(`http://127.0.0.1:${box.agent.port}/backup/wd.sqlite`, { method: "POST", headers: { authorization: "Bearer tok" }, body: new Uint8Array(130 * 2 ** 20) });
      expect([big.status, statSync(join(to, "wd.sqlite")).size]).toEqual([200, 130 * 2 ** 20]);
      const wrong = await fetch(`http://127.0.0.1:${box.agent.port}/backup/coord.json`, { method: "POST", body: "x" });
      expect(wrong.status).toBe(401);
      expect((await fetch(`http://127.0.0.1:${box.agent.port}/backup/..%2Fagent.json`, { method: "POST", headers: { authorization: "Bearer tok" }, body: "{}" })).status).toBe(404);
    } finally { await box.cleanup(); rmSync(dir, { recursive: true, force: true }); }
  });

  test("has every row but the events of turns that are over, and never gives an id again", () => {
    const dir = mkdtempSync(join(tmpdir(), "wd-copy-"));
    try {
      const { h } = api(), a = submit(h), b = submit(h), path = join(dir, "c.sqlite");
      h.db.run("UPDATE threads SET state='running', turns=2 WHERE id=?", a);   // its turn 2 was just cancelled
      h.db.run("UPDATE threads SET state='idle', turns=2 WHERE id=?", b);
      for (const id of [a, b]) for (const n of [1, 2]) {
        h.db.run("INSERT INTO turns(thread,n,epoch,started,ended,result) VALUES(?,?,?,1,5,'r')", id, n, n);
        h.db.run(`INSERT INTO events(thread,turn,"offset",next_offset,line,at) VALUES(?,?,0,9,'[]',1)`, id, n);
      }
      h.db.run("INSERT INTO sends(thread,text) VALUES('t','x')");
      h.db.run("DELETE FROM sends");
      h.db.raw.exec("ALTER TABLE hosts RENAME TO old; CREATE TABLE hosts(since INTEGER, name TEXT PRIMARY KEY, hb TEXT, seen INTEGER, state TEXT, reason TEXT, gone TEXT); DROP TABLE old");   // columns in another order, as after an upgrade
      h.db.run("INSERT INTO hosts(name,hb,since) VALUES('h','{}',7)");
      writeFileSync(join(dir, "bad.sqlite"), "not a database, and long enough to be read as one".repeat(20));
      expect(() => copyDb(h.db, join(dir, "bad.sqlite"))).toThrow();
      h.db.raw.exec("ALTER TABLE meta RENAME TO m2");
      expect(() => copyDb(h.db, join(dir, "half.sqlite"))).toThrow("meta");   // fails with the copy attached
      h.db.raw.exec("ALTER TABLE m2 RENAME TO meta");
      copyDb(h.db, path);
      const copy = new Database(path), rows = (d: Database, sql: string) => d.query(sql).all();
      expect(rows(copy, "SELECT type, name FROM sqlite_master ORDER BY name")).toEqual(rows(h.db.raw, "SELECT type, name FROM sqlite_master ORDER BY name"));
      expect(rows(copy, "SELECT * FROM hosts")).toEqual([{ name: "h", hb: "{}", seen: null, state: null, reason: null, since: 7 }]);
      const names = (rows(copy, "SELECT name FROM sqlite_master WHERE type='table'") as { name: string }[]).map((r) => r.name).filter((n) => !["events", "hosts", "sqlite_sequence"].includes(n));
      for (const name of names) expect([name, rows(copy, `SELECT * FROM ${name}`)]).toEqual([name, rows(h.db.raw, `SELECT * FROM ${name}`)]);
      expect(rows(copy, "SELECT thread, turn FROM events")).toEqual([{ thread: a, turn: 2 }]);
      // Ids given after the copy was made are not given again by a coordinator started from it.
      expect(rows(h.db.raw, "INSERT INTO sends(thread) VALUES('t') RETURNING id")).toEqual([{ id: 2 }]);
      expect(rows(copy, "INSERT INTO sends(thread) VALUES('t') RETURNING id")).toEqual([{ id: 1_000_002 }]);
      expect(rows(copy, "INSERT INTO reports(thread) VALUES('t') RETURNING id")).toEqual([{ id: 1_000_001 }]);   // none was given yet
      expect(rows(copy, "PRAGMA user_version")).toEqual(rows(h.db.raw, "PRAGMA user_version"));
      copy.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("one that fails for 15 minutes stands at the top of every status, with why", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wd-copy-"));
    try {
      const { h, call } = api({ backupHost: "box", db: join(dir, "wd.sqlite"), hosts: { box: { url: "http://127.0.0.1:1", token: "tok" } } });
      await backup(h.sched, join(dir, "coord.json"));
      expect(h.sched.backupError).toContain("connect");
      expect((await call("GET", "/notices")).body).toEqual([]);
      h.advance(15 * 60_000 + 1);
      expect((await call("GET", "/notices")).body).toEqual([`NO DATABASE COPY on box yet: ${h.sched.backupError}`]);
      h.db.setMeta("backup", String(h.clock.t));
      expect((await call("GET", "/notices")).body).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
