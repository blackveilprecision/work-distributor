// One turn: the run file, the start, how it is doing, how it ended, how it is stopped.
// Linux: a transient systemd user unit (ported from an earlier launcher). darwin: a detached
// process group, because macOS has no cgroups and a process started over ssh cannot reach the keychain anyway.
import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { userInfo } from "node:os";
import { COMMAND_LIMIT_SEC, RUNNERS, type CommandRuntime, type StartStamp, type StartTurn, type TurnEnd, turnKey } from "../shared/types";
import { VERDICT_NOTE, VERDICT_SCHEMA } from "../shared/verdict";
import { type AgentConfig, codexBin, envFromFile, run, type Ran, sleep } from "./config";
import { recipeOf } from "./workspace";

export interface TurnMeta {
  s: StartTurn; key: string; dir: string; wt: string; mode: "systemd" | "pgroup";
  watchdog?: boolean; watchdogStartCs?: number;   // centiseconds from /proc/uptime, shared with run.sh
  pid: number | null; unit: string | null; startedAt: number;
}
// unknown: systemctl or ps gave no answer, so running: false proves nothing and the other numbers are not measured.
export interface Status { running: boolean; unknown?: boolean; cpuMs: number; memMb: number; paused: boolean; cpuQuota?: number }

export const turnDir = (cfg: AgentConfig, key: string) => join(cfg.dataDir, "turns", key);
export const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").trim() : null);

// The ways to write a repo's address: over https and ssh, with and without .git. Git compares only the beginning, so a
// repo whose name only goes on from this one's (app, app-docs) is caught too.
export function addresses(url: string): string[] {
  const u = url.replace(/\/$/, "").replace(/\.git$/, ""), m = u.match(/^(?:https?:\/\/(?:[^@/]*@)?|ssh:\/\/(?:[^@/]*@)?|[\w.-]+@)([^:/]+)(?::\d+)?[:/](.+)$/);
  return [...new Set([u, ...(m ? [`https://${m[1]}/${m[2]}`, `git@${m[1]}:${m[2]}`, `ssh://git@${m[1]}/${m[2]}`] : [])])];
}

// What the session may see. No GH_TOKEN, GITHUB_TOKEN or SSH_AUTH_SOCK in its environment, and the agent pushes the
// thread's branch. git and gh still use the host user's own login (~/.gitconfig, gh's config). That is hygiene, not isolation: the worker runs as the same user, so it can still read whatever that user can
// (gitTokenFile, the host token in ~/.config/wd/agent.json, ~/.ssh). Real isolation needs a separate user for the worker.
export function turnEnv(s: StartTurn, wt: string, o: { path?: string; extra?: Record<string, string>; now?: number; deadPush?: boolean } = {}): Record<string, string> {
  const home = process.env.HOME ?? userInfo().homedir, user = process.env.USER ?? userInfo().username;
  return {
    // Compact at 200k tokens, not near the 1M window: every call re-reads the whole context, so a long turn at 400k
    // costs about twice one compacted at 200k. The agent's envFile may override it.
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: "200000",
    // A thread may run on Opus to orchestrate; its subagents and workflow agent() calls without a model of their own
    // would inherit that. This puts them on Sonnet; an explicit model still wins, and the envFile may override it.
    CLAUDE_CODE_SUBAGENT_MODEL: "sonnet",
    ...(o.extra ?? {}),   // the agent's envFile (e.g. ANTHROPIC_API_KEY); the fixed entries below still win
    HOME: home, USER: user, LOGNAME: process.env.LOGNAME ?? user,
    PATH: o.path ?? process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    SHELL: "/bin/bash", TMPDIR: join(wt, ".wd-tmp"), WD_THREAD: s.thread, WD_KEY: `${s.thread}-${s.epoch}`,
    WD_DEADLINE: String(Math.floor((o.now ?? Date.now()) / 1000) + s.runtimeMaxSec),   // epoch seconds; the note says what it is
    DISABLE_AUTOUPDATER: "1",
    // A push to the thread's repo goes nowhere, by whatever remote or usual URL; one to another repo, as a test makes in a
    // temporary folder, still works. This stops accidents, not a worker set on getting round it (a remote's own pushurl does).
    ...(o.deadPush ? Object.fromEntries([["GIT_CONFIG_COUNT", String(addresses(s.repoUrl).length)], ...addresses(s.repoUrl).flatMap((a, i) =>
      [[`GIT_CONFIG_KEY_${i}`, "url.wd-jobs-do-not-push://.pushInsteadOf"], [`GIT_CONFIG_VALUE_${i}`, a]])]) : {}),
    // claude -p waits for background work (Bash, subagents, Workflow runs) after its reply and gives the session a turn
    // for each result, but only 10 idle minutes for subagents and workflows: a workflow longer than that was killed
    // with the turn. No ceiling here; the turn's own runtime cap still bounds it. Bash may run as long as the turn,
    // and so does a command started without a timeout: the default also kills background commands, so a 30-min
    // default cut a long gate run in the background short.
    CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: "0",
    BASH_MAX_TIMEOUT_MS: String(s.runtimeMaxSec * 1000), BASH_DEFAULT_TIMEOUT_MS: String(s.runtimeMaxSec * 1000),
  };
}

