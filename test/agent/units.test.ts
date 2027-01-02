import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accountNames, cgroupMemMb, classify, claudeArgs, closeInput, endOf, userLine, HEADLESS_NOTE, cpuCounter, cpuMsOf, status, stopTurn, surelyEnded, sweep, type TurnMeta, parsePs, piArgs, quote, runScript, envScript, sessionEnv, systemdRunArgs, treeOf, turnEnv, outside, quotaArgs, quotaCores, weightArgs } from "../../src/agent/launch";
import { readLines } from "../../src/agent/tail";
import { until } from "./harness";
import { authArgs } from "../../src/agent/workspace";
import { envFromFile, loadConfig } from "../../src/agent/config";
import type { StartTurn } from "../../src/shared/types";

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "wd-unit-")); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const start = (o: Partial<StartTurn> = {}): StartTurn => ({ thread: "t1", epoch: 3, turn: 2, repoUrl: "u", repoId: "a/b", ref: "main", branch: "wd/t1", sessionId: "sid", resume: false, prompt: "p", memoryMaxMb: 2048, runtimeMaxSec: 600, ...o });

describe("systemd launch (argument building only)", () => {
  test("systemd-run line carries the limits and runs run.sh by path, without --collect", () => {
    const a = systemdRunArgs({ unit: "wd-t1-3-2", dir: "/d/turns/t1-3-2", cwd: "/d/wt/t1", memoryMb: 2048, seconds: 600 });
    expect(a).toEqual(["--user", "--quiet", "--unit=wd-t1-3-2", "-p", "MemoryMax=2048M", "-p", "RuntimeMaxSec=600", "-p", "TimeoutStopSec=10", "--working-directory=/d/wt/t1", "/bin/bash", "/d/turns/t1-3-2/run.sh"]);
    expect(a).not.toContain("--collect");
    expect(systemdRunArgs({ unit: "u", dir: "/d", cwd: "/c", memoryMb: 1, seconds: 0, agentTurn: true })).toContain("OOMPolicy=continue");
    expect(systemdRunArgs({ unit: "u", dir: "/d", cwd: "/c", memoryMb: 1, seconds: 0 })).toContain("RuntimeMaxSec=infinity");
    expect(systemdRunArgs({ unit: "u", dir: "/d", cwd: "/c", memoryMb: 1, seconds: 0, cpuQuota: 2.5 })).toContain("CPUQuota=250%");
    expect(systemdRunArgs({ unit: "u", dir: "/d", cwd: "/c", memoryMb: 1, seconds: 0 }).join(" ")).not.toMatch(/CPUQuota|CPUWeight/);
    const w = systemdRunArgs({ unit: "u", dir: "/d", cwd: "/c", memoryMb: 1, seconds: 0, cpuQuota: 11, cpuWeight: 550 });
    expect(w.slice(w.indexOf("CPUQuota=1100%") - 1, w.indexOf("CPUQuota=1100%") + 3)).toEqual(["-p", "CPUQuota=1100%", "-p", "CPUWeight=550"]);
    // A pause lowers the turn's CPU weight; it never freezes the unit. Resuming restores the turn's own weight, 100 when it has none.
    expect(weightArgs("wd-t1-1-1", true, 550)).toEqual(["systemctl", "--user", "set-property", "--runtime", "wd-t1-1-1", "CPUWeight=1"]);
    expect(weightArgs("wd-t1-1-1", false, 550).at(-1)).toBe("CPUWeight=550");
    expect(weightArgs("wd-t1-1-1", false).at(-1)).toBe("CPUWeight=100");
    expect(quotaArgs("wd-t1-1-1", 5.5)).toEqual(["systemctl", "--user", "set-property", "--runtime", "wd-t1-1-1", "CPUQuota=550%"]);
    expect([quotaCores("11.500000s"), quotaCores("2s"), quotaCores("500ms"), quotaCores("infinity"), quotaCores("")]).toEqual([11.5, 2, 0.5, undefined, undefined]);
  });

  test("classify: a unit's Result wins over the exit file; a gone unit is read by the exit file", () => {
    const u = (active: string, result: string) => ({ load: "loaded", active, result });
    expect(classify(u("failed", "oom-kill"), 137, null, "systemd")).toEqual({ kind: "oom", exitCode: 137 });
    expect(classify(u("failed", "timeout"), null, null, "systemd").kind).toBe("timeout");
    expect(classify(u("failed", "timeout"), 0, null, "systemd")).toEqual({ kind: "exited", exitCode: 0 });   // a leftover daemon timed out the stop
    expect(classify(u("failed", "signal"), null, null, "systemd").kind).toBe("killed");
    expect(classify({ load: "not-found", active: "inactive", result: "success" }, 0, null, "systemd")).toEqual({ kind: "exited", exitCode: 0 });
    expect(classify({ load: "not-found", active: "inactive", result: "success" }, null, null, "systemd").kind).toBe("lost");
    expect(classify(u("failed", "oom-kill"), 1, "killed", "systemd").kind).toBe("killed");   // our own stop is ours
    expect(classify(null, null, "timeout", "pgroup").kind).toBe("timeout");
    expect(classify(null, 137, null, "pgroup").kind).toBe("oom");
    expect(classify(null, 137, null, "systemd").kind).toBe("exited");
    const ended = u("inactive", "success");   // OOMPolicy=continue: only run.sh's own note tells that the session was killed for memory
    expect(classify(ended, 137, null, "systemd", true)).toEqual({ kind: "oom", exitCode: 137 });
    expect(classify(ended, 137, "killed", "systemd", true).kind).toBe("killed");
    expect(classify(ended, 137, "finished", "systemd", true).kind).toBe("exited");
  });
});

