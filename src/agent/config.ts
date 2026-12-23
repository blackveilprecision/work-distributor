import { existsSync, readFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, dirname, join } from "node:path";

export interface AgentConfig {
  name: string; listen: string; coordUrl: string; token: string; dataDir: string; claude: string;
  labels: string[]; gitTokenFile?: string; maxThreads?: number;   // maxThreads: an optional cap; memory and CPU decide without it
  diskMinPct?: number;    // below this % free disk the host is refused; default 5
  path?: string;   // PATH for doctors and turns; without it, the host's interactive login shell's PATH (see loginPath)
  envFile?: string;   // KEY=value lines added to the login check and every turn's environment (e.g. ANTHROPIC_API_KEY); keep it mode 600
  pi?: string;        // the pi coding agent for threads submitted with --runner pi
  codex?: string;     // codex for --runner codex; default: the one on the turns' PATH, else ~/.local/bin/codex
  piProbe?: { model?: string };
  accountsDir?: string;   // <name>.token files, one per Claude account (`claude setup-token`); default "accounts" beside agent.json   // model for the pi readiness check, e.g. "deepseek/deepseek-flash"; without it pi's default model is used
  heartbeatSec: number; tailMs: number; pushEverySec: number; doneQuietSec: number;   // tuning knobs, tests shorten them
  blindMs?: number;   // for tests: BLIND_MS in tail.ts
}

export const expand = (p: string) => (p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(1)) : p);

export function loadConfig(path?: string): AgentConfig {
  const file = path ?? process.env.WD_AGENT_CONFIG ?? join(homedir(), ".config/wd/agent.json");
  if (!existsSync(file)) throw new Error(`agent config not found: ${file}`);
  const c = { ...JSON.parse(readFileSync(file, "utf8")) };
  const cfg: AgentConfig = {
    listen: "0.0.0.0:7781", dataDir: "~/.wd", claude: "claude", labels: [],
    heartbeatSec: 15, tailMs: 1000, pushEverySec: 600, doneQuietSec: 300, accountsDir: join(dirname(file), "accounts"), ...c,
  };
  for (const k of ["name", "coordUrl", "token"] as const) if (!cfg[k]) throw new Error(`agent config: "${k}" is required`);
  cfg.dataDir = expand(cfg.dataDir);
  if (cfg.claude.includes("/")) cfg.claude = expand(cfg.claude);
  if (cfg.gitTokenFile) cfg.gitTokenFile = expand(cfg.gitTokenFile);
  if (cfg.envFile) cfg.envFile = expand(cfg.envFile);
  if (cfg.accountsDir) cfg.accountsDir = expand(cfg.accountsDir);
  if (cfg.pi && cfg.pi.includes("/")) cfg.pi = expand(cfg.pi);
  if (cfg.codex && cfg.codex.includes("/")) cfg.codex = expand(cfg.codex);
  return cfg;
}

// null: this host has no codex, which is no problem with the host.
export function codexBin(cfg: AgentConfig): string | null {
  const local = join(homedir(), ".local/bin/codex");
  return cfg.codex ?? Bun.which("codex", { PATH: cfg.path ?? process.env.PATH ?? "" }) ?? (existsSync(local) ? local : null);
}

// KEY=value (or `export KEY=value`) per line, for the login check and every turn's environment. Blank lines and
// # comments are skipped; values are literal (no quotes or $ expansion). Keep the file mode 600.
export function envFromFile(path?: string): Record<string, string> {
  if (!path || !existsSync(path)) return {};
  const out: Record<string, string> = {};
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const t = line.trim().replace(/^export\s+/, "");
    if (!t || t.startsWith("#")) continue;
    const i = t.indexOf("=");
    if (i <= 0) continue;
    const k = t.slice(0, i).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) continue;   // a line that cannot name a shell variable is a mistake, not a key
    out[k] = t.slice(i + 1).trim();
  }
  return out;
}

export interface Ran { ok: boolean; out: string; err: string; code: number | null }
// Never throws: a missing binary or a timeout is an ordinary failed result.
// No INVOCATION_ID for what we start: with it set, a rootless podman (systemd cgroup manager) starting a stopped container
// puts its conmon in the caller's cgroup, so the container dies with the agent's service or the turn's unit.
export async function run(cmd: string[], o: { cwd?: string; env?: Record<string, string | undefined>; timeout?: number; killSignal?: "SIGKILL" } = {}): Promise<Ran> {
  try {
    const { INVOCATION_ID: _, ...env } = o.env ?? process.env;
    const p = Bun.spawn(cmd, { cwd: o.cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: o.timeout ?? 60_000, killSignal: o.killSignal });
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { ok: p.exitCode === 0, out: out.trim(), err: err.trim() || (p.signalCode ? `killed by ${p.signalCode}` : ""), code: p.exitCode };
  } catch (e) {
    return { ok: false, out: "", err: (e as Error).message, code: null };
  }
}

// status 0 means the coordinator could not be reached at all. Without a body it is a GET.
export async function post(cfg: AgentConfig, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  try {
    const r = await fetch(cfg.coordUrl.replace(/\/$/, "") + path, {
      method: body === undefined ? "GET" : "POST", headers: { authorization: `Bearer ${cfg.token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20_000),
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  } catch {
    return { status: 0, body: null };
  }
}

export const get = (cfg: AgentConfig, path: string) => post(cfg, path);

// The PATH a person gets in a terminal on this host. Tools such as bun and nvm add themselves only in ~/.bashrc or ~/.zshrc,
// which a service's PATH and even a non-interactive login shell never read, so the doctor and every turn would miss them.
// The shell's own PATH comes first, then the service's (where claude is). A marker line, because rc files may print.
export async function loginPath(shell = userInfo().shell || process.env.SHELL || "/bin/bash"): Promise<string> {
  const sh = ["bash", "zsh"].includes(basename(shell)) ? shell : "/bin/bash", own = process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin";
  const r = await run([sh, "-lic", 'printf "\n__WD_PATH__=%s\n" "$PATH"'], { timeout: 20_000 });
  const found = r.out.split("\n").find((l) => l.startsWith("__WD_PATH__="))?.slice(12);
  return [...new Set([...(found ? found.split(":") : []), ...own.split(":")])].filter(Boolean).join(":");
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
export const lastChars = (s: string, n = 4000) => (s.length > n ? s.slice(-n) : s);
