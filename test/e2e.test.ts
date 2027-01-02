// End to end: a real coordinator process, a real agent process (systemd units on Linux, process groups on macOS) running
// fake-claude against a local bare repo, driven through the HTTP API, the CLI and the MCP server over stdio.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Database } from "bun:sqlite";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Report, ThreadView } from "../src/shared/types";
import { VERSION } from "../src/shared/version";

const ROOT = join(import.meta.dir, "..");
const MAIN = join(ROOT, "src/main.ts");
const root = mkdtempSync(join(tmpdir(), "wd-e2e-"));
const origin = join(root, "origin.git"), dataDir = join(root, "agent-data"), dbFile = join(root, "wd.sqlite");
const TOKEN = "caller-tok", HOST_TOKEN = "host-tok", CALLER = "e2e:main";
const procs: Bun.Subprocess[] = [];
let coordUrl = "", agentPort = 0, agentCfg = "", agent: Bun.Subprocess;

const sh = (cwd: string, ...cmd: string[]) => {
  const r = Bun.spawnSync(cmd, { cwd, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
  if (r.exitCode !== 0) throw new Error(`${cmd.join(" ")}: ${r.stderr}`);
  return r.stdout.toString().trim();
};
const freePort = () => { const s = Bun.serve({ port: 0, fetch: () => new Response("") }); const p = s.port!; s.stop(true); return p; };
async function until<T>(fn: () => T | undefined | false | Promise<T | undefined | false>, ms = 30_000, what = "condition"): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(100)) { const v = await fn(); if (v) return v; }
  throw new Error(`timed out waiting for ${what}`);
}
const api = async (method: string, path: string, body?: unknown, caller = CALLER) => {
  const r = await fetch(coordUrl + path.replace("{c}", encodeURIComponent(caller)), {
    method, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${await r.text()}`);
  return r.json() as Promise<any>;
};
const cli = async (env: Record<string, string>, ...args: string[]) => {
  const p = Bun.spawn([process.execPath, MAIN, ...args], { env: { ...process.env, WD_URL: coordUrl, WD_TOKEN: TOKEN, WD_CALLER: CALLER, ...env }, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code: p.exitCode, out: out.trim(), err: err.trim() };
};
const reportsOf = async (thread: string, caller = CALLER): Promise<Report[]> => (await api("GET", "/reports?caller={c}", undefined, caller) as Report[]).filter((r) => r.thread === thread);
const view = (id: string): Promise<ThreadView> => api("GET", `/threads/${id}`);
const submit = (prompt: string, extra: object = {}): Promise<{ id: string }> => api("POST", "/threads", { caller: CALLER, repo: "o/r", prompt, ...extra });
const turnDir = (id: string) => join(dataDir, "turns", `${id}-1-1`);
const dbEvents = (id: string): string[] => {
  const d = new Database(dbFile, { readonly: true });
  try { return (d.query(`SELECT line FROM events WHERE thread=? AND turn=1 ORDER BY "offset"`).all(id) as { line: string }[]).flatMap((r) => JSON.parse(r.line) as string[]); } finally { d.close(); }
};
const startAgent = (wd = [process.execPath, MAIN], env: Record<string, string> = {}) => {
  const p = Bun.spawn([...wd, "agent", "--config", agentCfg], { env: { ...process.env, ...env }, stdout: "ignore", stderr: "ignore", stdin: "ignore" });
  procs.push(p);
  return p;
};
const branchHead = (b: string) => Bun.spawnSync(["git", "--git-dir", origin, "rev-parse", "--verify", "-q", `refs/heads/${b}`]).stdout.toString().trim();

beforeAll(async () => {
  sh(root, "git", "init", "-q", "--bare", "-b", "main", origin);
  const seed = join(root, "seed");
  sh(root, "git", "clone", "-q", origin, seed);
  writeFileSync(join(seed, "README"), "seed\n");
  sh(seed, "git", "add", "README"); sh(seed, "git", "commit", "-qm", "seed"); sh(seed, "git", "push", "-q", "origin", "HEAD:main");

  const claude = join(root, "claude");
  writeFileSync(claude, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(ROOT, "test/fake-claude.ts"))} "$@"\n`);
  chmodSync(claude, 0o755);

  const coordPort = freePort(); agentPort = freePort();
  coordUrl = `http://127.0.0.1:${coordPort}`;
  const coordCfg = join(root, "coord.json");
  writeFileSync(coordCfg, JSON.stringify({
    listen: `127.0.0.1:${coordPort}`, db: dbFile, callerToken: TOKEN, tickMs: 300,
    placement: { capabilities: {}, operatorTokenHash: createHash("sha256").update("test-operator").digest("hex") },
    hosts: { h1: { url: `http://127.0.0.1:${agentPort}`, token: HOST_TOKEN } },
    repos: { "o/r": { url: origin, defaultRef: "main", requires: [] } },
    floors: { diskFreeGb: 0, diskFreePct: 0, memReserveMb: 0, loadPerCore: 1e9 },   // the host is this machine: its real load must not gate the tests
  }));
  agentCfg = join(root, "agent.json");
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(agentCfg, JSON.stringify({
    name: "h1", listen: `127.0.0.1:${agentPort}`, coordUrl, token: HOST_TOKEN, dataDir, claude,
    heartbeatSec: 1, tailMs: 100, labels: ["e2e-label"], maxThreads: 8, path: process.env.PATH, diskMinPct: 0, codex: "/no-codex",
  }));
  procs.push(Bun.spawn([process.execPath, MAIN, "coord"], { env: { ...process.env, WD_CONFIG: coordCfg }, stdout: "ignore", stderr: "ignore", stdin: "ignore" }));
  await until(async () => (await fetch(coordUrl + "/healthz").catch(() => null))?.ok, 15_000, "coordinator up");
  agent = startAgent();
  await until(async () => (await api("GET", "/hosts")).find((h: any) => h.name === "h1" && h.state === "ok"), 60_000, "host h1 ok");
}, 90_000);