// A turn is headless: the session may not know that background work outlives its reply (see turnEnv) and polls instead.
export const HEADLESS_NOTE = "This session is headless. Background work (Workflow runs, background Bash, background agents) keeps running after you reply, and each result comes back to you as a new turn: no polling loops are needed. The session ends when nothing runs in the background any more, and your last reply is the report, so make it the summary of the whole task, not of the last result. The turn is stopped at $WD_DEADLINE (epoch seconds, `date +%s` is now): work you start must end before it, and if the task will not fit, commit what is done and write your summary, saying what is left, while there is time. Messages from the orchestrator can arrive while you work, after a tool call: they belong to the same task, so take them into account and carry on. A foreground command that waits without using CPU (on a container, a remote host or a lock) must set the Bash timeout to how long it may take: without one, the turn is stopped as stalled after about 20 minutes with no output and no CPU. Keep scratch files, extra checkouts and build output in the worktree or $TMPDIR: wd removes those when the thread ends, and nothing you write elsewhere. "
  + "wd pushes the thread's branch from the worktree for you, so commit your work (what you leave uncommitted is not pushed) and do not push that branch yourself. You have no GitHub token in your environment, but git and gh use this host's own GitHub login where it has one. Work that needs GitHub (tags, releases, gh calls) should run only where the task says the host has it; run `gh auth status` first and, if it fails, stop and report that as the blocker instead of working around it. "
  + "Use a Workflow for work with independent parts or that needs review, sized to land the whole task: enough agents to finish it, every agent with its model named rather than left to the default (Sonnet or Haiku for mechanical stages, the strong model to judge and review), and all of it done before $WD_DEADLINE. Do small single-step work directly. "
  + "Keep big output out of the conversation, where every later call carries it again: send long command output (builds, test runs, logs, JSON dumps) to a file and look at it with grep, head or tail; read big files in ranges (Read offset/limit, sed -n); never print a whole big file or gate log. Search a saved log for every error and failure, not only its last lines, because the first error is often far from the end. "
  + "The report is read by the orchestrator that sent the task, a program reading many reports, so keep it short and exact: the first line is the outcome (done, partly done, blocked or failed) and where it is (branch, commit, PR); then what changed and how it was verified (commands and their results); then, only if there are any, what is left, what blocked you and what you assumed. Use paths, ids and exact error lines, not prose. Leave out preamble, the task restated, the steps narrated, offers, questions and suggested next actions: what happens next is the orchestrator's call. These rules for the report outrank any other output-style instructions in this session.";


export const NO_PUSH_NOTE = " Unlike what is said above, wd does not push this job's branch: what you commit stays on this host, and a git push to the repo fails (also one to a repo whose name begins with this one's). Put what others must read in the report.";
// codex takes no appended system prompt: its notes go ahead of the first prompt.
export const CODEX_NOTE = "This session is headless and ends with your final answer, which is the report to the orchestrator that sent the task: keep it short and exact, the outcome first. The turn is stopped at $WD_DEADLINE (epoch seconds, `date +%s` is now). Commit your work: wd pushes the thread's branch from the worktree for you, so do not push it yourself. Keep scratch files in the worktree or $TMPDIR.";
export function codexArgs(s: StartTurn, schema?: string): string[] {
  const rest = ["--json", "--dangerously-bypass-approvals-and-sandbox", "--skip-git-repo-check", ...(s.model ? ["-m", s.model] : []), ...(s.effort ? ["-c", `model_reasoning_effort="${s.effort}"`] : []), ...(schema ? ["--output-schema", schema] : []), "-"];
  return s.resume ? ["exec", "resume", s.sessionId, ...rest] : ["exec", ...rest];
}
const codexPrompt = (s: StartTurn) => (s.resume ? s.prompt : `${CODEX_NOTE}${s.noPush ? NO_PUSH_NOTE : ""}${s.verdict ? ` ${VERDICT_NOTE}` : ""}\n\n${s.prompt}`);

export function claudeArgs(s: StartTurn): string[] {
  return [
    "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
    ...(s.resume ? ["--resume", s.sessionId] : ["--session-id", s.sessionId]),
    "--setting-sources", "user", "--strict-mcp-config",
    // ultracode: the owner opts every thread into workflows, so the session may run one without the task saying so (the
    // Workflow tool is otherwise gated on the user's own words). A model without ultracode (haiku) ignores it.
    "--settings", JSON.stringify({ crossSessionInbound: "refuse", syncClaudeAiPlugins: false, syncClaudeAiSkills: false, ultracode: true }),
    "--dangerously-skip-permissions", "--append-system-prompt", HEADLESS_NOTE + (s.noPush ? NO_PUSH_NOTE : "") + (s.verdict ? ` ${VERDICT_NOTE}` : ""), ...(s.verdict ? ["--json-schema", JSON.stringify(VERDICT_SCHEMA)] : []), ...(s.model ? ["--model", s.model] : []), ...(s.effort ? ["--effort", s.effort] : []),
  ];
}

// pi reads the same stdin prompt and writes its own JSONL event stream to stdout. One --session-id flag covers both
// the first turn (creates it) and follow-ups (reopens it), and --approve trusts the worktree's project files.
// Billing: an anthropic model on api billing gets --api-key (it beats pi's stored session); everything else
// (session billing, the default, or any other provider) uses pi's own auth store.
// shortcut: the key is on pi's command line, so ps shows it while the turn runs; pi 1.6 has no other way to beat its
// stored login. Move it to the environment when pi reads a key from a file or env var ahead of its auth store.
export function piArgs(s: StartTurn, apiKey?: string): string[] {
  const anthropicModel = typeof s.model === "string" && s.model.startsWith("anthropic/");
  const byKey = s.billing === "api" && anthropicModel;
  if (byKey && !apiKey) throw new Error("api billing needs ANTHROPIC_API_KEY in the agent's envFile");
  return ["-p", "--mode", "json", "--approve", "--no-mcp", ...(byKey ? ["--api-key", apiKey!] : []), "--session-id", s.sessionId, ...(s.model ? ["--model", s.model] : []), ...(s.effort ? ["--thinking", s.effort] : [])];
}

