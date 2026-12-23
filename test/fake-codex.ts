#!/usr/bin/env bun
// Imitates `codex exec [resume <id>] --json … -` (lines shaped as codex-cli 0.179.0 writes them), `--version` and
// `login status`. $FAKE_CODEX_DIR gets every exec call in calls.jsonl; a file `nologin` there means logged out.
// Behaviour is chosen by keywords in the prompt:
//   CFAIL    turn.failed        CLIMIT   a usage limit, with its session file under $CODEX_HOME
//   DIE      ends after thread.started, with neither turn.completed nor turn.failed
//   VERDICT  answers with a verdict on the commit checked out     CLINGER  stays up after turn.completed
//   CRASH    leaves a process behind after turn.completed and exits 9
//   MOVES    commits something of its own first
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const argv = process.argv.slice(2), dir = process.env.FAKE_CODEX_DIR!;
if (argv[0] === "--version") { console.log("codex-cli 0.179.0"); process.exit(0); }
if (argv[0] === "login") process.exit(existsSync(join(dir, "nologin")) ? 1 : 0);

const prompt = await Bun.stdin.text();
const schema = argv.includes("--output-schema") ? JSON.parse(readFileSync(argv[argv.indexOf("--output-schema") + 1]!, "utf8")) : undefined;
appendFileSync(join(dir, "calls.jsonl"), JSON.stringify({ argv, prompt, schema }) + "\n");
const id = argv[1] === "resume" ? argv[2]! : "01a2b3c4-" + crypto.randomUUID().slice(0, 8);
const emit = (o: unknown) => process.stdout.write(JSON.stringify(o) + "\n");
const item = (type: string, o: object, at = "completed") => emit({ type: `item.${at}`, item: { id: crypto.randomUUID(), type, ...o } });

emit({ type: "thread.started", thread_id: id });
if (/DIE/.test(prompt)) process.exit(1);
emit({ type: "turn.started" });
item("agent_message", { text: "looking", phase: "commentary" });
item("command_execution", { command: "ls", aggregated_output: "", exit_code: null, status: "in_progress" }, "started");
item("command_execution", { command: "ls", aggregated_output: "README\n", exit_code: 0, status: "completed" });
if (/CLIMIT/.test(prompt)) {
  const sessions = join(process.env.CODEX_HOME!, "sessions/2026/01/02");
  mkdirSync(sessions, { recursive: true });
  writeFileSync(join(sessions, `rollout-2026-01-02T00-00-00-${id}.jsonl`), JSON.stringify({ type: "event_msg", payload: { type: "token_count",
    rate_limits: { primary: { used_percent: 100.0, window_minutes: 10080, resets_at: Math.floor(Date.now() / 1000) + 3600 }, secondary: null, rate_limit_reached_type: null } } }) + "\n");
}
if (/CFAIL|CLIMIT/.test(prompt)) {
  emit({ type: "turn.failed", error: { message: /CLIMIT/.test(prompt) ? "You've hit your usage limit." : "stream disconnected" } });
  process.exit(1);
}
const start = Bun.spawnSync(["git", "rev-parse", "HEAD"]).stdout.toString().trim();
if (/MOVES/.test(prompt)) Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "a test case"]);
item("agent_message", { text: /VERDICT/.test(prompt) ? JSON.stringify({ verdict: "approve", commit: start, findings: [] }) : "fake codex done", phase: "final_answer" });
item("agent_message", { text: "a later aside", phase: "commentary" });
emit({ type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5 } });
if (/CRASH/.test(prompt)) { Bun.spawnSync(["sh", "-c", "sleep 40 &"], { stdio: ["ignore", "ignore", "ignore"] }); process.exit(9); }
if (/CLINGER/.test(prompt)) setInterval(() => {}, 1e9);
