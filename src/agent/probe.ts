// What the host looks like right now, and whether it can run a session at all. Anything in `problems` refuses the host.
import { existsSync, mkdirSync, readFileSync, statfsSync, writeFileSync } from "node:fs";
import { cpus, freemem, loadavg, totalmem, userInfo } from "node:os";
import { join } from "node:path";
import type { Probe } from "../shared/types";
import { type AgentConfig, codexBin, envFromFile, run } from "./config";
import { accountNames } from "./launch";
import { USAGE_LIMIT } from "../shared/result";

interface Login { at: number; ok: boolean; error: string | null; expires: number | null; claude: string; account: string; fails: number }
// A good check is kept for an hour. A failing one is retried after 2, 4, 8 ... minutes, at most hourly: a host whose
// own login stays broken (its threads run on account tokens) would otherwise start a session every two minutes.
const fresh = (c: { at: number; ok: boolean; fails?: number }) => Date.now() - c.at < (c.ok ? 3_600_000 : Math.min(60, 2 ** (c.fails ?? 1)) * 60_000);
let login: Login | null = null, gen = 0;
// A check still running when the cache is reset must not store its (now stale) result afterwards, and a result is
// only reused for the claude it checked (several agents share this module in tests).
export const resetLoginCache = () => { login = null; gen++; };
// A good login is cached for an hour, but a login can expire inside that hour (a refresh token used up elsewhere):
// a turn that failed on authentication drops the cache, so the next heartbeat checks again and the host is refused.
export function noteTurnResult(r: { isError: boolean; text: string | null } | null) {
  if (r?.isError && /failed to authenticate|oauth|not logged in|please run \/login/i.test(r.text ?? "")) resetLoginCache();
}

const noKeys = (env: Record<string, string>) => Object.fromEntries(Object.entries(env).filter(([k]) => !k.endsWith("_API_KEY")));

interface Pi { at: number; ok: boolean; error: string | null; version: string | null; fails: number }
let pi: Pi | null = null, piGen = 0;
export const resetPiCache = () => { pi = null; piGen++; };

// pi's readiness: the binary answers, and one tiny real call on the probe model succeeds, in the same fixed
// environment a turn gets. Cached like the login check.
export async function piCheck(cfg: AgentConfig): Promise<Pi> {
  if (pi && fresh(pi)) return pi;
  const user = process.env.USER ?? userInfo().username, mine = piGen;
  const env = { ...envFromFile(cfg.envFile), HOME: process.env.HOME ?? userInfo().homedir, USER: user, LOGNAME: user, PATH: process.env.PATH };
  const fail = (error: string, version: string | null = null): Pi => { const r = { at: Date.now(), ok: false, error, version, fails: (pi?.fails ?? 0) + 1 }; if (mine === piGen) pi = r; return r; };
  const v = await run([cfg.pi!, "--version"], { timeout: 20_000 });
  if (!v.ok) return fail(`pi not runnable (${cfg.pi}): ${v.err.slice(0, 200)}`);
  const version = v.out.split(/\s+/)[0] || null;
  const r = await run([cfg.pi!, "-p", "--mode", "text", "--approve", "--no-session", ...(cfg.piProbe?.model ? ["--model", cfg.piProbe.model] : []), "Reply with exactly: ok"], {
    cwd: cfg.dataDir, timeout: 120_000, env,
  });
  if (!r.ok || !r.out.trim()) return fail(r.ok ? "pi -p produced no output" : `pi -p failed (exit ${r.code}): ${(r.err || r.out).slice(0, 300)}`, version);
  const out: Pi = { at: Date.now(), ok: true, error: null, version, fails: 0 };
  if (mine === piGen) pi = out;
  return out;
}

interface Codex { at: number; ok: boolean; error: string | null; version: string | null; bin: string; fails: number }
let codex: Codex | null = null, codexGen = 0;
export const resetCodexCache = () => { codex = null; codexGen++; };

