import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { loadCfg } from "../../src/cli/client.ts";
import { cliMain } from "../../src/cli/main.ts";
import { fakeCoord, rep } from "./fake-coord.ts";

let coord: ReturnType<typeof fakeCoord>;
let out: string[];
let errs: string[];
const saved = { ...process.env };
beforeEach(() => {
  coord = fakeCoord();
  Object.assign(process.env, { WD_URL: coord.url, WD_TOKEN: "tok", WD_CALLER: "t:x", HOME: "/nonexistent" });
  delete process.env.CLAUDE_ENV_FILE; delete process.env.CLAUDE_PROJECT_DIR;   // never write to a real session's env file
  out = [];
  spyOn(console, "log").mockImplementation((...a: unknown[]) => { out.push(a.join(" ")); });
  errs = [];
  spyOn(console, "error").mockImplementation((...a: unknown[]) => { errs.push(a.join(" ")); });
});
afterEach(() => { coord.stop(); process.env = { ...saved }; });

test("submit posts caller, options and prompt", async () => {
  expect(await cliMain(["submit", "o/r", "fix", "the", "bug", "--tag", "x", "--require", "gpu", "--require", "linux", "--priority", "--ttl", "2"])).toBe(0);
  expect(coord.reqs.at(-1)!.body).toEqual({ caller: "t:x", repo: "o/r", prompt: "fix the bug", tag: "x", requires: ["gpu", "linux"], priority: true, ttlHours: 2 });
  expect(JSON.parse(out[0])).toEqual({ id: "th1", position: 0 });
});

test("send / cancel / ack hit the right routes; errors exit 1", async () => {
  expect(await cliMain(["send", "th1", "please", "continue"])).toBe(0);
  expect(coord.reqs.at(-1)).toMatchObject({ path: "/threads/th1/send", body: { text: "please continue" } });
  expect(await cliMain(["cancel", "th1"])).toBe(0);
  expect(await cliMain(["ack", "3", "4"])).toBe(0);
  expect(coord.acked).toEqual([3, 4]);
  process.env.WD_TOKEN = "bad";
  expect(await cliMain(["hosts"])).toBe(1);
});

test("freeze sets the allow-list, shows the freeze and ends it", async () => {
  expect(await cliMain(["freeze", "--allow", "a1, b2", "--note", "incident"])).toBe(0);
  expect(coord.reqs.at(-1)).toMatchObject({ method: "PUT", path: "/freeze", body: { allow: ["a1", "b2"], note: "incident" } });
  expect(out.at(-1)).toBe("frozen since 1970-01-01T00:00:00.000Z, allowed: a1,b2 (incident)");
  expect(await cliMain(["freeze"])).toBe(0);
  expect(coord.reqs.at(-1)).toMatchObject({ method: "GET", path: "/freeze" });
  expect(out.at(-1)).toBe("not frozen");
  expect(await cliMain(["freeze", "--undo"])).toBe(0);
  expect(coord.reqs.at(-1)).toMatchObject({ method: "DELETE", path: "/freeze" });
});

test("pause and host update hit their routes; a notice comes first in every status, and never inside JSON", async () => {
  expect(await cliMain(["pause", "o/r"])).toBe(0);
  expect(out.at(-1)).toBe("nothing paused");
  coord.notices.push("PAUSED: o/r");
  expect(await cliMain(["pause", "o/r", "--note", "why"])).toBe(0);
  expect(coord.reqs.at(-1)).toMatchObject({ method: "PUT", path: "/pauses/o%2Fr", body: { note: "why" } });
  expect(await cliMain(["pause", "o/r", "--undo"])).toBe(0);
  expect(coord.reqs.at(-1)).toMatchObject({ method: "DELETE", path: "/pauses/o%2Fr" });
  expect(await cliMain(["host", "update", "box1"])).toBe(0);
  expect(out.at(-1)).toBe("box1\t1.0.0 -> 1.1.0");
  expect(await cliMain(["host", "update", "box1", "--back"])).toBe(0);
  expect(coord.reqs.at(-1)).toMatchObject({ method: "PUT", path: "/hosts/box1/update", body: { back: true } });
  expect(out.at(-1)).toBe("box1\t1.0.0 -> 0.9.0");
  out = []; errs = [];
  await cliMain(["hosts"]);
  expect(out[0]).toBe("PAUSED: o/r");
  await cliMain(["hosts", "--json"]);
  expect(JSON.parse(out.at(-1)!)).toEqual([]);
  await cliMain(["ls"]); await cliMain(["status", "th1"]);
  expect(errs).toEqual(["PAUSED: o/r", "PAUSED: o/r", "PAUSED: o/r"]);
});