afterAll(() => {
  for (const p of procs) try { p.kill("SIGKILL"); } catch {}
  Bun.spawnSync(["pkill", "-f", `${root}/`]);   // only turns started under this test's own temp dir
  try { rmSync(root, { recursive: true, force: true }); } catch {}
});

let commitId = "";

test("three threads each produce exactly one turn report with the right outcome", async () => {
  const out = await cli({}, "submit", "o/r", "COMMIT make a file", "--tag", "commit");
  expect(out.code).toBe(0);
  commitId = JSON.parse(out.out).id;
  // requires: placement only works if the agent sends its labels in heartbeats.
  const failId = (await submit("FAIL please", { tag: "fail", requires: ["e2e-label"] })).id;
  const sleepId = (await submit("SLEEP:3 wait", { tag: "sleep" })).id;

  for (const id of [commitId, failId, sleepId]) await until(async () => (await reportsOf(id)).length > 0, 40_000, `report for ${id}`);
  await Bun.sleep(1500);   // a duplicate report would have shown up by now

  const [c, f, s] = await Promise.all([commitId, failId, sleepId].map((i) => reportsOf(i)));
  expect([c.length, f.length, s.length]).toEqual([1, 1, 1]);

  expect(c[0]).toMatchObject({ kind: "turn", state: "idle", isError: false, pushed: true, tag: "commit", host: "h1", branch: `wd/${commitId}` });
  expect(c[0].head).toMatch(/^[0-9a-f]{40}$/);
  expect(branchHead(`wd/${commitId}`)).toBe(c[0].head!);
  expect(c[0].message).toContain("fake done");

  expect(f[0]).toMatchObject({ isError: true, pushed: false, tag: "fail" });
  expect(f[0].message).toContain("fake failure");
  expect(branchHead(`wd/${failId}`)).toBe("");

  expect(s[0]).toMatchObject({ kind: "turn", state: "idle", isError: false, pushed: false });
  expect(s[0].turnSeconds).toBeGreaterThanOrEqual(2);
  for (const r of [...c, ...f, ...s]) await api("POST", `/reports/${r.id}/ack`);
}, 90_000);

