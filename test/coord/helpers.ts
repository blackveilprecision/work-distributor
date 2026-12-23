import { expect } from "bun:test";
import type { Deliver, DoctorRequest, DoctorResult, Heartbeat, Release, StartTurn, StopTurn, TurnEnd } from "../../src/shared/types";
import { parseConfig, type Config } from "../../src/coord/config";
import { Db } from "../../src/coord/db";
import { Reports } from "../../src/coord/reports";
import { Scheduler, type AgentClient } from "../../src/coord/scheduler";

export class FakeAgent implements AgentClient {
  started: { host: string; b: StartTurn }[] = [];
  stopped: { host: string; b: StopTurn }[] = [];
  released: { host: string; b: Release }[] = [];
  doctored: { host: string; b: DoctorRequest }[] = [];
  delivered: { host: string; b: Deliver }[] = [];
  takes = false;   // whether a running turn takes a delivered message; false, as an agent without /deliver
  down = new Set<string>();
  rejectStart: string | null = null;
  doctorGate: Promise<void> | null = null;   // hold doctors in flight, as a real one would be
  doctorOk = new Map<string, boolean>();   // "host|repo" -> result, default true
  async start(host: string, b: StartTurn) {
    if (this.down.has(host)) throw new Error("unreachable");
    if (this.rejectStart) return { ok: false, error: this.rejectStart };
    this.started.push({ host, b });
    return { ok: true };
  }
  async stop(host: string, b: StopTurn) { this.stopped.push({ host, b }); }
  async release(host: string, b: Release) { if (this.down.has(host)) throw new Error("unreachable"); this.released.push({ host, b }); }
  async deliver(host: string, b: Deliver) {
    if (this.down.has(host)) throw new Error("unreachable");
    this.delivered.push({ host, b });
    return this.takes;
  }
  async doctor(host: string, b: DoctorRequest): Promise<DoctorResult> {
    this.doctored.push({ host, b });
    await this.doctorGate;
    const ok = this.doctorOk.get(`${host}|${b.repoId}`) ?? true;
    return { ok, output: ok ? "ok" : "missing tool" };
  }
}

export function harness(over: Record<string, unknown> = {}) {
  const clock = { t: 1_000_000_000_000 };
  const cfg: Config = parseConfig({
    callerToken: "ct", db: ":memory:",
    hosts: { a: { url: "http://a", token: "ta" }, b: { url: "http://b", token: "tb" }, c: { url: "http://c", token: "tc" } },
    repos: {
      "o/app": { url: "git@x:o/app.git", defaultRef: "main", doctor: "true", requires: [] },
      "o/rs": { url: "git@x:o/rs.git", defaultRef: "dev", requires: [] },
    },
    ...over,
  });
  const now = () => clock.t;
  const db = new Db(":memory:", now);
  const posted: { url: string; body: any }[] = [];
  const hook = { ok: true };
  const reports = new Reports(db, now, async (url, body) => { posted.push({ url, body }); return hook.ok; });
  const agent = new FakeAgent();
  const sched = new Scheduler(db, cfg, agent, reports, now);
  return { clock, cfg, db, reports, agent, sched, posted, hook, advance: (ms: number) => { clock.t += ms; } };
}

export type H = ReturnType<typeof harness>;

export function hb(host: string, o: { os?: "linux" | "darwin"; memAvailMb?: number; diskFreePct?: number; diskFreeGb?: number; labels?: string[]; maxThreads?: number;
  problems?: string[]; loginOk?: boolean; piOk?: boolean; runners?: string[]; turns?: string[]; accounts?: string[]; units?: Heartbeat["units"]; cores?: number; load1?: number; cpuScore?: number;
  pressure?: { avg10: number; avg60: number }; busy?: number } = {}): Heartbeat {
  return {
    host, agentVersion: "t", labels: o.labels, maxThreads: o.maxThreads, accounts: o.accounts, units: o.units ?? [], turns: o.turns,
    probe: { os: o.os ?? "linux", cores: o.cores ?? 8, load1: o.load1 ?? 0, cpuScore: o.cpuScore, cpuPressure: o.pressure, cpuBusyPct: o.busy, memTotalMb: 32768, memAvailMb: o.memAvailMb ?? 16000, diskFreePct: o.diskFreePct ?? (o.diskFreeGb ?? 250) / 5,   // diskFreeGb: an agent that reports sizes, on a 500 GB disk; diskFreePct alone: one that reports only the percentage
      ...(o.diskFreePct == null ? { diskFreeBytes: (o.diskFreeGb ?? 250) * 1e9, diskTotalBytes: 500e9 } : {}),
      claudeVersion: "2.0", loginOk: o.loginOk ?? true, loginError: null, loginExpiresAt: null,
      piVersion: o.piOk ? "1.6.1" : null, piOk: o.piOk ?? false, piError: null, runners: o.runners, problems: o.problems ?? [] },
  };
}

// Heartbeat every host in `names`, then run a tick twice: the first tick starts the doctors, the second places.
export async function ready(h: H, names: string[], o: Parameters<typeof hb>[1] = {}) {
  for (const n of names) h.sched.onHeartbeat(hb(n, o));
  await h.sched.tick(); await h.sched.idle();
}

// Run a tick and check it starts exactly what plan() picked, in order, and what queue() shows as not waiting.
export async function agrees(h: H) {
  const p = h.sched.plan(), q = h.sched.queue([]);
  const picks = [...p.followUps, ...p.queued].filter((s) => s.host).map((s) => [s.t.id, s.host!.row.name]);
  expect([...q.followUps, ...q.queued].filter((e) => e.waiting === null).map((e) => e.id)).toEqual(picks.map(([id]) => id));
  const n = h.agent.started.length;
  await h.sched.tick();
  expect(h.agent.started.slice(n).map((s) => [s.b.thread, s.host])).toEqual(picks);
}

export const submit = (h: H, o: Record<string, unknown> = {}) =>
  h.sched.submit({ caller: "orch:x", repo: "o/app", prompt: "do it", ...o }).id;

export const turnEnd = (host: string, thread: string, epoch: number, turn: number, o: Partial<TurnEnd> = {}): TurnEnd => ({
  host, thread, epoch, turn, exitCode: 0, kind: "exited", stderrTail: "",
  result: { isError: false, text: "done", totalCostUsd: 1, durationMs: 5000 }, head: "abc123", pushed: true, pushError: null, memPeakMb: 1000, ...o,
});