// Session billing (the default) means the runner's stored subscription login pays: no API keys from the envFile reach
// the turn. Only a thread submitted with billing "api" gets them.
export const sessionEnv = (env: Record<string, string>) => Object.fromEntries(Object.entries(env).filter(([k]) => !k.endsWith("_API_KEY")));

// The accounts this host can bill: a non-empty <name>.token in accountsDir. With ".token.disabled", the ones the owner set
// aside (only the names are read; wd never renames these files).
export const ACCOUNT = /^\w[\w.-]*$/;
export function accountNames(cfg: AgentConfig, ext = ".token"): string[] {
  const d = cfg.accountsDir;
  if (!d || !existsSync(d)) return [];
  return readdirSync(d).filter((f) => f.endsWith(ext) && (ext !== ".token" || statSync(join(d, f)).size > 0)).map((f) => f.slice(0, -ext.length)).filter((n) => ACCOUNT.test(n)).sort();
}

// Every word is quoted here and the file is started by path, because systemd rewrites ${NAME} and $$ in a unit's own
// arguments. The lock dir makes a second start of the same turn leave at once. The exit file is the only record of
// claude's own exit code, written last and atomically.
// No value of the environment is on any command line, where ps and /proc/<pid>/cmdline show it to every user: env -i
// starts sh with only the path of env.sh (envScript, mode 600), and sh sets the turn's environment from it and execs.
// stream: claude reads stream-json from `tail -f in.jsonl`, so messages can be added while it runs. After a result it
// waits for more input; the agent ends the run by killing that tail (closeInput). A named pipe would not do: claude did
// not exit when its writer closed. pi and codex read the prompt file.
// merged: a command job, with nothing on stdin and one file for stdout and stderr.
export function runScript(dir: string, claude: string, args: string[], stream = false, merged = false, watch?: TurnMeta): string {
  const cmd = `env -i /bin/sh -c '. "$0"; exec "$@"' "$JOB/env.sh" ${[claude, ...args].map(quote).join(" ")}`;

  const header = [
    `JOB=${quote(dir)}`,
    `mkdir "$JOB/lock" 2>/dev/null || exit 0`,
    `echo $$ > "$JOB/pid"`,
  ];
  if (watch) return [...header, watchedCommand(watch, cmd)].join("\n");
  return [...header,
    // The tail never notices that claude has gone, and bash waits for the whole pipeline, so the claude side kills it.
    stream ? `/bin/sh -c 'echo $$ > "$1/tail.pid"; exec tail -n +1 -f "$1/in.jsonl"' sh "$JOB" | { ${cmd} > "$JOB/out.jsonl" 2> "$JOB/err.log"; echo $? > "$JOB/exit.tmp"; until [ -s "$JOB/tail.pid" ]; do sleep 1; done; kill "$(cat "$JOB/tail.pid")" 2>/dev/null; }`
      : `${cmd} ${merged ? `< /dev/null > "$JOB/out.jsonl" 2>&1` : `< "$JOB/prompt.txt" > "$JOB/out.jsonl" 2> "$JOB/err.log"`}; echo $? > "$JOB/exit.tmp"`,
    // With OOMPolicy=continue the unit's Result does not say that the session itself was the process killed, so this does,
    // while its cgroup still exists. Builtins only: there may be no memory left to start anything.
    ...(merged ? [] : [`if [[ $(<"$JOB/exit.tmp") == 137 ]] && read -r cg < /proc/self/cgroup && [[ $(<"/sys/fs/cgroup\${cg#0::}/memory.events") =~ oom_kill\\ [1-9] ]]; then : > "$JOB/oom"; fi 2>/dev/null`]),
    `mv "$JOB/exit.tmp" "$JOB/exit"`,
  ].join("\n") + "\n";
}

// RuntimeMaxSec cannot be changed on a live service. The unit's main shell waits for its
// child over a pipe. Exiting on timeout makes systemd stop the whole cgroup, even with the
// agent down. /proc/uptime counts centiseconds here, independent of wall clock adjustments.
function uptimeCs() {
  const up = readFileSync("/proc/uptime", "utf8").match(/^(\d+)\.(\d{2}) /);
  if (!up) throw new Error("cannot read uptime");
  return Number(up[1] + up[2]);
}

function watchedCommand(meta: TurnMeta, cmd: string) {
  return `start=${meta.watchdogStartCs}
limit=${meta.s.runtimeMaxSec}
publish() {
  [[ ! -d "$JOB/runtime" ]] && echo "$1" > "$JOB/runtime.tmp" && mv "$JOB/runtime.tmp" "$JOB/runtime"
}
published=0
while true; do
  read -r up rest < /proc/uptime || exit 1
  left=$((start + limit * 100 - 10#\${up/./}))
  if (( left <= 0 )); then
    echo timeout > "$JOB/reason"
    exit 0
  fi
  if (( !published )); then
    if publish "$limit"; then published=1; fi
  elif [[ -s "$JOB/extend" ]] && read -r next < "$JOB/extend" &&
     [[ $next =~ ^[1-9][0-9]{0,5}$ ]] && (( next > limit && next <= ${COMMAND_LIMIT_SEC} )); then
    old=$limit
    limit=$next
    publish "$limit" || limit=$old
  fi
  printf -v delay '0.%02d' "$((left < 25 ? left : 25))"
  if read -r -t "$delay" code; then
    echo "$code" > "$JOB/exit.tmp" && mv "$JOB/exit.tmp" "$JOB/exit"
    exit
  elif (( $? <= 128 )); then
    exit 1
  fi
done < <(
  ${cmd} < /dev/null > "$JOB/out.jsonl" 2>&1
  echo $?
)
`;
}