test("a follow-up on the idle thread resumes the same session and reports again", async () => {
  expect((await view(commitId)).state).toBe("idle");
  const sent = await cli({}, "send", commitId, "COMMIT", "again");
  expect(sent.code).toBe(0);
  const r2 = await until(async () => (await reportsOf(commitId))[0], 40_000, "second report");
  expect(r2).toMatchObject({ kind: "turn", state: "idle", isError: false, pushed: true });
  expect(r2.message).toContain("turn 2");   // fake-claude counts turns per session id, so --resume reached the same session
  const first = (await view(commitId));
  expect(first.turns).toBe(2);
  expect(branchHead(`wd/${commitId}`)).toBe(r2.head!);
  expect(first.costUsd).toBeCloseTo(0.04, 5);   // cumulative totals, recorded as differences
  expect(r2.turnCostUsd).toBeCloseTo(0.02, 5);
  await api("POST", `/reports/${r2.id}/ack`);
}, 60_000);

test("a send to a running thread reaches its turn mid-turn, once, and no follow-up turn runs", async () => {
  const id = (await submit("SLEEP:4 midturn")).id;
  await until(async () => (await view(id)).state === "running" && existsSync(join(turnDir(id), "out.jsonl")), 30_000, "running");
  const sent = await cli({}, "send", id, "also", "this");
  expect(sent.code).toBe(0);
  expect(JSON.parse(sent.out)).toEqual({ queued: 1, state: "delivered" });
  const r = await until(async () => (await reportsOf(id))[0], 40_000, "report");
  expect(r).toMatchObject({ kind: "turn", state: "idle", isError: false });
  expect(dbEvents(id).filter((l) => l.includes("read mid-turn:") && l.includes("also this"))).toHaveLength(1);
  await Bun.sleep(3000);   // a few ticks: an unanswered send would have started turn 2 by now
  expect((await view(id)).turns).toBe(1);
  expect((await reportsOf(id))).toHaveLength(1);
  await api("POST", `/reports/${r.id}/ack`);
}, 90_000);

test("cancelling a running thread gives a final cancelled report", async () => {
  const id = (await submit("SLEEP:60 long")).id;
  await until(async () => (await view(id)).state === "running" && existsSync(join(turnDir(id), "out.jsonl")), 30_000, "running");
  await view(id);
  await api("POST", `/threads/${id}/cancel`);
  const r = await until(async () => (await reportsOf(id)).find((x) => x.kind === "final"), 30_000, "final report");
  expect(r.state).toBe("cancelled");
  expect((await reportsOf(id)).length).toBe(1);
  await api("POST", `/reports/${r.id}/ack`);
  await until(() => Bun.spawnSync(["pgrep", "-f", `${turnDir(id)}`]).stdout.toString().trim() === "", 15_000, "turn process gone");
}, 90_000);

test("restarting the agent mid-turn loses and repeats no events and the turn still reports", async () => {
  const id = (await submit("TICK:40 SLEEP:2 restart me")).id;
  await until(() => dbEvents(id).length >= 4, 30_000, "some events");
  agent.kill("SIGTERM");
  await agent.exited;
  const before = dbEvents(id).length;
  await Bun.sleep(1500);   // the turn keeps running detached while no agent is up
  agent = startAgent();
  const r = await until(async () => (await reportsOf(id))[0], 60_000, "report after restart");
  expect(r).toMatchObject({ kind: "turn", state: "idle", isError: false });
  await Bun.sleep(500);
  const file = readFileSync(join(turnDir(id), "out.jsonl"), "utf8").split("\n").filter(Boolean);
  const got = dbEvents(id);
  expect(got.length).toBeGreaterThan(before);
  expect(got).toEqual(file.map((l) => (l.length > 8000 ? l.slice(0, 8000) : l)));
  expect((await reportsOf(id)).length).toBe(1);
  await api("POST", `/reports/${r.id}/ack`);
}, 120_000);

