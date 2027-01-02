#!/usr/bin/env bun
// Imitates `claude -p --output-format stream-json --verbose`. Behaviour is chosen by keywords in the prompt:
//   SLEEP:<s>   wait s seconds after the first message     TICK:<n>   n assistant lines, 100 ms apart
//   FAIL        result is_error=true, exit 1                COMMIT     create and commit a file in cwd
//   DIRTY       leave an uncommitted file in cwd            BIGLINE    one 10 MB assistant line
//   LEFTOVERS   leave a source file, a cache dir (CACHEDIR.TAG) with files, and a sparse 51 MB file, all uncommitted
//   BRANCH:<n>  check out a new local branch at HEAD~n first (n defaults to 0), as a worker may
//   HANG        stay up after the result line, as real claude sometimes does   TASKOPEN  start a background task first
//   BG:<s>      start a background task that ends s seconds after the result, with a task_notification and a new turn
//   DEAF        results carry no user_message_uuids, as an older CLI's do
//   BASHHANG    a foreground Bash call without a timeout that never returns: tool_progress heartbeats only, and a message
//               written meanwhile is queued (command_lifecycle), never read, as real claude does while a command runs
//   RUN:<cmd>   run the rest of the prompt with bash, as a Bash call, and say its exit code
//   HOG         use up the memory of its own cgroup (Linux, no swap) until the kernel kills this process
// Cost is cumulative per session across --resume, like the real total_cost_usd. A file named .fake-claude-nologin in
// $HOME makes every call answer "Not logged in".
// With --input-format stream-json, as measured on claude 2.1.337: messages are stdin lines; one written during a turn is
// read after the running step (here: after SLEEP) and the turn's result lists its uuid in user_message_uuids. After a
// result it waits for more lines, each starting a new turn, and exits when stdin closes, with 1 if the last result was an
// error. A missing --resume target ends at once with a result that has no "result" text.
import { existsSync, readFileSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const argv = process.argv.slice(2);
const val = (flag: string) => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : undefined; };
if (argv.includes("--version")) { console.log(`${process.env.FAKE_CLAUDE_VERSION ?? "2.1.0"} (Claude Code)`); process.exit(0); }

const format = val("--output-format") ?? "text";
const resume = val("--resume"), sessionId = resume ?? val("--session-id") ?? crypto.randomUUID();
// the prompt is the positional argument when there is one, else stdin
const flagsWithValue = new Set(["--input-format", "--output-format", "--session-id", "--resume", "--setting-sources", "--settings", "--model", "--max-turns", "--effort", "--append-system-prompt", "--json-schema"]);
const positional = argv.find((a, i) => !a.startsWith("-") && !flagsWithValue.has(argv[i - 1] ?? ""));
const stream = val("--input-format") === "stream-json";
const inbox: { uuid: string; text: string }[] = [];
let eof = false, wake = () => {};
if (stream) (async () => {
  let buf = "";
  for await (const c of Bun.stdin.stream()) {
    buf += new TextDecoder().decode(c);
    for (let i; (i = buf.indexOf("\n")) >= 0; buf = buf.slice(i + 1)) {
      const j = JSON.parse(buf.slice(0, i));
      inbox.push({ uuid: j.uuid, text: j.message.content });
      wake();
    }
  }
  eof = true; wake();
})();
const next = async () => { while (!inbox.length && !eof) await new Promise<void>((r) => (wake = r)); return inbox.shift(); };
const first = stream ? await next() : undefined;
const prompt = positional ?? first?.text ?? (await Bun.stdin.text());
const started = Date.now();
const emit = (o: unknown) => format === "stream-json" && process.stdout.write(JSON.stringify(o) + "\n");
const out: unknown[] = [];
const say = (text: string) => { const e = { type: "assistant", message: { id: crypto.randomUUID(), role: "assistant", model: "fake", content: [{ type: "text", text }] }, session_id: sessionId }; out.push(e); emit(e); };
let uuids = first ? [first.uuid] : [];
const result = (isError: boolean, text: string, cost: number) => {
  // Key order copies real claude 2.1.32x, which puts "type" late: parsers must not rely on it being first.
  const r = { duration_ms: Date.now() - started, subtype: "success", type: "result", is_error: isError, duration_api_ms: 1, num_turns: 1, result: text, session_id: sessionId, total_cost_usd: cost, credential_expires_at: Date.now() + 30 * 86400_000, ...(/DEAF/.test(prompt) ? {} : { user_message_uuids: uuids }) };
  if (format === "stream-json") emit(r); else console.log(JSON.stringify(r));
  // after a result real claude reports its input command idle; such lines are not more work
  if (stream) emit({ type: "command_lifecycle", command_uuid: uuids[0], state: "cancelled", idle: true, uuid: crypto.randomUUID(), session_id: sessionId });
  uuids = [];
};
const done = async (isError: boolean, text: string, cost: number, code = 0): Promise<never> => {
  result(isError, text, cost);
  if (stream) for (let m; (m = await next()); ) {
    uuids = [m.uuid];
    emit({ type: "system", subtype: "init", session_id: sessionId, tools: [] });
    say(`working on: ${m.text.slice(0, 60)}`);
    result(false, `fake answer to: ${m.text}`, cost);
    code = 0;
  }
  if (!/HANG/.test(prompt)) process.exit(code);
  setInterval(() => {}, 1e9);
  return undefined as never;   // only the last call hangs in the tests
};

if (existsSync(join(process.env.HOME ?? "/nonexistent", ".fake-claude-nologin"))) await done(true, "Not logged in · Please run /login", 0, 1);