describe("run script and environment", () => {
  test("quote survives quotes, spaces and dollars", () => {
    expect(quote("it's $HOME")).toBe(`'it'\\''s $HOME'`);
    const r = Bun.spawnSync(["/bin/sh", "-c", `printf %s ${quote("it's $HOME `x`")}`]);
    expect(r.stdout.toString()).toBe("it's $HOME `x`");
  });

  test("turnEnv is fixed and never carries credentials", () => {
    process.env.GH_TOKEN = "a"; process.env.GITHUB_TOKEN = "b"; process.env.SSH_AUTH_SOCK = "c"; process.env.RANDOM_THING = "d";
    try {
      const e = turnEnv(start(), "/wt/t1");
      expect(Object.keys(e).sort()).toEqual(["BASH_DEFAULT_TIMEOUT_MS", "BASH_MAX_TIMEOUT_MS", "CLAUDE_CODE_AUTO_COMPACT_WINDOW", "CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS", "CLAUDE_CODE_SUBAGENT_MODEL", "DISABLE_AUTOUPDATER", "HOME", "LOGNAME", "PATH", "SHELL", "TMPDIR", "USER", "WD_DEADLINE", "WD_KEY", "WD_THREAD"]);
      expect(e).toMatchObject({ WD_KEY: "t1-3", WD_THREAD: "t1", TMPDIR: "/wt/t1/.wd-tmp", SHELL: "/bin/bash", DISABLE_AUTOUPDATER: "1" });
      expect(e).toMatchObject({ CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: "0", BASH_MAX_TIMEOUT_MS: String(start().runtimeMaxSec * 1000), BASH_DEFAULT_TIMEOUT_MS: String(start().runtimeMaxSec * 1000) });   // background work lives as long as the turn
    } finally { for (const k of ["GH_TOKEN", "GITHUB_TOKEN", "SSH_AUTH_SOCK", "RANDOM_THING"]) delete process.env[k]; }
  });

  test("a turn's claude gets no INVOCATION_ID, even when run.sh starts inside a systemd unit", () => {
    const dir = mkdtempSync(join(tmpdir(), "wd-inv-"));
    writeFileSync(join(dir, "prompt.txt"), "");
    process.env.INVOCATION_ID = "abc";
    try {
      expect(turnEnv(start(), "/wt/t1")).not.toHaveProperty("INVOCATION_ID");
      writeFileSync(join(dir, "env.sh"), envScript(turnEnv(start(), "/wt/t1")));
      writeFileSync(join(dir, "run.sh"), runScript(dir, "/usr/bin/env", []));
      expect(Bun.spawnSync(["/bin/bash", join(dir, "run.sh")]).exitCode).toBe(0);
      const seen = readFileSync(join(dir, "out.jsonl"), "utf8");
      expect(seen).toContain("WD_THREAD=t1");
      expect(seen).not.toContain("INVOCATION_ID");
    } finally { delete process.env.INVOCATION_ID; rmSync(dir, { recursive: true, force: true }); }
  });

  test("turnEnv merges the envFile's vars; the fixed entries still win", () => {
    const e = turnEnv(start(), "/wt/t1", { extra: { ANTHROPIC_API_KEY: "sk-ant-1", HOME: "/evil", USER: "root", PATH: "/evil/bin", CLAUDE_CODE_AUTO_COMPACT_WINDOW: "400000" } });
    expect(e.ANTHROPIC_API_KEY).toBe("sk-ant-1");
    expect(e.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("400000");   // the compact window is a default the host may change
    expect(turnEnv(start(), "/wt/t1").CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("200000");
    expect(turnEnv(start(), "/wt/t1").CLAUDE_CODE_SUBAGENT_MODEL).toBe("sonnet");
    expect(turnEnv(start(), "/wt/t1", { extra: { CLAUDE_CODE_SUBAGENT_MODEL: "opus" } }).CLAUDE_CODE_SUBAGENT_MODEL).toBe("opus");
    expect(turnEnv(start(), "/wt/t1", { now: 1_000_000_500 }).WD_DEADLINE).toBe(String(1_000_000 + start().runtimeMaxSec));
    expect(e.HOME).not.toBe("/evil");
    expect(e.USER).not.toBe("root");
    expect(e.PATH).not.toBe("/evil/bin");
  });

  test("envFromFile: KEY=value lines, comments and blanks skipped, export stripped, junk dropped", () => {
    const f = join(tmp(), "api-keys.env");
    writeFileSync(f, "# a key\nexport ANTHROPIC_API_KEY = sk-ant-123\nDEEPSEEK_API_KEY=ds-456\n\nBAD LINE\n1BAD=x\nA=1\n");
    expect(envFromFile(f)).toEqual({ ANTHROPIC_API_KEY: "sk-ant-123", DEEPSEEK_API_KEY: "ds-456", A: "1" });
    expect(envFromFile(join(tmp(), "missing.env"))).toEqual({});
  });

  test("claudeArgs: session-id on the first turn, resume later, model only when asked", () => {
    expect(claudeArgs(start())).toContain("--session-id");
    expect(claudeArgs(start({ resume: true }))).toEqual(expect.arrayContaining(["--resume", "sid"]));
    expect(claudeArgs(start({ resume: true }))).not.toContain("--session-id");
    expect(claudeArgs(start())).not.toContain("--model");
    expect(claudeArgs(start({ model: "opus" }))).toEqual(expect.arrayContaining(["--model", "opus"]));
    expect(claudeArgs(start())).not.toContain("--effort");
    expect(claudeArgs(start())).toEqual(expect.arrayContaining(["--append-system-prompt", HEADLESS_NOTE]));
    expect(claudeArgs(start({ effort: "high" }))).toEqual(expect.arrayContaining(["--effort", "high"]));
    const settings = JSON.parse(claudeArgs(start())[claudeArgs(start()).indexOf("--settings") + 1]);
    expect(settings).toEqual({ crossSessionInbound: "refuse", syncClaudeAiPlugins: false, syncClaudeAiSkills: false, ultracode: true });
  });

  test("piArgs: print + json stream, --session-id every turn, no MCP, model only when asked", () => {
    const a = piArgs(start());
    expect(a).toEqual(["-p", "--mode", "json", "--approve", "--no-mcp", "--session-id", "sid"]);
    expect(piArgs(start({ resume: true }))).toContain("--session-id");
    expect(piArgs(start({ effort: "low" }))).toEqual(expect.arrayContaining(["--thinking", "low"]));
    expect(piArgs(start({ model: "deepseek/deepseek-flash" }))).toEqual(expect.arrayContaining(["--model", "deepseek/deepseek-flash"]));
  });

  test("piArgs billing: only api billing passes --api-key, and only for anthropic models; session (the default) never does", () => {
    const anth = { model: "anthropic/claude-sonnet-5-5:high" }, ds = { model: "deepseek/deepseek-flash" };
    expect(piArgs(start({ ...anth, billing: "api" }), "sk-ant-1")).toEqual(expect.arrayContaining(["--api-key", "sk-ant-1"]));
    expect(piArgs(start({ ...ds, billing: "api" }), "sk-ant-1")).not.toContain("--api-key");
    expect(piArgs(start(anth), "sk-ant-1")).not.toContain("--api-key");   // no billing: session
    expect(piArgs(start({ ...anth, billing: "session" }), "sk-ant-1")).not.toContain("--api-key");
    expect(() => piArgs(start({ ...anth, billing: "api" }))).toThrow("ANTHROPIC_API_KEY");
    expect(() => piArgs(start(anth))).not.toThrow();
  });

  test("sessionEnv drops API keys and keeps everything else", () => {
    expect(sessionEnv({ ANTHROPIC_API_KEY: "a", DEEPSEEK_API_KEY: "b", WD_THREAD: "t", FOO: "1" })).toEqual({ WD_THREAD: "t", FOO: "1" });
    expect(sessionEnv({})).toEqual({});
  });

  test("runScript writes exit atomically and reads the prompt from a file", () => {
    const s = runScript("/d/x y", "/bin/claude", ["-p"]);
    expect(s).toContain(`JOB='/d/x y'`);
    expect(s).toContain(`env -i /bin/sh -c '. "$0"; exec "$@"' "$JOB/env.sh" '/bin/claude' '-p' < "$JOB/prompt.txt" > "$JOB/out.jsonl" 2> "$JOB/err.log"`);
    expect(s).toContain(`echo $? > "$JOB/exit.tmp"\n`);
    expect(s).toEndWith(`\nmv "$JOB/exit.tmp" "$JOB/exit"\n`);
  });

  test("a stream run reads in.jsonl as it grows and ends with its exit code when closeInput kills the tail", async () => {
    const d = tmp();
    writeFileSync(join(d, "in.jsonl"), userLine("u1", "first"));
    writeFileSync(join(d, "env.sh"), "");
    writeFileSync(join(d, "run.sh"), runScript(d, "/bin/sh", ["-c", "cat; exit 3"], true));
    const p = Bun.spawn(["/bin/bash", join(d, "run.sh")]);
    const out = () => (existsSync(join(d, "out.jsonl")) ? readFileSync(join(d, "out.jsonl"), "utf8") : "");
    await until(() => out().includes("first"));
    appendFileSync(join(d, "in.jsonl"), userLine("u2", "second"));
    await until(() => out().includes("second"));
    expect(existsSync(join(d, "exit"))).toBe(false);
    closeInput(d);
    await p.exited;
    expect(readFileSync(join(d, "exit"), "utf8").trim()).toBe("3");
    expect(existsSync(join(d, "closed"))).toBe(true);
  });

  test("a stream run whose claude exits on its own does not wait for the tail", async () => {
    const d = tmp();
    writeFileSync(join(d, "in.jsonl"), userLine("u1", "x"));
    writeFileSync(join(d, "env.sh"), "");
    writeFileSync(join(d, "run.sh"), runScript(d, "/bin/sh", ["-c", "exit 1"], true));
    await Bun.spawn(["/bin/bash", join(d, "run.sh")]).exited;
    expect(readFileSync(join(d, "exit"), "utf8").trim()).toBe("1");
  });

  test("no environment value is on a command line: the token is read from its file when the turn starts, env.sh has only its path", () => {
    const d = tmp(), tok = join(d, "a b.token");
    writeFileSync(tok, "sk-secret\n");
    const run = runScript(d, "/bin/sh", ["-c", `env; ps -o args= -p $$ -p $PPID`]), env = envScript({ A: "1 2", K: "it's-key" }, tok);
    expect(env).toContain(`CLAUDE_CODE_OAUTH_TOKEN="$(cat '${tok}')"; export CLAUDE_CODE_OAUTH_TOKEN`);
    for (const f of [run, env]) expect(f).not.toContain("sk-secret");
    expect(run).not.toContain("1 2");
    writeFileSync(join(d, "prompt.txt"), "");
    writeFileSync(join(d, "env.sh"), env);
    writeFileSync(join(d, "run.sh"), run);
    Bun.spawnSync(["/bin/bash", join(d, "run.sh")]);
    const out = readFileSync(join(d, "out.jsonl"), "utf8").split("\n");
    for (const v of ["A=1 2", "K=it's-key", "CLAUDE_CODE_OAUTH_TOKEN=sk-secret"]) expect(out).toContain(v);
    expect(out.filter((l) => l.includes("sk-secret") && !l.startsWith("CLAUDE_CODE_OAUTH_TOKEN="))).toEqual([]);   // not in any argv
  });

  test("accountNames: non-empty <name>.token files in accountsDir, which defaults to beside agent.json", () => {
    const d = tmp(), acc = join(d, "accounts");
    mkdirSync(acc);
    for (const [f, v] of [["work.token", "t"], ["home.token", "t"], ["empty.token", ""], ["notes.txt", "x"], ["-bad.token", "t"], ["old.token.disabled", ""]]) writeFileSync(join(acc, f), v);
    writeFileSync(join(d, "agent.json"), JSON.stringify({ name: "h", coordUrl: "http://c", token: "t" }));
    const cfg = loadConfig(join(d, "agent.json"));
    expect(cfg.accountsDir).toBe(acc);
    expect(accountNames(cfg)).toEqual(["home", "work"]);
    expect(accountNames(cfg, ".token.disabled")).toEqual(["old"]);   // set aside by the owner: listed by name, never billed
    expect(accountNames({ ...cfg, accountsDir: join(d, "none") })).toEqual([]);
  });

  test("ps parsing: group members, rss and cpu time in both macOS and Linux formats", () => {
    expect(cpuMsOf("0:01.50")).toBe(1500);
    expect(cpuMsOf("1:02:03.00")).toBe(3_723_000);
    expect(cpuMsOf("2-00:00:01")).toBe(172_801_000);
    const rows = parsePs("  10  1  10  2048 Ss  0:00.10 /bin/bash /d/turns/t/run.sh\n  11  10  10  4096 S   0:02.00 node x y z\ngarbage\n");
    expect(rows).toEqual([
      { pid: 10, ppid: 1, pgid: 10, rssKb: 2048, stat: "Ss", cpuMs: 100, cmd: "/bin/bash /d/turns/t/run.sh" },
      { pid: 11, ppid: 10, pgid: 10, rssKb: 4096, stat: "S", cpuMs: 2000, cmd: "node x y z" },
    ]);
  });

  // Its own key: cpuCounter is module state, and push.test.ts counts t1-1-1.
  test("linux: work a turn started outside its unit is found by working directory, with its descendants", () => {
    const proc = tmp(), wt = "/home/u/.wd/wt/t1";
    // stat fields after "(comm) ": state ppid pgrp ... utime(12th) stime(13th) ... rss(22nd)
    const stat = (pid: number, ppid: number, ticks: number, pages: number) =>
      `${pid} (x) S ${ppid} ${pid} ${Array(8).fill(0).join(" ")} ${ticks} 0 ${Array(8).fill(0).join(" ")} ${pages} 0`;
    const add = (pid: number, ppid: number, cwd: string, cg: string, ticks: number, pages: number) => {
      mkdirSync(join(proc, String(pid)));
      writeFileSync(join(proc, `${pid}/stat`), stat(pid, ppid, ticks, pages));
      writeFileSync(join(proc, `${pid}/cgroup`), `0::/user.slice/${cg}\n`);
      symlinkSync(cwd, join(proc, `${pid}/cwd`));
    };
    add(10, 1, wt, "app.slice/wd-t7-1-1.service", 500, 1000);          // the turn itself: the unit counts it
    add(20, 1, wt, "app.slice/hc-server.service", 100, 256);           // an hc terminal in the worktree
    add(21, 20, "/home/u/.cargo/registry/x", "app.slice/hc-server.service", 300, 512);   // its compiler, elsewhere
    add(30, 1, "/home/u/other", "app.slice/hc-server.service", 900, 9999);           // unrelated
    add(40, 1, `${wt}/sub`, "app.slice/wd-t7-1-1.service/inner.scope", 50, 50);     // nested in the unit
    // The first look is a baseline (an agent restart must not count their past CPU at once); growth after it counts.
    expect(outside({ key: "t7-1-1", wt, unit: "wd-t7-1-1" }, proc)).toEqual({ cpuMs: 0, memMb: 3 });   // (256+512) pages x 4 KiB
    writeFileSync(join(proc, "21/stat"), stat(21, 20, 700, 512));
    expect(outside({ key: "t7-1-1", wt, unit: "wd-t7-1-1" }, proc)).toEqual({ cpuMs: 4000, memMb: 3 });   // 400 more ticks x 10 ms
  });

  test("linux: work outside the unit is also found under the worktree's real path (/home linked to /var/home)", () => {
    const proc = tmp(), base = realpathSync(tmp()), real = join(base, "var-home/wt/t1"), wt = join(base, "home-wt-t1");
    mkdirSync(real, { recursive: true }); symlinkSync(real, wt);
    const stat = (pid: number, ticks: number) => `${pid} (x) S 1 ${pid} ${Array(8).fill(0).join(" ")} ${ticks} 0 ${Array(8).fill(0).join(" ")} 256 0`;
    mkdirSync(join(proc, "50"));
    writeFileSync(join(proc, "50/stat"), stat(50, 100));
    writeFileSync(join(proc, "50/cgroup"), "0::/user.slice/container\n");
    symlinkSync(join(real, "app"), join(proc, "50/cwd"));
    expect(outside({ key: "t9-1-1", wt, unit: "wd-t9-1-1" }, proc)).toEqual({ cpuMs: 0, memMb: 1 });
    writeFileSync(join(proc, "50/stat"), stat(50, 300));
    expect(outside({ key: "t9-1-1", wt, unit: "wd-t9-1-1" }, proc)).toEqual({ cpuMs: 2000, memMb: 1 });
  });

  test("a turn's processes are its group and every descendant, also in process groups of their own", () => {
    const p = (pid: number, ppid: number, pgid: number) => ({ pid, ppid, pgid, rssKb: 1, stat: "S", cpuMs: 0, cmd: "x" });
    // 10 run.sh -> 11 claude -> 20 bash (own group, as Claude Code's Bash tool does) -> 21 cargo -> 22 rustc; 30 is unrelated
    const rows = [p(10, 1, 10), p(11, 10, 10), p(20, 11, 20), p(21, 20, 20), p(22, 21, 20), p(30, 1, 30)];
    expect(treeOf(rows, (r) => r.pgid === 10).map((r) => r.pid).sort()).toEqual([10, 11, 20, 21, 22]);
  });
});

describe("tailer reader", () => {
  const file = () => join(tmp(), "out.jsonl");

  test("returns complete lines with their byte offsets and holds a half-written line for next time", () => {
    const f = file();
    writeFileSync(f, 'one\ntwo\npart');
    let r = readLines(f, 0, false);
    expect(r.lines.map((l) => [l.at, l.text])).toEqual([[0, "one"], [4, "two"]]);
    expect(r.next).toBe(8);
    appendFileSync(f, "ial\n");
    r = readLines(f, r.next, false);
    expect(r.lines).toEqual([{ at: 8, text: "partial" }]);
    expect(r.next).toBe(16);
  });

  test("with final, an unterminated last line counts; offsets are bytes, not chars", () => {
    const f = file();
    writeFileSync(f, "é1\nlast");
    const r = readLines(f, 0, true);
    expect(r.lines.map((l) => [l.at, l.text])).toEqual([[0, "é1"], [4, "last"]]);
    expect(r.next).toBe(8);
    expect(readLines(f, r.next, true)).toEqual({ lines: [], next: 8 });
  });

  test("a missing file is simply empty", () => {
    expect(readLines(join(tmp(), "none"), 5, false)).toEqual({ lines: [], next: 5 });
  });

  test("a line of 20 MB spanning many chunks is read whole, cut to 8000 chars, and the next line is intact", () => {
    const f = file();
    writeFileSync(f, "a\n");
    appendFileSync(f, "x".repeat(20 * 1024 * 1024));
    const half = readLines(f, 0, false);
    expect(half.lines.length).toBe(1);   // the long line is not finished
    expect(half.next).toBe(2);
    appendFileSync(f, '\n{"type":"result","is_error":false}\n');
    const r = readLines(f, half.next, false);
    expect(r.lines.length).toBe(2);
    expect(r.lines[0].text.length).toBe(8000);
    expect(r.lines[1]).toEqual({ at: 2 + 20 * 1024 * 1024 + 1, text: '{"type":"result","is_error":false}', result: '{"type":"result","is_error":false}' });
  });

  test("a huge multi-byte line is truncated by characters without breaking", () => {
    const f = file();
    writeFileSync(f, "日".repeat(30000) + "\n");
    const l = readLines(f, 0, false).lines[0];
    expect(l.text.length).toBe(8000);
    expect(l.text).toBe("日".repeat(8000));
  });

  test("a huge result line is kept whole, for parsing here and on the coordinator", () => {
    const f = file();
    const body = JSON.stringify({ type: "result", is_error: false, result: "y".repeat(50000) });
    writeFileSync(f, body + "\n");
    const l = readLines(f, 0, false).lines[0];
    expect(l.text).toBe(body);
    expect(JSON.parse(l.result!).result.length).toBe(50000);
  });
});

describe("workspace pieces", () => {
  const cfg = (dataDir: string, extra = {}) => ({ name: "h", listen: "x", coordUrl: "x", token: "x", dataDir, claude: "c", labels: [], maxThreads: 1, heartbeatSec: 1, tailMs: 1, pushEverySec: 1, doneQuietSec: 1, ...extra });

  test("the git credential helper reads the token file at run time and clears other helpers", () => {
    expect(authArgs(cfg("/d"))).toEqual([]);
    const a = authArgs(cfg("/d", { gitTokenFile: "/home/x/.config/wd/git-token" }));
    expect(a[1]).toBe("credential.helper=");
    expect(a[3]).toContain("cat '/home/x/.config/wd/git-token'");
    expect(a.join(" ")).not.toContain("ghp_");
  });

  test("config: defaults, ~ expansion and required keys", () => {
    const f = join(tmp(), "agent.json");
    writeFileSync(f, JSON.stringify({ name: "n", coordUrl: "http://c", token: "t", dataDir: "~/.wd-test", claude: "~/.local/bin/claude", gitTokenFile: "~/tok" }));
    const c = loadConfig(f);
    expect(c.dataDir).toBe(join(process.env.HOME!, ".wd-test"));
    expect(c.claude).toBe(join(process.env.HOME!, ".local/bin/claude"));
    expect(c).toMatchObject({ heartbeatSec: 15, labels: [] });
    expect(c.maxThreads).toBeUndefined();   // no cap unless set
    writeFileSync(f, JSON.stringify({ name: "n" }));
    expect(() => loadConfig(f)).toThrow("coordUrl");
  });
});

describe("darwin process group (ps based)", () => {
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

  test("cpuCounter adds per-pid growth and never goes down when processes exit", () => {
    expect(cpuCounter("k", [{ pid: 1, cpuMs: 100 }, { pid: 2, cpuMs: 50 }])).toBe(150);
    expect(cpuCounter("k", [{ pid: 1, cpuMs: 120 }])).toBe(170);                    // pid 2 exited: not subtracted
    expect(cpuCounter("k", [{ pid: 1, cpuMs: 120 }, { pid: 3, cpuMs: 10 }])).toBe(180);   // a new pid counts from its first sight
    expect(cpuCounter("k", [])).toBe(180);
  });

  test("a survivor of the group is still ours, running and killed by sweep after run.sh is gone", async () => {
    const dir = tmp();
    writeFileSync(join(dir, "run.sh"), "(trap '' TERM; exec sleep 300) &\nexit 0\n");   // the leader exits at once, the child ignores TERM
    const p = Bun.spawn(["/bin/bash", join(dir, "run.sh")], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
    p.unref();
    const meta: TurnMeta = { s: start(), key: "t1-3-2", dir, wt: dir, mode: "pgroup", pid: p.pid, unit: null, startedAt: Date.now()};
    await p.exited;
    await Bun.sleep(200);
    try {
      expect((await status(meta)).running).toBe(true);
      await sweep(meta);
      await Bun.sleep(300);
      expect((await status(meta)).running).toBe(false);
    } finally {
      try { process.kill(-p.pid, "SIGKILL"); } catch {}
    }
    expect(alive(p.pid)).toBe(false);
  });

  test("a stop finds a command in a process group of its own although the first ps fails", async () => {
    const dir = tmp(), bin = join(dir, "bin"), path = process.env.PATH, child = () => (existsSync(join(dir, "child")) ? Number(readFileSync(join(dir, "child"), "utf8")) : 0);
    mkdirSync(bin);
    writeFileSync(join(bin, "ps"), `#!/bin/sh\n[ -e '${dir}/failed' ] || { touch '${dir}/failed'; exit 1; }\nexec /bin/ps "$@"\n`, { mode: 0o755 });
    writeFileSync(join(dir, "run.sh"), `set -m\nsleep 300 &\necho $! > '${dir}/child'\nwait\n`);   // set -m: the job gets its own group
    const p = Bun.spawn(["/bin/bash", join(dir, "run.sh")], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
    p.unref();
    const meta: TurnMeta = { s: start(), key: "t1-3-3", dir, wt: dir, mode: "pgroup", pid: p.pid, unit: null, startedAt: Date.now() };
    await until(() => child() > 0, 5000);
    process.env.PATH = `${bin}:${path}`;
    try {
      await stopTurn(meta, "killed");
      expect(existsSync(join(dir, "failed"))).toBe(true);
      await until(() => !alive(child()), 2000, "the command's end");
    } finally {
      process.env.PATH = path;
      for (const x of [-p.pid, child()]) try { process.kill(x, "SIGKILL"); } catch {}
    }
  });
});

test("surelyEnded: an exit file, or a pid whose process and group are both gone; no pid proves nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wd-ended-"));
  try {
    expect(surelyEnded(dir)).toBe(false);
    const p = Bun.spawn(["sh", "-c", "sleep 30 & echo $!"], { detached: true, stdout: "pipe" });   // the shell is gone, its group is not
    await p.exited;
    writeFileSync(join(dir, "pid"), String(p.pid));
    expect(surelyEnded(dir)).toBe(false);
    process.kill(-p.pid, "SIGKILL");
    await until(() => surelyEnded(dir), 5000);
    writeFileSync(join(dir, "pid"), String(process.pid));
    expect(surelyEnded(dir)).toBe(false);
    writeFileSync(join(dir, "exit"), "0");
    expect(surelyEnded(dir)).toBe(true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the speed benchmark gives a positive score", async () => {
  const { bench } = await import("../../src/agent/probe");
  expect(bench(20)).toBeGreaterThan(0);
});

test("the speed score is the best seen, and a saved one survives a restart", async () => {
  const { speed } = await import("../../src/agent/probe");
  const file = join(mkdtempSync(join(tmpdir(), "wd-speed-")), "speed");
  writeFileSync(file, "999999");   // measured while the host was quiet
  expect(speed(file)).toBe(999999);
  expect(require("node:fs").readFileSync(file, "utf8")).toBe("999999");
});

test("cpu pressure reads the 'some' line of /proc/pressure/cpu, and nothing where the file is missing", async () => {
  const { cpuPressure } = await import("../../src/agent/probe");
  const f = join(tmp(), "cpu");
  writeFileSync(f, "some avg10=88.70 avg60=91.02 avg300=85.11 total=123\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n");
  expect(cpuPressure(f)).toEqual({ avg10: 88.7, avg60: 91.02 });
  expect(cpuPressure(join(tmp(), "none"))).toBeUndefined();
});

test("cpu busy is the share of non-idle core time between two probes, and unknown on the first", async () => {
  const { cpuBusyPct } = await import("../../src/agent/probe");
  const core = (busy: number, idle: number) => ({ model: "", speed: 0, times: { user: busy, nice: 0, sys: 0, idle, irq: 0 } });
  cpuBusyPct([core(0, 0), core(0, 0)]);   // whatever an earlier probe in this process left behind
  expect(cpuBusyPct([core(100, 100), core(100, 100)])).toBe(50);
  expect(cpuBusyPct([core(400, 100), core(100, 200)])).toBe(75);   // +300 busy, +100 idle
});

test("a unit's memory leaves out its file cache, and an ended unit's cgroup reads as 0", () => {
  const root = mkdtempSync(join(tmpdir(), "wd-cg-"));
  mkdirSync(join(root, "u"));
  writeFileSync(join(root, "u/memory.current"), String(6000 * 1048576));
  writeFileSync(join(root, "u/memory.stat"), `anon ${300 * 1048576}\nfile ${5600 * 1048576}\nactive_file ${2000 * 1048576}\ninactive_file ${3200 * 1048576}\n`);
  expect(cgroupMemMb("/u", root)).toBe(800);
  expect(cgroupMemMb("/gone", root)).toBe(0);
});

test("a saved end that cannot be read counts as absent, so the turn is classified again", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wd-end-")), meta = { dir, mode: "pgroup" } as TurnMeta;
  writeFileSync(join(dir, "lock"), ""); writeFileSync(join(dir, "exit"), "3\n");
  for (const cut of ["", '{"kind":"oo']) {
    writeFileSync(join(dir, "end.json"), cut);
    expect(await endOf(meta)).toEqual({ kind: "exited", exitCode: 3 });
  }
  writeFileSync(join(dir, "end.json"), '{"kind":"oom","exitCode":null}');
  expect(await endOf(meta)).toEqual({ kind: "oom", exitCode: null });
});