test("a turn whose process vanished with the host (no exit file) is resumed as turn 2 after the agent restarts", async () => {
  const id = (await submit("SLEEP:60 vanish")).id;
  await until(async () => (await view(id)).state === "running" && existsSync(join(turnDir(id), "pid")), 30_000, "running");
  const pgid = Number(readFileSync(join(turnDir(id), "pid"), "utf8"));   // run.sh leads its own process group
  // Like a reboot: the agent is down, then everything of the turn dies at once, run.sh included, so no exit file is written.
  agent.kill("SIGTERM");
  await agent.exited;
  process.kill(-pgid, "SIGKILL");
  // A reboot forgets transient units too; left "failed", the unit would read as killed. stop waits for it to settle.
  if (process.platform === "linux") for (const c of ["stop", "reset-failed"]) Bun.spawnSync(["systemctl", "--user", c, `wd-${id}-1-1`]);
  expect(existsSync(join(turnDir(id), "exit"))).toBe(false);
  agent = startAgent();
  const rs = await until(async () => { const r = await reportsOf(id); return r.length >= 2 && r; }, 60_000, "two reports");
  expect(rs[0]).toMatchObject({ kind: "turn", reason: "host-restart: resuming", isError: false, host: "h1" });
  expect(rs[1]).toMatchObject({ kind: "turn", state: "idle", isError: false, reason: null, host: "h1" });
  expect(rs[1].message).toContain("turn 2");    // the same session, resumed
  const v = await view(id);
  expect(v).toMatchObject({ state: "idle", turns: 2, epoch: 2 });
  expect(readFileSync(join(dataDir, "turns", `${id}-2-2`, "prompt.txt"), "utf8")).toBe("You were interrupted by a host restart. Continue where you left off.");
  expect(readFileSync(join(dataDir, "turns", `${id}-2-2`, "run.sh"), "utf8")).toContain("'--resume'");
  await Bun.sleep(1000);
  expect((await reportsOf(id)).length).toBe(2);   // no further turn
  for (const r of rs) await api("POST", `/reports/${r.id}/ack`);
}, 120_000);

test("the MCP server turns a new report into a channel notification; wd_ack acks it", async () => {
  const caller = "e2e:mcp";
  const client = new Client({ name: "e2e", version: "0" });
  const events: any[] = [];
  client.fallbackNotificationHandler = async (n) => { if (n.method === "notifications/claude/channel") events.push(n.params); };
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [MAIN, "mcp"],
    env: { ...process.env, WD_URL: coordUrl, WD_TOKEN: TOKEN, WD_CALLER: caller } as Record<string, string>,
  }));
  try {
    expect(client.getServerCapabilities()?.experimental).toHaveProperty("claude/channel");
    const sub: any = await client.callTool({ name: "wd_submit", arguments: { repo: "o/r", prompt: "COMMIT via mcp", tag: "m" } });
    const id = JSON.parse(sub.content[0].text).id as string;
    const ev = await until(() => events.find((e) => e.meta?.thread === id), 40_000, "channel notification");
    expect(ev.meta).toMatchObject({ thread: id, state: "idle", kind: "turn", tag: "m" });
    expect(String(ev.content)).toContain(id);
    expect((await reportsOf(id, caller)).length).toBe(1);      // pushing alone never acks
    await client.callTool({ name: "wd_ack", arguments: { id: Number(ev.meta.report) } });
    await until(async () => (await reportsOf(id, caller)).length === 0, 10_000, "report acked");
    expect(events.filter((e) => e.meta?.thread === id).length).toBe(1);
  } finally { await client.close(); }
}, 90_000);

test("the CLI lists hosts and threads", async () => {
  const h = await cli({}, "hosts");
  expect(h.code).toBe(0);
  expect(h.out).toContain("h1\tok");
  const l = await cli({}, "ls", "--all");
  expect(l.out).toContain(commitId);
  expect((await cli({ WD_TOKEN: "wrong" }, "hosts")).code).toBe(1);
});