// codex's readiness: the binary answers and `login status` says it is logged in (local, no model call). Nothing that
// command prints is kept.
export async function codexCheck(cfg: AgentConfig, bin: string): Promise<Codex> {
  if (codex && codex.bin === bin && fresh(codex)) return codex;
  const user = process.env.USER ?? userInfo().username, mine = codexGen;
  const env = { ...noKeys(envFromFile(cfg.envFile)), HOME: process.env.HOME ?? userInfo().homedir, USER: user, LOGNAME: user, PATH: cfg.path ?? process.env.PATH };
  const v = await run([bin, "--version"], { timeout: 20_000, env });
  const l = v.ok ? await run([bin, "login", "status"], { timeout: 20_000, env }) : null;
  const error = !l ? `codex not runnable (${bin}): ${v.err.slice(0, 200)}` : l.ok ? null : `codex not logged in (codex login status: exit ${l.code})`;
  const out: Codex = { at: Date.now(), ok: !error, error, version: v.ok ? v.out.split(/\s+/).at(-1) || null : null, bin, fails: error ? (codex?.fails ?? 0) + 1 : 0 };
  if (mine === codexGen) codex = out;
  return out;
}

// The login check costs a real (tiny) model call; see `fresh` for how long a result is kept. On a host with account
// tokens every session-billed claude turn bills an account, so the check uses the first account's token, not the
// host's own login, which such a host does not need.
const same = (l: Login | null, cfg: AgentConfig, account: string): l is Login => !!l && l.claude === cfg.claude && l.account === account;
export async function loginCheck(cfg: AgentConfig): Promise<Login> {
  const account = accountNames(cfg)[0] ?? "";
  if (same(login, cfg, account) && fresh(login)) return login;
  const user = process.env.USER ?? userInfo().username, mine = gen;
  const token = account ? readFileSync(join(cfg.accountsDir!, `${account}.token`), "utf8").trim() : "";
  // The same fixed environment a turn gets (env -i): a login that only works from the agent's own env is no login.
  // Without the envFile's API keys, as a session-billed (default) turn runs: this checks the subscription login itself.
  const r = await run([cfg.claude, "-p", "ok", "--model", "haiku", "--output-format", "json", "--max-turns", "1"], {
    cwd: cfg.dataDir, timeout: 120_000,
    env: { ...noKeys(envFromFile(cfg.envFile)), HOME: process.env.HOME ?? userInfo().homedir, USER: user, LOGNAME: user, PATH: process.env.PATH,
      ...(token ? { CLAUDE_CODE_OAUTH_TOKEN: token } : {}) },
  });
  let res: any = null;
  try { const j = JSON.parse(r.out); res = Array.isArray(j) ? j.findLast((e) => e?.type === "result") : j; } catch {}
  let error: string | null = null;
  // A usage limit is no broken login: the login works, and holding starts is the coordinator's usage-limit hold.
  // Counted good, it is rechecked hourly, and the host is not refused for api-billed turns.
  const limited = !!res?.is_error && USAGE_LIMIT.test(String(res.result));
  if (!res) error = `claude -p gave no result (exit ${r.code}): ${(r.err || r.out).slice(0, 300)}`;
  else if ((res.is_error && !limited) || /not logged in/i.test(String(res.result))) error = String(res.result ?? "is_error").slice(0, 300);
  if (error && account) error = `account ${account}: ${error}`;
  const exp = Number(res?.credential_expires_at) || null;
  const fails = error ? (same(login, cfg, account) ? login.fails : 0) + 1 : 0;
  const l = { at: Date.now(), ok: !error, error, expires: exp && exp < 1e12 ? exp * 1000 : exp, claude: cfg.claude, account, fails };
  if (mine === gen) login = l;
  return l;
}