export function commandRuntime(meta: TurnMeta): CommandRuntime | undefined {
  if (!meta.watchdog || meta.mode !== "systemd" || meta.s.runner !== "command") return;
  let maxSec: number;
  try { maxSec = Number(read(join(meta.dir, "runtime"))); } catch { return; }
  if (Number.isSafeInteger(maxSec) && maxSec >= meta.s.runtimeMaxSec && maxSec <= COMMAND_LIMIT_SEC)
    return { startedAt: meta.startedAt as unknown as StartStamp, maxSec };
}

export function watchdogSample(meta: TurnMeta) {
  const runtime = commandRuntime(meta), start = meta.watchdogStartCs;
  if (!runtime || start === undefined || !Number.isSafeInteger(start) || start < 0) return;
  let elapsedMs: number;
  try { elapsedMs = (uptimeCs() - start) * 10; } catch { return; }
  if (elapsedMs >= 0) return { ...runtime, elapsedMs };
}

// tokenFile: the account token is read when the turn starts, so it is never written into a file of the turn.
export const envScript = (env: Record<string, string>, tokenFile?: string) =>
  [...Object.entries(env).map(([k, v]) => `export ${quote(`${k}=${v}`)}`),
    ...(tokenFile ? [`CLAUDE_CODE_OAUTH_TOKEN="$(cat ${quote(tokenFile)})"; export CLAUDE_CODE_OAUTH_TOKEN`] : [])].join("\n") + "\n";

export const userLine = (uuid: string, text: string) =>
  JSON.stringify({ type: "user", message: { role: "user", content: text }, parent_tool_use_id: null, session_id: "", uuid }) + "\n";
// Called only while the turn runs, so the tail is alive: run.sh kills it only after claude has exited.
export function closeInput(dir: string) {
  writeFileSync(join(dir, "closed"), String(Date.now()));   // from here on a delivery is refused
  const pid = Number(read(join(dir, "tail.pid")));
  if (pid > 0) try { process.kill(pid, "SIGTERM"); } catch {}
}

// Fixed words and paths only. Never --collect: the plain unit plus the exit file keeps every ending readable.
export function systemdRunArgs(o: { unit: string; dir: string; cwd: string; memoryMb: number; seconds: number; watchdog?: boolean; agentTurn?: boolean; cpuQuota?: number; cpuWeight?: number }): string[] {
  return [
    "--user", "--quiet", `--unit=${o.unit}`, "-p", `MemoryMax=${o.memoryMb}M`, "-p", `RuntimeMaxSec=${o.watchdog ? COMMAND_LIMIT_SEC : o.seconds || "infinity"}`,
    ...(o.watchdog ? ["-p", "KillMode=control-group", "-p", "SendSIGKILL=yes"] : []),
    // Out of memory, the kernel kills the biggest process, usually a test: systemd must not then stop the session that
    // started it. A command has no such session, so its unit stops (systemd's default) and its turn ends as oom.
    ...(o.agentTurn ? ["-p", "OOMPolicy=continue"] : []),
    ...(o.cpuQuota ? ["-p", `CPUQuota=${Math.round(o.cpuQuota * 100)}%`] : []),
    ...(o.cpuWeight ? ["-p", `CPUWeight=${o.cpuWeight}`] : []),
    "-p", "TimeoutStopSec=10", `--working-directory=${o.cwd}`, "/bin/bash", join(o.dir, "run.sh"),
  ];
}