const state = join(tmpdir(), `fake-claude-session-${sessionId}.json`);
if (resume && !existsSync(state)) {
  const msg = `No conversation found with session ID: ${resume}`;
  emit({ duration_ms: 0, subtype: "error_during_execution", type: "result", is_error: true, num_turns: 0, session_id: sessionId, total_cost_usd: 0, errors: [msg], startup_failure_reason: "resume_target_not_found" });
  if (format !== "stream-json") console.log(msg);
  console.error(msg);
  process.exit(1);
}
const prior = existsSync(state) ? JSON.parse(readFileSync(state, "utf8")) : { turns: 0, cost: 0 };
const cost = prior.cost + 0.02;
writeFileSync(state, JSON.stringify({ turns: prior.turns + 1, cost }));

emit({ type: "system", subtype: "init", session_id: sessionId, cwd: process.cwd(), model: val("--model") ?? "fake", tools: [] });
say(`working on: ${prompt.slice(0, 60)}`);

const kw = (name: string) => new RegExp(`${name}(?::(\\d+(?:\\.\\d+)?))?`).exec(prompt);
const br = kw("BRANCH");
if (br) Bun.spawnSync(["git", "checkout", "-qb", `own-${prior.turns + 1}`, `HEAD~${br[1] ?? 0}`]);
if (kw("COMMIT")) {
  const f = `fake-${prior.turns + 1}.txt`;
  await Bun.write(f, `turn ${prior.turns + 1}\n`);
  for (const a of [["add", f], ["-c", "user.name=fake", "-c", "user.email=fake@x", "commit", "-qm", `fake commit ${f}`]]) Bun.spawnSync(["git", ...a]);
}
if (kw("DIRTY")) await Bun.write("dirty.txt", "left behind\n");
if (kw("LEFTOVERS")) {
  await Bun.write("src/new.rs", "fn main() {}\n");
  await Bun.write("target/shop-app/CACHEDIR.TAG", "Signature: 8a477f597d28d172789f06886806bc55\n");
  await Bun.write("target/shop-app/deps/a.rlib", "x");
  await Bun.write("target/other.txt", "x");
  await Bun.write("data/big.bin", "");
  truncateSync("data/big.bin", 51 * 1024 * 1024);
}
// A child in a process group of its own, as Claude Code's Bash tool runs every command; its pid goes to group-child.pid.
if (kw("GROUPCHILD")) {
  const c = Bun.spawn(["/bin/sh", "-c", "exec sleep 300"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
  await Bun.write("group-child.pid", String(c.pid));
}
const bg = kw("BG");
if (bg) {
  // shaped as a Workflow run (measured with claude 2.1.339): task_started before the result, task_progress lines after it
  const task = { task_id: "bg1", tool_use_id: "toolu_wf1", session_id: sessionId };
  // like the real one, task_started carries the whole workflow script in prompt, so it is longer than the agent keeps
  emit({ type: "system", subtype: "task_started", ...task, description: "sleep", task_type: "local_workflow", prompt: "// workflow script\n".repeat(1200) });
  const progress = setInterval(() => emit({ type: "system", subtype: "task_progress", ...task, description: "phase 1", uuid: crypto.randomUUID() }), 300);
  // the notification comes after the result, as a background task's end does, and starts a turn of its own
  setTimeout(() => { clearInterval(progress); emit({ type: "system", subtype: "task_notification", task_id: "bg1", status: "completed", summary: "found ".repeat(2000), session_id: sessionId }); say("background task done"); result(false, "background task done", cost); }, Number(bg[1]) * 1000);
}
if (kw("TASKOPEN")) emit({ type: "system", subtype: "task_started", task_id: "b1", description: "sleep 600", session_id: sessionId });
if (kw("BASHHANG")) {
  const id = "toolu_hang";
  emit({ type: "assistant", message: { id: crypto.randomUUID(), role: "assistant", model: "fake", content: [{ type: "tool_use", id, name: "Bash", input: { command: "until [ -e lock ]; do sleep 0.5; done" } }] }, session_id: sessionId });
  let n = 0;
  setInterval(() => emit({ type: "tool_progress", tool_use_id: `${id}-heartbeat-0`, tool_name: "Bash", parent_tool_use_id: id, elapsed_time_seconds: 30 * ++n, heartbeat: true, session_id: sessionId, uuid: crypto.randomUUID() }), 100);
  for (let m; (m = await next()); ) emit({ type: "command_lifecycle", command_uuid: m.uuid, state: "queued", uuid: crypto.randomUUID(), session_id: sessionId });
  await new Promise(() => {});
}
if (kw("BIGLINE")) say("x".repeat(10 * 1024 * 1024));
const tick = kw("TICK");
if (tick) for (let i = 0; i < Number(tick[1]); i++) { say(`tick ${i}`); await Bun.sleep(100); }
const cmd = /RUN:([^]*)/.exec(prompt);
if (cmd) say(`command exited ${await Bun.spawn(["bash", "-c", cmd[1]], { detached: true, stdio: ["ignore", "ignore", "ignore"] }).exited}`);
if (kw("HOG")) {
  writeFileSync(`/sys/fs/cgroup${readFileSync("/proc/self/cgroup", "utf8").trim().replace("0::", "")}/memory.swap.max`, "0");
  for (const held: Buffer[] = []; held.length < 256; await Bun.sleep(1)) held.push(Buffer.alloc(16 * 1024 * 1024, 1));
}
const sleep = kw("SLEEP");
if (sleep) await Bun.sleep(Number(sleep[1]) * 1000);
for (const m of inbox.splice(0)) { uuids.push(m.uuid); say(`read mid-turn: ${m.text}`); }
if (kw("FAIL")) await done(true, "fake failure", cost, 1);
await done(false, `fake done (turn ${prior.turns + 1})`, cost);