// A heartbeat waits only this long for the login and pi checks (each a real model call, up to 120 s). A slower one
// finishes in the background and the heartbeat carries the last result: a slow check must never silence the host,
// or the coordinator declares it lost and its running threads with it.
export const CHECK_WAIT_MS = 5_000;
const inflight = new Map<string, Promise<unknown>>();
async function bounded<T>(key: string, check: () => Promise<T>, last: T, waitMs: number): Promise<T> {
  let p = inflight.get(key) as Promise<T> | undefined;
  if (!p) { p = check().finally(() => inflight.delete(key)); inflight.set(key, p); }
  if (waitMs === Infinity) return p;
  let timer: any;
  const r = await Promise.race([p, new Promise<undefined>((ok) => { timer = setTimeout(ok, waitMs); })]);
  clearTimeout(timer);
  return r ?? last;
}

async function memAvailMb(): Promise<number> {
  if (process.platform === "linux") {
    const m = /MemAvailable:\s+(\d+) kB/.exec(readFileSync("/proc/meminfo", "utf8"));
    if (m) return Math.round(Number(m[1]) / 1024);
  } else {
    // free + inactive + speculative pages are what the OS hands out without swapping
    const v = (await run(["/usr/bin/vm_stat"], { timeout: 10_000 })).out;
    const page = Number(/page size of (\d+) bytes/.exec(v)?.[1] ?? 16384);
    const pages = ["Pages free", "Pages inactive", "Pages speculative"].reduce((s, k) => s + Number(new RegExp(`${k}:\\s+(\\d+)`).exec(v)?.[1] ?? 0), 0);
    if (pages) return Math.round((pages * page) / 1048576);
  }
  return Math.round(freemem() / 1048576);
}

export async function probe(cfg: AgentConfig, waitMs = CHECK_WAIT_MS): Promise<Probe> {
  mkdirSync(cfg.dataDir, { recursive: true });
  const fs = statfsSync(cfg.dataDir);
  const os = process.platform === "linux" ? "linux" : "darwin";
  const problems: string[] = [];
  const v = await run([cfg.claude, "--version"], { timeout: 20_000 });
  const claudeVersion = v.ok ? v.out.split(/\s+/)[0] || null : null;
  const account = accountNames(cfg)[0] ?? "";
  const lastLogin: Login = same(login, cfg, account) ? login : { at: 0, ok: false, error: "claude login check still running", expires: null, claude: cfg.claude, account, fails: 0 };
  const lg = claudeVersion ? await bounded(`login ${gen} ${cfg.claude} ${account}`, () => loginCheck(cfg), lastLogin, waitMs) : null;
  // Runner readiness is not a host problem: a host that lost its claude login still serves pi threads, and vice versa.
  // The scheduler refuses the host only when no runner works, and fit() checks the thread's own runner.
  let loginError: string | null = null;
  if (!claudeVersion) loginError = `claude not runnable (${cfg.claude}): ${v.err.slice(0, 200)}`;
  else if (lg && !lg.ok) loginError = lg.error;
  const pg = cfg.pi ? await bounded(`pi ${piGen}`, () => piCheck(cfg), pi ?? { at: 0, ok: false, error: "pi check still running", version: null }, waitMs) : null;   // no pi in agent.json: the host simply has no pi runner
  const bin = codexBin(cfg);
  const cg = bin ? await bounded(`codex ${codexGen} ${bin}`, () => codexCheck(cfg, bin), codex?.bin === bin ? codex : { at: 0, ok: false, error: "codex check still running", version: null, bin, fails: 0 }, waitMs) : null;
  const runners = [claudeVersion && (lg?.ok || accountNames(cfg).length) ? "claude" : "", pg?.ok ? "pi" : "", cg?.ok ? "codex" : "", "command"].filter(Boolean);
  const diskFreePct = Math.round((fs.bavail / fs.blocks) * 1000) / 10;
  if (diskFreePct < (cfg.diskMinPct ?? 5)) problems.push(`disk almost full (${diskFreePct}% free)`);
  if (fs.files > 0 && fs.ffree / fs.files < 0.05) problems.push("inodes almost exhausted");
  if (os === "linux") {
    const user = process.env.USER ?? userInfo().username;
    const l = await run(["loginctl", "show-user", user, "-p", "Linger"], { timeout: 10_000 });
    if (!/Linger=yes/.test(l.out)) problems.push("systemd linger is off (loginctl enable-linger), the agent would stop at logout");
    if (!existsSync("/sys/fs/cgroup/cgroup.controllers")) problems.push("cgroup v2 not available");
  }
  return {
    os, cores: cpus().length, cpuBusyPct: cpuBusyPct(), cpuPressure: os === "linux" ? cpuPressure() : undefined, memTotalMb: Math.round(totalmem() / 1048576), memAvailMb: await memAvailMb(),
    load1: Math.round(loadavg()[0] * 100) / 100, cpuScore: speed(join(cfg.dataDir, "speed")),
    diskFreePct, diskFreeBytes: fs.bavail * fs.bsize, diskTotalBytes: fs.blocks * fs.bsize, claudeVersion,
    loginOk: !!lg?.ok && !!claudeVersion, loginError, loginExpiresAt: lg?.expires ?? null,
    piVersion: pg?.version ?? null, piOk: !!pg?.ok, piError: pg && !pg.ok ? pg.error : null,
    runners, codexVersion: cg?.version ?? null, codexError: cg && !cg.ok ? cg.error : null, problems,
  };
}