export async function launch(cfg: AgentConfig, s: StartTurn, wt: string): Promise<TurnMeta> {
  const key = turnKey(s), dir = turnDir(cfg, key);
  mkdirSync(dir, { recursive: true });
  const mode = process.platform === "linux" ? "systemd" : "pgroup";
  const meta: TurnMeta = { s, key, dir, wt, mode, pid: null, unit: mode === "systemd" ? `wd-${key}` : null, startedAt: Date.now() };
  const runner = s.runner ?? "claude";
  if (!RUNNERS.includes(runner)) throw new Error(`unknown runner ${runner}`);
  const bin = runner === "command" ? "/bin/bash" : runner === "codex" ? codexBin(cfg) : runner === "pi" ? cfg.pi : cfg.claude;
  if (!bin) throw new Error(`a ${runner} turn needs the agent's ${runner} binary in agent.json`);
  const envFile = envFromFile(cfg.envFile), extra = runner === "command" ? {} : s.billing === "api" ? envFile : sessionEnv(envFile);
  const schema = runner === "codex" && s.verdict ? join(dir, "schema.json") : undefined;
  if (schema) writeFileSync(schema, JSON.stringify(VERDICT_SCHEMA));
  const args = runner === "command" ? [join(dir, "prompt.txt")] : runner === "codex" ? codexArgs(s, schema) : runner === "pi" ? piArgs(s, envFile.ANTHROPIC_API_KEY) : claudeArgs(s);
  const token = s.account && runner === "claude" && s.billing !== "api" ? join(cfg.accountsDir ?? "", `${s.account}.token`) : undefined;
  if (token && !(ACCOUNT.test(s.account!) && accountNames(cfg).includes(s.account!))) throw new Error(`account ${s.account} has no token on this host`);
  const stream = runner === "claude";
  // In a repo with a recipe only the agent pushes, as only it checks the commits (pushWork).
  const deadPush = s.noPush || (await recipeOf(cfg, s, wt).then(Boolean, () => true));   // one that cannot be read may forbid
  writeFileSync(join(dir, "prompt.txt"), runner === "codex" ? codexPrompt(s) : s.prompt);
  if (stream) writeFileSync(join(dir, "in.jsonl"), userLine(crypto.randomUUID(), s.prompt));
  if (runner === "command") meta.startedAt = Date.now();
  let env = turnEnv(s, wt, { path: cfg.path, extra, deadPush, now: runner === "command" ? meta.startedAt : undefined });
  // A command is no agent: it gets none of its settings, and nothing from the envFile, which holds keys: what it prints is reported.
  if (runner === "command") env = Object.fromEntries(Object.entries(env).filter(([k]) => !/^ANTHROPIC_|^CLAUDE_|^BASH_(DEFAULT|MAX)_TIMEOUT/.test(k)));
  writeFileSync(join(dir, "env.sh"), envScript(env, token), { mode: 0o600 });
  if (mode === "systemd" && runner === "command" && Number.isSafeInteger(s.runtimeMaxSec) && s.runtimeMaxSec > 0 && s.runtimeMaxSec < COMMAND_LIMIT_SEC) {
    meta.watchdog = true;
    meta.watchdogStartCs = uptimeCs();
  }
  writeFileSync(join(dir, "run.sh"), runScript(dir, bin, args, stream, runner === "command", meta.watchdog ? meta : undefined));
  const save = () => { writeFileSync(join(dir, "meta.tmp"), JSON.stringify(meta)); renameSync(join(dir, "meta.tmp"), join(dir, "meta.json")); };   // never half written
  // Written before the turn's processes start: an agent that dies in between finds the turn again (launch-failed, if it never
  // came up) instead of leaving processes nobody watches. A failure removes the directory (start()).
  if (mode === "systemd") {
    if (/[$%]/.test(dir + wt)) throw new Error(`a path with "$" or "%" cannot go on a systemd-run line: ${dir} ${wt}`);
    save();
    const r = await run(["systemd-run", ...systemdRunArgs({ unit: meta.unit!, dir, cwd: wt, memoryMb: s.memoryMaxMb, seconds: s.runtimeMaxSec, watchdog: meta.watchdog, agentTurn: runner !== "command", cpuQuota: s.cpuQuota, cpuWeight: s.cpuWeight })]);
    if (!r.ok) {
      // It may have started the unit all the same (a timeout), so the turn counts as not started only when run.sh never
      // began (its first act is the lock) and cannot any more: the request never reached systemd, or the unit is stopped or
      // unknown to it. Otherwise it is watched like any other.
      const st = await run(["systemctl", "--user", "stop", meta.unit!], { timeout: 40_000 });
      if (!existsSync(join(dir, "lock")) && (/^(Failed to connect to .*bus|Executable not found)/m.test(r.err) || st.ok || /not loaded/.test(st.err))) throw new Error(`systemd-run failed: ${r.err}`);
      console.error(`wd agent: ${key} may run, systemd-run and the stop gave no answer: ${r.err}; ${st.err}`);
    }
  } else {
    save();
    const p = Bun.spawn(["/bin/bash", join(dir, "run.sh")], { cwd: wt, detached: true, stdio: ["ignore", "ignore", "ignore"] });
    p.unref();
    meta.pid = p.pid;   // detached gives the child its own session, so pid == pgid
    try { save(); } catch (e) { console.error(`wd agent: ${key} runs, its pid is only in its pid file:`, (e as Error).message); }   // thrown, it would remove a live turn's directory
  }
  return meta;
}

// ---- darwin: the process tree ----

export function cpuMsOf(t: string): number {
  const [d, rest] = t.includes("-") ? t.split("-") : ["0", t];
  return Math.round((Number(d) * 86400 + rest.split(":").reduce((s, p) => s * 60 + Number(p), 0)) * 1000);
}
export interface Proc { pid: number; ppid: number; pgid: number; rssKb: number; stat: string; cpuMs: number; cmd: string }
export function parsePs(text: string): Proc[] {
  const rows: Proc[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/.exec(line);
    if (m) rows.push({ pid: +m[1], ppid: +m[2], pgid: +m[3], rssKb: +m[4], stat: m[5], cpuMs: cpuMsOf(m[6]), cmd: m[7] });
  }
  return rows;
}
// ps cannot show another process's environment on macOS, so the marker is the turn dir in the command line (run.sh)
// plus the group. After run.sh (the only process with the dir in its command line, since env -i execs claude) is gone,
// its pgid still names the survivors, and a pgid cannot be reused while the group has members. So the group is ours
// unless a process with that very pid exists and is not our run.sh: only then was the pid handed to something else.
// The descendants of those count too: Claude Code runs each Bash command in a process group of its own, so the group
// alone held only claude, never the builds and tests a turn runs. A process that outlives its parent is reparented
// to launchd and drops out (a build cache's daemon, which serves every turn anyway).
async function groupProcs(meta: TurnMeta, tries = 1): Promise<{ rows: Proc[]; ours: boolean; unknown: boolean }> {
  const all = await again(ps, tries), rows = (all ?? []).filter((p) => !p.stat.startsWith("Z"));
  const lead = rows.find((p) => p.pid === meta.pid);
  const ours = meta.pid !== null && !(lead && !lead.cmd.includes(meta.dir));
  return { rows: treeOf(rows, (p) => p.cmd.includes(meta.dir) || (ours && p.pgid === meta.pid)), ours, unknown: !all };
}
// null: no answer. Every process is listed, ps itself too, so an empty list is none either.
async function ps(): Promise<Proc[] | null> {
  const r = await look(["ps", "-axo", "pid=,ppid=,pgid=,rss=,stat=,time=,command="], 15_000);
  const rows = parsePs(r.out);
  return r.ok && rows.length ? rows : null;
}
// Given up 2 s after its timeout even if it cannot be killed: a stuck call is no answer, and must not hold the tail up.
// shortcut: one stuck in the kernel stays behind as a process, one per look; look less often while blind if that is ever seen.
async function look(cmd: string[], timeout: number): Promise<Ran> {
  let t: Timer;
  const late = new Promise<Ran>((r) => { t = setTimeout(() => r({ ok: false, out: "", err: "no answer", code: null }), timeout + 2000); });
  return Promise.race([run(cmd, { timeout, killSignal: "SIGKILL" }), late]).finally(() => clearTimeout(t));
}
// A look that must not be wrong because one call failed: asked again until it gives an answer.
const TRIES = 5;
async function again<T>(look: () => Promise<T | null>, tries = TRIES): Promise<T | null> {
  for (let i = 1; ; i++) {
    const v = await look();
    if (v !== null || i >= tries) return v;
    await sleep(500);
  }
}