test("--no-push is sent as noPush, and only when given", async () => {
  await cliMain(["submit", "o/r", "check", "it", "--no-push"]);
  await cliMain(["submit", "o/r", "build", "it"]);
  expect(coord.reqs.slice(-2).map((c) => [c.body.prompt, c.body.noPush])).toEqual([["check it", true], ["build it", undefined]]);
});

test("send and submit read the text from stdin on a lone -", async () => {
  for (const argv of [["send", "th1", "-"], ["submit", "o/r", "-"]]) {
    const p = Bun.spawn(["bun", join(import.meta.dir, "../../src/main.ts"), ...argv], { stdin: new Blob(["line one\nline two\n"]), env: { ...process.env }, stdout: "ignore", stderr: "pipe" });
    expect(await p.exited).toBe(0);
    expect(coord.reqs.at(-1)!.body[argv[0] === "send" ? "text" : "prompt"]).toBe("line one\nline two\n");
  }
});

test("reports --pending --hook prints hook JSON and acks", async () => {
  coord.pending.push(rep(1), rep(2, { state: "lost", reason: "host lost", isError: true }));
  expect(await cliMain(["reports", "--pending", "--hook", "--event", "SessionStart"])).toBe(0);
  const o = JSON.parse(out.join("\n"));
  expect(o.hookSpecificOutput.hookEventName).toBe("SessionStart");
  expect(o.hookSpecificOutput.additionalContext).toContain("thread th1");
  expect(o.hookSpecificOutput.additionalContext).toContain("reason: host lost");
  expect(coord.acked.sort()).toEqual([1, 2]);
});

test("the SessionStart hook pins the session's caller for its Bash commands; a later submit after a cd keeps it", async () => {
  const env = join(mkdtempSync(join(tmpdir(), "wd-env-")), "env");
  Object.assign(process.env, { CLAUDE_ENV_FILE: env, WD_CALLER: "", CLAUDE_PROJECT_DIR: "/projects/shop-app" });
  expect(await cliMain(["reports", "--pending", "--hook", "--event", "SessionStart"])).toBe(0);
  expect(await cliMain(["reports", "--pending", "--hook"])).toBe(0);   // only SessionStart writes it
  const caller = readFileSync(env, "utf8").match(/^export WD_CALLER='([^']+)'\n$/)![1];
  expect(caller).toEndWith(":shop-app");
  // What the Bash tool does next: sources the file, from another directory, with no CLAUDE_PROJECT_DIR.
  Object.assign(process.env, { WD_CALLER: caller, CLAUDE_PROJECT_DIR: "" });
  expect(await cliMain(["submit", "o/r", "go"])).toBe(0);
  expect(coord.reqs.at(-1)!.body.caller).toBe(caller);
});

test("loadCfg's default caller names the Claude Code project, not the shell's cwd", () => {
  const c = (env: Record<string, string>) => loadCfg({ HOME: "/nonexistent", ...env }).caller.split(":")[1];
  expect(c({ CLAUDE_PROJECT_DIR: "/projects/shop-app" })).toBe("shop-app");
  expect(c({})).toBe(basename(process.cwd()));
});

test("submit warns on stderr when nothing listens for the caller", async () => {
  expect(await cliMain(["submit", "o/r", "go"])).toBe(0);
  expect(errs.join("\n")).not.toContain("warning");
  expect(await cliMain(["submit", "o/r", "go", "--caller", "nobody:here"])).toBe(0);
  expect(JSON.parse(out.at(-1)!)).toMatchObject({ id: "th1", listening: false });
  expect(errs.at(-1)).toMatch(/^wd: warning: nothing is listening for caller nobody:here .*thread th1/);
});

test("hook prints nothing when there are no reports", async () => {
  expect(await cliMain(["reports", "--pending", "--hook"])).toBe(0);
  expect(out).toEqual([]);
});

test("hook prints nothing and exits 0 when the coordinator is unreachable or rejects", async () => {
  process.env.WD_URL = "http://127.0.0.1:1";
  expect(await cliMain(["reports", "--pending", "--hook"])).toBe(0);
  process.env.WD_URL = coord.url;
  process.env.WD_TOKEN = "bad";
  expect(await cliMain(["reports", "--pending", "--hook"])).toBe(0);
  expect(out).toEqual([]);
});