// % of all cores' time spent busy since the previous probe (one heartbeat); undefined on the first probe.
let lastTicks: { busy: number; total: number } | undefined;
export function cpuBusyPct(list = cpus()): number | undefined {
  const t = list.reduce((s, c) => { const total = Object.values(c.times).reduce((a, b) => a + b, 0); return { busy: s.busy + total - c.times.idle, total: s.total + total }; }, { busy: 0, total: 0 });
  const prev = lastTicks;
  lastTicks = t;
  return prev && t.total > prev.total ? Math.round(((t.busy - prev.busy) / (t.total - prev.total)) * 100) : undefined;
}

// "some avg10=12.34 avg60=5.67 ...": the share of time at least one task waited for a CPU. Unlike the load average it
// reacts within seconds and does not count tasks blocked on disk.
export function cpuPressure(file = "/proc/pressure/cpu"): { avg10: number; avg60: number } | undefined {
  try {
    const m = /^some avg10=([\d.]+) avg60=([\d.]+)/m.exec(readFileSync(file, "utf8"));
    return m ? { avg10: Number(m[1]), avg60: Number(m[2]) } : undefined;
  } catch { return undefined; }   // a kernel without PSI: the coordinator falls back to the load average
}

// A busy host benchmarks slow, and a host never gets faster, so the score is the best seen, re-measured every 10 minutes
// and kept in the data dir: an agent that restarts on a busy host keeps what it measured while the host was quiet.
const scores = new Map<string, { score: number; at: number }>();
export function speed(file: string, now = Date.now()): number {
  let c = scores.get(file);
  if (!c) scores.set(file, (c = { score: Number(existsSync(file) ? readFileSync(file, "utf8") : 0) || 0, at: 0 }));
  if (!c.at || now - c.at >= 600_000) {
    const best = Math.max(c.score, bench());
    if (best > c.score) { c.score = best; try { writeFileSync(file, String(best)); } catch {} }
    c.at = now;
  }
  return c.score;
}

// Single-core speed: units per second of sorting 20k numbers and a JSON round trip,
// best of three 200 ms runs so a busy moment at start costs little. Plain JS on purpose: a hash benchmark rewards
// SHA instructions that compilers and test runners never use. The coordinator compares it across hosts.
export function bench(ms = 200): number {
  const unit = () => {
    const a = new Array<number>(20000);
    for (let i = 0, x = 1; i < a.length; i++) a[i] = x = (x * 1103515245 + 12345) & 0x7fffffff;
    a.sort((p, q) => p - q);
    return JSON.parse(JSON.stringify(a.slice(0, 2000))).length;
  };
  let best = 0;
  for (let r = 0; r < 3; r++) {
    let n = 0;
    const t0 = performance.now();
    while (performance.now() - t0 < ms) { unit(); n++; }
    best = Math.max(best, n / ((performance.now() - t0) / 1000));
  }
  return Math.round(best);
}