test.skipIf(process.platform !== "linux")("extend survives agent recovery and runs the command once past its first deadline", async () => {
  const marker = join(root, "runs");
  const submission = await cli({ WD_TOKEN: "test-operator" }, "submit", "o/r", `echo run >> '${marker}'; sleep 10; echo finished`,
    "--runner", "command", "--memory-override", "256M", "--memory-reason", "bounded watchdog test", "--max-time", "8s");
  expect(submission.code).toBe(0);
  const { id, memoryMb } = JSON.parse(submission.out);
  expect(memoryMb).toBe(256);
  await until(async () => (await view(id)).runtime?.maxSec === 8, 30_000, "live watchdog");
  const denied = await fetch(`${coordUrl}/threads/${id}/extend`, { method: "POST", headers: { authorization: `Bearer ${HOST_TOKEN}` }, body: JSON.stringify({ maxTime: "30s" }) });
  expect(denied.status).toBe(401);
  const result = await cli({}, "extend", id, "--max-time", "20s");
  expect(result.code).toBe(0);
  expect(JSON.parse(result.out)).toMatchObject({ maxSec: 8, requestedSec: 20, pending: true });
  await until(async () => (await view(id)).runtime?.maxSec === 20, 10_000, "watchdog ack");
  expect(await api("POST", `/threads/${id}/extend`, { maxTime: "20s" })).toMatchObject({ pending: false, maxSec: 20 });
  const before = (await view(id)).runtime!.elapsedMs!;
  expect(before).toBeGreaterThan(0);
  agent.kill("SIGTERM");
  await agent.exited;
  agent = startAgent();
  await until(async () => ((await view(id)).runtime?.elapsedMs ?? 0) > before, 7000, "recovered watchdog clock");
  await until(async () => (await reportsOf(id)).length, 30_000, "command report");
  expect(await reportsOf(id)).toMatchObject([{ state: "done", exitCode: 0, message: "finished\n" }]);
  expect(readFileSync(marker, "utf8")).toBe("run\n");
  expect(await view(id)).toMatchObject({ runtime: { maxSec: 20, pending: false } });
}, 60_000);

// Only a compiled wd updates itself, so both releases are real binaries: this source, and a copy of it that calls itself 0.0.1.
test.skipIf(process.platform !== "linux")("an agent updates while a command runs, which runs once and reports after it", async () => {
  const old = join(root, "old"), exe = join(root, "bin/wd"), release = join(root, "release-wd"), marker = join(root, "update-runs");
  cpSync(join(ROOT, "src"), join(old, "src"), { recursive: true });
  symlinkSync(join(ROOT, "node_modules"), join(old, "node_modules"));
  writeFileSync(join(old, "package.json"), readFileSync(join(ROOT, "package.json"), "utf8").replace(/"version": "[^"]+"/, '"version": "0.0.1"'));
  sh(old, process.execPath, "build", "--compile", "src/main.ts", "--outfile", exe);
  sh(ROOT, process.execPath, "build", "--compile", "src/main.ts", "--outfile", release);
  let downloads = 0;
  const server = Bun.serve({ port: 0, fetch: (req) => {
    if (new URL(req.url).pathname !== `/v${VERSION}/wd-linux-${process.arch}`) return new Response("no", { status: 404 });
    downloads++;
    return new Response(Bun.file(release));
  } });
  try {
    const env = { WD_RELEASES: `http://127.0.0.1:${server.port}` };
    agent.kill("SIGTERM");
    await agent.exited;
    agent = startAgent([exe], env);
    const version = async () => (await api("GET", "/hosts")).find((h: any) => h.name === "h1").agentVersion;
    await until(async () => (await version()) === "0.0.1", 15_000, "the old release");
    const submission = await cli({ WD_TOKEN: "test-operator" }, "submit", "o/r", `echo run >> '${marker}'; until [ -e '${marker}.go' ]; do sleep 0.2; done; echo finished`,
      "--runner", "command", "--memory-override", "256M", "--memory-reason", "bounded update test", "--max-time", "2m");
    expect(submission.code).toBe(0);
    const { id } = JSON.parse(submission.out);
    await until(async () => existsSync(marker) && (await view(id)).runtime?.maxSec === 120, 30_000, "the command under its watchdog");
    await api("PUT", "/hosts/h1/update", {});
    expect(await Promise.race([agent.exited, Bun.sleep(30_000).then(() => "still up")])).toBe(0);
    agent = startAgent([exe], env);   // as systemd does
    await until(async () => (await version()) === VERSION, 15_000, "the new release");
    expect(await view(id)).toMatchObject({ state: "running", epoch: 1 });
    expect(await reportsOf(id)).toEqual([]);
    writeFileSync(`${marker}.go`, "");
    await until(async () => (await reportsOf(id)).length, 30_000, "command report");
    expect(await reportsOf(id)).toMatchObject([{ state: "done", exitCode: 0, message: "finished\n" }]);
    expect(readFileSync(marker, "utf8")).toBe("run\n");
    expect(downloads).toBe(1);
  } finally { server.stop(true); }
}, 180_000);