test("repo add/ls/rm: the id is URL-encoded, the url defaults to GitHub", async () => {
  expect(await cliMain(["repo", "add", "acme/shop", "--ref", "dev", "--doctor", "bun --version", "--require", "gpu"])).toBe(0);
  expect(coord.reqs.at(-1)).toMatchObject({ method: "PUT", path: "/repos/acme%2Fshop",
    body: { url: "https://github.com/acme/shop.git", defaultRef: "dev", doctor: "bun --version", requires: ["gpu"] } });
  expect(await cliMain(["repo", "add", "acme/api", "--url", "file:///tmp/api.git"])).toBe(0);
  expect(coord.reqs.at(-1)!.body).toEqual({ url: "file:///tmp/api.git" });
  out.length = 0;
  expect(await cliMain(["repo", "ls"])).toBe(0);
  expect(out).toEqual(["acme/shop\tu\tmain\ttrue\tgpu\tdb"]);
  expect(await cliMain(["repo", "rm", "acme/shop"])).toBe(0);
  expect(coord.reqs.at(-1)).toMatchObject({ method: "DELETE", path: "/repos/acme%2Fshop" });
  expect(await cliMain(["repo", "add"])).toBe(2);   // a usage mistake: exit 2 with the command's help
});

test("WD_CLIENT_CONFIG names the client.json to read; env vars still win", () => {
  const f = join(mkdtempSync(join(tmpdir(), "wd-cc-")), "client.json");
  writeFileSync(f, JSON.stringify({ url: "http://c:1/", token: "T", caller: "x:y" }));
  expect(loadCfg({ WD_CLIENT_CONFIG: f, HOME: "/nonexistent" })).toEqual({ url: "http://c:1", token: "T", caller: "x:y" });
  expect(loadCfg({ WD_CLIENT_CONFIG: f, WD_TOKEN: "env" }).token).toBe("env");
});

test("reports --wait blocks until the caller has a pending report, prints it and leaves it unacked", async () => {
  setTimeout(() => coord.pending.push(rep(7)), 300);
  expect(await cliMain(["reports", "--wait", "--caller", "orch:shop"])).toBe(0);
  expect(JSON.parse(out[0]).map((r: any) => r.id)).toEqual([7]);
  expect(coord.reqs.every((r) => r.path.includes("caller=orch%3Ashop"))).toBe(true);
  expect(coord.acked).toEqual([]);
});

test("reports --wait fails at once on a bad token", async () => {
  process.env.WD_TOKEN = "bad";
  expect(await cliMain(["reports", "--wait"])).toBe(1);
});

test("wd --version prints the package.json version (what a release tag must match)", async () => {
  const pkg = await Bun.file(new URL("../../package.json", import.meta.url).pathname).json();
  for (const flag of ["--version", "-V", "version"]) {
    const r = Bun.spawnSync([process.execPath, new URL("../../src/main.ts", import.meta.url).pathname, flag]);
    expect(r.stdout.toString().trim()).toBe(pkg.version);
  }
});