export function treeOf(rows: Proc[], root: (p: Proc) => boolean): Proc[] {
  const kids = new Map<number, Proc[]>();
  for (const p of rows) kids.set(p.ppid, [...(kids.get(p.ppid) ?? []), p]);
  const out = new Map<number, Proc>(), todo = rows.filter(root);
  for (let p; (p = todo.pop()); ) if (!out.has(p.pid)) { out.set(p.pid, p); todo.push(...(kids.get(p.pid) ?? [])); }
  return [...out.values()];
}

// CPU time of processes that exited is gone from ps, so the plain sum of what is alive goes down as well as up (a build
// of short compiler processes). The counter adds each pid's growth since it was last seen and never goes down.
const cpuSeen = new Map<string, { last: Map<number, number>; total: number }>();
// seed: the first call only records where each process is, so processes already running (an agent restart finds the
// hc terminals mid-build) do not count their whole past CPU as if it was spent in one heartbeat.
export function cpuCounter(key: string, rows: { pid: number; cpuMs: number }[], seed = false): number {
  if (seed && !cpuSeen.has(key)) { cpuSeen.set(key, { last: new Map(rows.map((p) => [p.pid, p.cpuMs])), total: 0 }); return 0; }
  const c = cpuSeen.get(key) ?? { last: new Map<number, number>(), total: 0 };
  cpuSeen.set(key, c);
  const now = new Map<number, number>();
  for (const p of rows) {
    const before = c.last.get(p.pid);
    c.total += before === undefined ? p.cpuMs : Math.max(0, p.cpuMs - before);
    now.set(p.pid, p.cpuMs);
  }
  c.last = now;
  return c.total;
}

// ---- linux: the unit, and what the turn started outside it ----

// A command a turn starts through `hc run` is started by the hc server, outside the turn's unit. It is found by its
// working directory, the turn's worktree, and counted with its descendants (a compiler runs in a crate's own folder).
// Only measured, never moved into the unit: the unit's end would kill work the thread left running on purpose.
export function outside(meta: Pick<TurnMeta, "key" | "wt" | "unit">, proc = "/proc"): { cpuMs: number; memMb: number } {
  const rows: Proc[] = [], roots = new Set<number>(), unit = `/${meta.unit}.service`;
  // A container's processes show the path they entered: on Fedora Atomic /home is a link to /var/home, so a distrobox
  // command run from /var/home/... is under the worktree only by its real path.
  const wts = [meta.wt];
  try { const real = realpathSync(meta.wt); if (real !== meta.wt) wts.push(real); } catch {}
  for (const d of readdirSync(proc)) {
    if (!/^\d+$/.test(d)) continue;
    try {
      if (readFileSync(`${proc}/${d}/cgroup`, "utf8").split("\n").some((l) => l.endsWith(unit) || l.includes(`${unit}/`))) continue;   // the unit counts these
      const t = readFileSync(`${proc}/${d}/stat`, "utf8"), f = t.slice(t.lastIndexOf(")") + 2).split(" ");
      if (f[0] === "Z") continue;
      // utime and stime are in clock ticks, 100 a second on Linux; rss is in 4 KiB pages.
      rows.push({ pid: +d, ppid: +f[1], pgid: +f[2], rssKb: +f[21] * 4, stat: f[0], cpuMs: (+f[11] + +f[12]) * 10, cmd: "" });
      const cwd = readlinkSync(`${proc}/${d}/cwd`);
      if (wts.some((w) => cwd === w || cwd.startsWith(w + "/"))) roots.add(+d);
    } catch {}   // gone meanwhile, or not ours to read
  }
  const tree = treeOf(rows, (p) => roots.has(p.pid));
  return { cpuMs: cpuCounter(`${meta.key}:outside`, tree, true), memMb: tree.reduce((n, p) => n + p.rssKb, 0) / 1024 };
}
// The tailer asks every second; reading all of /proc every 5 s is enough.
const outsideSeen = new Map<string, { at: number; v: { cpuMs: number; memMb: number } }>();
function outsideCached(meta: TurnMeta) {
  const c = outsideSeen.get(meta.key);
  if (c && Date.now() - c.at < 5000) return c.v;
  const v = process.platform === "linux" ? outside(meta) : { cpuMs: 0, memMb: 0 };
  outsideSeen.set(meta.key, { at: Date.now(), v });
  return v;
}