test("help: every level explains itself, without colour codes off a terminal; usage mistakes exit 2", async () => {
  const errs: string[] = [];
  (console.error as any).mockImplementation((...a: unknown[]) => { errs.push(a.join(" ")); });
  expect(await cliMain([])).toBe(0);
  expect(out.join("\n")).toContain("USAGE wd submit|ls|status|");
  expect(out.join("\n")).not.toMatch(/\x1b\[/);
  out.length = 0;
  expect(await cliMain(["submit", "--help"])).toBe(0);
  expect(out.join("\n")).toMatch(/USAGE wd submit \[OPTIONS\] <REPO> <PROMPT>[\s\S]*--require=<label>\s+Required capability.*Omit for automatic placement/);
  out.length = 0;
  expect(await cliMain(["help", "repo", "add"])).toBe(0);
  expect(out.join("\n")).toContain("USAGE wd repo add [OPTIONS] <ID>");
  out.length = 0;
  expect(await cliMain(["host", "install", "-h"])).toBe(0);
  expect(out.join("\n")).toContain("--label=<label>");
  expect(await cliMain(["bogus"])).toBe(2);
  expect(errs.at(-1)).toMatch(/USAGE wd submit[\s\S]*wd: Unknown command bogus$/);
  expect(await cliMain(["status"])).toBe(2);
  expect(errs.at(-1)).toMatch(/USAGE wd status[\s\S]*wd: Missing required positional argument: ID$/);
  expect(coord.reqs).toEqual([]);
});

test("repeated flags keep every value, and flags may follow the words", async () => {
  expect(await cliMain(["submit", "o/r", "--require", "gpu", "do", "it", "--require=linux", "--size", "heavy"])).toBe(0);
  expect(coord.reqs.at(-1)!.body).toMatchObject({ repo: "o/r", prompt: "do it", requires: ["gpu", "linux"], size: "heavy" });
  expect(await cliMain(["send", "th1", "more", "--caller", "other"])).toBe(0);
  expect(coord.reqs.at(-1)).toMatchObject({ path: "/threads/th1/send", body: { text: "more" } });
});

test("an unknown or mistyped option is refused with the command's help, not silently ignored", async () => {
  const errs: string[] = [];
  (console.error as any).mockImplementation((...a: unknown[]) => { errs.push(a.join(" ")); });
  expect(await cliMain(["submit", "o/r", "do", "it", "--requre", "gpu"])).toBe(2);
  expect(errs.at(-1)).toMatch(/USAGE wd submit[\s\S]*wd: unknown option --requre$/);
  expect(await cliMain(["repo", "add", "a/b", "--doctr=x"])).toBe(2);
  expect(await cliMain(["tail", "th1", "-x"])).toBe(2);
  expect(coord.reqs).toEqual([]);
  // defined flags in every spelling still work, and so do `-` (stdin) and words after `--`
  expect(await cliMain(["submit", "o/r", "--", "--literally", "this"])).toBe(0);
  expect(coord.reqs.at(-1)!.body.prompt).toBe("--literally this");
  expect(await cliMain(["ls", "--all", "--caller=x"])).toBe(0);
  expect(await cliMain(["reports", "--pending", "--hook", "--bogus"])).toBe(0);   // the hook never fails
});

test("client calls wait out a coordinator that is restarting, but not forever", async () => {
  const { call } = await import("../../src/cli/client.ts");
  const port = 20000 + Math.floor(Math.random() * 20000);
  const cfg = { url: `http://127.0.0.1:${port}`, token: "t", caller: "c" };
  let server: ReturnType<typeof Bun.serve> | undefined;
  setTimeout(() => { server = Bun.serve({ port, fetch: () => Response.json({ up: true }) }); }, 700);
  try {
    expect(await call(cfg, "POST", "/threads", {})).toEqual({ up: true });
  } finally { server?.stop(true); }
  await expect(call(cfg, "GET", "/hosts", undefined, 1000, 0)).rejects.toThrow();
});

test("only opted-in T3 threads get a dedicated inbox, and explicit callers still win", () => {
  const f = join(mkdtempSync(join(tmpdir(), "wd-route-")), "client.json");
  writeFileSync(f, JSON.stringify({ caller: "ordinary", t3Threads: ["thread:a", "thread:b"] }));
  const env = { WD_CLIENT_CONFIG: f, T3CODE_THREAD_ID: "thread:a" };
  const a = loadCfg(env).caller;
  expect(a).toMatch(/^t3-[0-9a-f]{32}$/);
  expect(loadCfg({...env, T3CODE_THREAD_ID:"thread:b"}).caller).not.toBe(a);
  expect(loadCfg({...env, T3CODE_THREAD_ID:"thread:c"}).caller).toBe("ordinary");
  expect(loadCfg({...env, WD_CALLER:"existing"}).caller).toBe("existing");
  expect(loadCfg({WD_CLIENT_CONFIG:f}).caller).toBe("ordinary");
});

test("submit keeps profiles separate from explicit operator caps", async () => {
  const cmd = ["submit", "o/r", "make", "--runner", "command"];
  expect(await cliMain([...cmd, "--memory", "2G"])).toBe(1);
  expect(await cliMain([...cmd, "--memory-override", "2G"])).toBe(1);
  expect(coord.reqs).toHaveLength(0);
  expect(await cliMain([...cmd, "--memory", "auto:build"])).toBe(0);
  expect(coord.reqs.at(-1)!.body).toMatchObject({memory:"auto:build"});
  expect(await cliMain([...cmd, "--memory-override", "2G", "--memory-reason", "test ceiling"])).toBe(0);
  expect(coord.reqs.at(-1)!.body).toEqual({caller:"t:x",repo:"o/r",runner:"command",prompt:"make",memoryOverride:"2G",memoryReason:"test ceiling"});
});