// A paused turn keeps running at the least CPU weight, so it only gets CPU the other turns leave. It is not frozen: a
// frozen turn holding something shared (kache's single build of a crate other turns wait for) would stall them too.
// Resuming restores the weight the turn started with (100, systemd's default, when the coordinator sent none).
export const weightArgs = (unit: string, paused: boolean, weight = 100) => ["systemctl", "--user", "set-property", "--runtime", unit, `CPUWeight=${paused ? 1 : weight}`];
// The coordinator lowers running turns' quota to their request while a turn on the host has been paused too long.
export const quotaArgs = (unit: string, cores: number) => ["systemctl", "--user", "set-property", "--runtime", unit, `CPUQuota=${Math.round(cores * 100)}%`];
// systemctl shows CPUQuotaPerSecUSec as "11.500000s", "500ms" or "infinity" (none).
export function quotaCores(v = ""): number | undefined {
  const m = /^([\d.]+)(s|ms|us)$/.exec(v);
  return m ? Number(m[1]) / { s: 1, ms: 1e3, us: 1e6 }[m[2] as "s"] : undefined;
}

interface Unit { load: string; active: string; result: string; cpuMs: number; memMb: number; paused: boolean; quota?: number }
async function showUnit(unit: string): Promise<Unit | null> {
  const r = await look(["systemctl", "--user", "show", unit, "-p", "LoadState,ActiveState,Result,CPUUsageNSec,ControlGroup,CPUWeight,CPUQuotaPerSecUSec"], 20_000);
  if (!r.ok || !/^ActiveState=./m.test(r.out)) return null;   // no answer; a unit that is gone is answered with not-found
  const f = Object.fromEntries(r.out.split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  const num = (v: string) => (/^\d+$/.test(v) ? Number(v) : 0);   // "[not set]" once the unit is gone
  return { load: f.LoadState, active: f.ActiveState, result: f.Result, cpuMs: num(f.CPUUsageNSec) / 1e6, memMb: f.ControlGroup ? cgroupMemMb(f.ControlGroup) : 0,
    paused: f.CPUWeight === "1", quota: quotaCores(f.CPUQuotaPerSecUSec) };
}

// The unit's memory less its file cache. MemoryPeak counts the cache too: a cargo build's reaches gigabytes, yet the
// kernel drops it for anyone who needs the room and MemAvailable already counts it free, so it is no estimate of need.
// Sampled each time the tailer asks (every second), so the turn's peak is the largest sample.
export function cgroupMemMb(cg: string, root = "/sys/fs/cgroup"): number {
  try {
    const cur = Number(readFileSync(`${root}${cg}/memory.current`, "utf8"));
    const st = Object.fromEntries(readFileSync(`${root}${cg}/memory.stat`, "utf8").split("\n").map((l) => l.split(" ")));
    return Math.max(0, cur - Number(st.active_file ?? 0) - Number(st.inactive_file ?? 0)) / 1048576;
  } catch { return 0; }   // the unit has ended and its cgroup is gone
}
const unitRunning = (u: Unit | null) => !!u && u.load === "loaded" && ["active", "activating", "deactivating", "reloading"].includes(u.active);

export async function status(meta: TurnMeta): Promise<Status> {
  if (meta.mode === "systemd") {
    const u = await showUnit(meta.unit!), o = outsideCached(meta);
    return { running: unitRunning(u), unknown: !u, cpuMs: (u?.cpuMs ?? 0) + o.cpuMs, memMb: (u?.memMb ?? 0) + o.memMb, paused: !!u?.paused, cpuQuota: u?.quota };
  }
  const { rows, unknown } = await groupProcs(meta);
  if (unknown) return { running: false, unknown, cpuMs: 0, memMb: 0, paused: false };   // not counted: with no rows, the counter would take every process for new next time
  return { running: rows.length > 0, unknown, cpuMs: cpuCounter(meta.key, rows, true), memMb: rows.reduce((s, p) => s + p.rssKb, 0) / 1024, paused: false };
}

// Without systemctl or ps: true only when the turn has certainly ended, because run.sh wrote its exit file (its last act) or
// neither its process nor its process group exists. A pid that was handed to another process reads as not ended.
export function surelyEnded(dir: string): boolean {
  if (existsSync(join(dir, "exit"))) return true;
  const pid = Number(read(join(dir, "pid")));
  if (!(pid > 0)) return false;
  return [pid, -pid].every((p) => { try { process.kill(p, 0); return false; } catch (e) { return (e as NodeJS.ErrnoException).code === "ESRCH"; } });
}

// The reason file is written before any kill, so the ending is classified as ours and not as a crash. A runner that has
// exited already ended by itself, however: what is stopped then is only what it left behind, and its exit code tells how it ended.
export async function stopTurn(meta: TurnMeta, reason: "killed" | "timeout" | "stale" | "finished"): Promise<void> {
  const file = join(meta.dir, "reason");
  // A full disk must not keep the turn alive.
  try { if (!existsSync(file) && !existsSync(join(meta.dir, "exit"))) writeFileSync(file, reason); } catch (e) { console.error(`wd agent: ${file} not written:`, (e as Error).message); }
  if (meta.mode === "systemd") {
    await run(["systemctl", "--user", "stop", meta.unit!], { timeout: 40_000 });
  } else {
    // The tree is read before anything dies: a descendant whose parent is gone is reparented and can no longer be found.
    const tree = (await groupProcs(meta, TRIES)).rows;
    if (meta.pid) try { process.kill(-meta.pid, "SIGTERM"); } catch {}   // without one it would be the agent's own group
    for (const p of tree) try { process.kill(p.pid, "SIGTERM"); } catch {}
    for (const end = Date.now() + 10_000; Date.now() < end; await sleep(200)) { const g = await groupProcs(meta); if (!g.rows.length && !g.unknown) break; }
    // Survivors from the first read (reparented ones are not in the tree any more), checked to be the same process.
    const now = await again(ps) ?? [];
    for (const p of tree) if (now.some((q) => q.pid === p.pid && q.cmd === p.cmd)) try { process.kill(p.pid, "SIGKILL"); } catch {}
  }
  await sweep(meta);
}

// Whatever is still running for this turn after its main process is gone or stopped is killed.
export async function sweep(meta: TurnMeta): Promise<void> {
  if (meta.mode === "pgroup") {
    const { rows, ours } = await groupProcs(meta, TRIES);
    if (ours) try { process.kill(-meta.pid!, "SIGKILL"); } catch {}   // ESRCH when nothing is left, which is the usual case
    for (const p of rows) try { process.kill(p.pid, "SIGKILL"); } catch {}
    return;
  }
  // Marked processes (WD_KEY in their environment) wherever they sit, and the run-* scopes that hold only ours.
  const key = `WD_KEY=${meta.s.thread}-${meta.s.epoch}`;
  const found = await run(["/bin/sh", "-c", 'exec grep -lazsx -e "$1" /proc/[0-9]*/environ', "sh", key], { timeout: 15_000 });
  const marked = found.out.split("\n").map((p) => p.split("/")[2]).filter(Boolean);
  const parentOf = (pid: string) => { try { const t = readFileSync(`/proc/${pid}/stat`, "utf8"); return t.slice(t.lastIndexOf(")") + 2).split(" ")[1]; } catch { return null; } };
  const ours = (pid: string) => { for (let p: string | null = pid, n = 0; p && p !== "0" && n < 64; p = parentOf(p), n++) if (marked.includes(p)) return true; return false; };
  const scopes = new Set<string>();
  for (const pid of marked) {
    try {
      const at = /^0::(\/.*\/(run-[^/\n]*\.scope))$/m.exec(readFileSync(`/proc/${pid}/cgroup`, "utf8"));
      if (at && readFileSync(`/sys/fs/cgroup${at[1]}/cgroup.procs`, "utf8").split("\n").filter(Boolean).every(ours)) scopes.add(at[2]);
    } catch {}
  }
  for (const pid of marked) try { process.kill(Number(pid), "SIGKILL"); } catch {}
  for (const sc of scopes) await run(["systemctl", "--user", "stop", sc]);
}

// How a turn that is no longer running ended. For a unit the Result wins over the exit file, because a memory kill can
// leave an exit file of 137 or none at all.
export function classify(u: { load: string; active: string; result: string } | null, exit: number | null, reason: string | null, mode: "systemd" | "pgroup", oom = false): { kind: TurnEnd["kind"]; exitCode: number | null } {
  if (reason === "finished") return { kind: "exited", exitCode: exit };
  if (reason) return { kind: reason === "timeout" ? "timeout" : "killed", exitCode: exit };
  // run.sh saw its session killed for memory; without cgroups, a SIGKILL nobody sent from here is most likely that too.
  if (oom || (mode === "pgroup" && exit === 137)) return { kind: "oom", exitCode: exit };
  // Result "timeout" is also a stop timeout: the turn ended, and a daemon it left (kache-engine) outlived the stop
  // SIGTERM. An exit file says run.sh finished on its own, which a RuntimeMaxSec kill never lets it do.
  if (u && u.load === "loaded" && u.active === "failed" && !(u.result === "timeout" && exit !== null))
    return { kind: u.result === "timeout" ? "timeout" : u.result === "oom-kill" ? "oom" : "killed", exitCode: exit };
  if (exit === null) return { kind: "lost", exitCode: null };
  return { kind: "exited", exitCode: exit };
}
type End = { kind: TurnEnd["kind"]; exitCode: number | null };
export async function endOf(meta: TurnMeta): Promise<End> {
  const file = join(meta.dir, "end.json");
  let saved: End | null = null;
  try { saved = JSON.parse(readFileSync(file, "utf8")); } catch {}   // absent, or cut off by a power loss: classified again
  const reset = () => run(["systemctl", "--user", "reset-failed", meta.unit!], { timeout: 20_000 });
  if (saved) {
    if (meta.mode === "systemd") await reset();   // the agent that saved it may have stopped before its own
    return saved;
  }
  const e = read(join(meta.dir, "exit")), u = meta.mode === "systemd" ? await again(() => showUnit(meta.unit!)) : null;
  const end = classify(u, e === null ? null : Number(e), read(join(meta.dir, "reason")), meta.mode, existsSync(join(meta.dir, "oom")));
  if ((end.kind === "lost" || end.kind === "timeout") && !existsSync(join(meta.dir, "lock"))) end.kind = "launch-failed";   // run.sh never began: there is no session to resume
  // A failed transient unit stays loaded until reset. Its Result may be the only record of a memory kill or a timeout, and
  // the agent can stop before the turn's end is written, so the end is saved before the unit is let go.
  if (u) {
    writeFileSync(file + ".tmp", JSON.stringify(end));
    renameSync(file + ".tmp", file);
    await reset();
  }
  return end;
}
// Without a pid the agent died right after it started the turn (macOS); run.sh wrote its own.
export function readMeta(dir: string): TurnMeta {
  const m: TurnMeta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8"));
  return m.mode === "pgroup" && m.pid === null ? { ...m, pid: Number(read(join(dir, "pid"))) || null } : m;
}
