import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { checkDelivery, deliver, idle, inbox, receipts, readThread } from "../contrib/t3/wake";
import type { Report } from "../src/shared/types";

const thread = "thread:example";
const view = { threadId: thread, status: "completed", activeRunId: null, latestRunId: "run1", title: "Coordinator",
  archived: false, settled: false, snoozed: false, pendingRequestCount: 0 };
const report = { id: 7, createdAt: 123, thread: "abcd1234", caller: inbox(thread), kind: "final", state: "done", message: "private", tag: "private" } as Report;

test("only the exact completed recipient with no holds or approvals", () => {
  expect(idle(view, thread)).toBe(true);
  for (const patch of [{status:"running"}, {status:"waiting"}, {status:"interrupted"}, {threadId:"other"},
    {pendingRequestCount:1}, {pendingRequestCount:undefined}, {pendingQuestionRequestIds:["q"]}, {archived:true},
    {settled:true}, {snoozed:true}, {activeRunId:"new"}, {title:"RETIRED coordinator"}, {title:"HELD"}, {title:"on hold"}, {title:"on_hold"}])
    expect(idle({...view, ...patch}, thread)).toBe(false);
});

test("concurrent delivery, reconnect, failed jobs, acknowledgment and recipient changes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wake-"));
  try {
    const messages: string[] = [];
    const send = (s: string) => { messages.push(s); };
    const pending = async () => [report, {...report, id:8, state:"failed" as const},
      {...report, id:9, caller:inbox("thread:other")}, {...expiry, id:10, kind:"turn" as const, state:"queued" as const, reason:"queued 15 min: busy"}];
    const run = () => deliver(thread, dir, pending, () => view, send);
    writeFileSync(join(dir, "hold"), "");
    await run();
    rmSync(join(dir, "hold"));
    let reads = 0;
    await deliver(thread, dir, async () => ++reads === 1 ? [report] : [], () => view, send);
    await deliver(thread, dir, pending, () => ({...view, latestRunId: String(++reads)}), send);
    expect(messages).toHaveLength(0);
    await Promise.all([run(), run()]);
    await run();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("7, 8 are pending");
    expect(messages[0]).not.toContain("private");
    const more = async () => [{...report,id:11}];
    await deliver(thread, dir, more, () => view, send);
    expect(messages).toHaveLength(1);
    const retry = () => deliver(thread, dir, more, () => ({...view, latestRunId:"run2"}),
      s => { send(s); throw Error("lost reply"); });
    await retry();
    await retry();
    expect(messages).toHaveLength(2);
    expect(receipts(dir).path).toBeNull();
    await deliver(thread, dir, more, () => ({...view, latestRunId:"run3"}), send);
    expect(messages).toHaveLength(2);
    rmSync(join(dir,"batch-2")); // operator confirmed the attempted send was never accepted
    await deliver(thread, dir, async () => [{...report,createdAt:456}], () => ({...view, latestRunId:"run4"}), send);
    expect(messages).toHaveLength(3);
  } finally { rmSync(dir, {recursive:true, force:true}); }
});

test("separate processes can only claim one batch for a completed run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wake-"));
  try {
    const launch = (id: number) => Bun.spawn([process.execPath, "-e", `
      import { deliver } from "./contrib/t3/wake.ts";
      await deliver(${JSON.stringify(thread)}, ${JSON.stringify(dir)},
        async () => [${JSON.stringify({...report, id})}], () => (${JSON.stringify(view)}),
        () => console.log("delivered"));
    `], {cwd: join(import.meta.dir, ".."), stdout: "pipe"});
    const children = [launch(7), launch(8)];
    expect(await Promise.all(children.map(p => p.exited))).toEqual([0, 0]);
    const output = await Promise.all(children.map(p => new Response(p.stdout).text()));
    expect(output.filter(s => s.includes("delivered"))).toHaveLength(1);
    const sent: string[] = [];
    await deliver(thread, dir, async () => [report, {...report,id:8}],
      () => ({...view,latestRunId:"next"}), s => { sent.push(s); });
    expect(sent).toHaveLength(1);
    expect(receipts(dir).seen.size).toBe(2);
  } finally { rmSync(dir, {recursive:true, force:true}); }
});

test("different stale run views cannot claim the same completion", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wake-"));
  try {
    const sent: string[] = [];
    const run = (latestRunId: string) => deliver(thread, dir, async () => [report],
      () => ({...view, latestRunId}), text => { sent.push(text); });
    await Promise.all([run("old"), run("new")]);
    expect(sent).toHaveLength(1);
  } finally { rmSync(dir, {recursive:true, force:true}); }
});

test("only distinct awaited watches on linked PRs permit a waiting recipient", async () => {
  const pr = { host: "github.com", repository: "acme/shop", number: 42, watching: true };
  const task = { kind: "monitor", awaited: true, taskId: "pull-request-watch:github.com/acme/shop#42" };
  const detail = { ...view, status: "waiting", projectId: "project", updatedAt: "now", pullRequests: [pr] };
  const row = { threadId: thread, status: "waiting", projectId: "project", latestRunId: "run1", updatedAt: "now",
    settled: false, snoozed: false, blockedOnThreadWait: false, waitingForInput: false, pendingBackgroundTasks: [task] };
  const read = (patch = {}, change = {}) => readThread(thread, args =>
    args[0] === "show" ? {thread: {...detail,...change}} : [{...row,...patch}]);
  expect(idle(await read(), thread)).toBe(true);
  for (const patch of [{status:"queued"}, {threadId:"other"}, {projectId:"other"}, {updatedAt:"later"},
    {latestRunId:"other"}, {waitingForInput:true}, {blockedOnThreadWait:true}, {pendingBackgroundTasks:[]},
    ...[{...task,awaited:false}, {...task,kind:"subagent"}, {...task,taskId:"other"}]
      .map(t => ({pendingBackgroundTasks:[t]})), {pendingBackgroundTasks:[task,task]}])
    expect(idle(await read(patch), thread)).toBe(false);
  for (const change of [{activeRunId:"busy"}, {pendingRequestCount:1}, {queuedMessageCount:1}, {pendingQuestionRequestIds:["q"]},
    {title:"HELD"}, {archived:true}, {pullRequests:[{...pr,watching:false}]}])
    expect(idle(await read({},change), thread)).toBe(false);
  const other = { ...pr, repository: "acme/tools" };
  const second = { ...task, taskId: "pull-request-watch:github.com/acme/tools#42" };
  const pair = (patch = {}, change = {}) => read({pendingBackgroundTasks:[task,second], ...patch},
    {pullRequests:[pr,other], ...change});
  expect(idle(await pair(), thread)).toBe(true);
  for (const extra of [{...second,kind:"subagent"}, {...second,awaited:false}, {...second,taskId:"unknown"}, {...task}])
    expect(idle(await pair({pendingBackgroundTasks:[task,extra]}), thread)).toBe(false);
  expect(idle(await pair({}, {pullRequests:[pr,{...other,watching:false}]}), thread)).toBe(false);
  expect(idle(await pair({waitingForInput:true}), thread)).toBe(false);
  const dir = mkdtempSync(join(tmpdir(), "monitor-"));
  try {
    const messages: string[] = [];
    const run = (show: () => Promise<Record<string, unknown>>) =>
      deliver(thread, dir, async () => [report], show, s => { messages.push(s); });
    let calls = 0;
    await run(() => pair({}, {pendingRequestCount:calls++}));
    expect(messages).toHaveLength(0);
    await run(() => pair());
    await run(() => pair());
    expect(messages).toHaveLength(1);
    expect(pr.watching && other.watching).toBe(true);
  } finally { rmSync(dir, {recursive:true, force:true}); }
});

const expiry: Report = { ...report, kind: "final", state: "done", reason: "ttl", message: null, isError: false,
  branch: "wd/example", head: null, host: "worker-a", pushed: false, truncated: false, turnCostUsd: 0, turnSeconds: 0 };

test("expiry waits without claiming a receipt, then accompanies an undelivered turn", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wake-"));
  try {
    const messages: string[] = [];
    const send = (s: string) => { messages.push(s); };
    const turn: Report = {...report, id:6, kind:"turn", state:"idle"};
    const pending: Report[] = [expiry, {...expiry, id:8}];
    await deliver(thread, dir, async () => pending, () => view, send);
    pending.push({...expiry, id:9, kind:"turn", state:"running", reason:"host-asleep"});
    let reads = 0;
    await deliver(thread, dir, async () => ++reads === 1 ? [turn, ...pending] : pending, () => view, send);
    expect(messages).toHaveLength(0);
    expect(receipts(dir).seen.size).toBe(0);
    await deliver(thread, dir, async () => [turn, ...pending], () => view, send);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("6, 7, 8 are pending");
    expect(receipts(dir).seen.size).toBe(3);
  } finally { rmSync(dir, {recursive:true, force:true}); }
});

test("failure states, errors, results and unfamiliar reports still notify", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wake-"));
  try {
    const messages: string[] = [];
    let id = 0;
    for (const patch of [{state:"failed"}, {state:"stalled"}, {state:"lost"}, {state:"cancelled"},
      {isError:true}, {message:"result"}, {reason:null}, {isError:undefined}, {kind:"unknown"},
      {kind:"turn", state:"queued", reason:"unknown"}, {kind:"turn", state:"running", reason:"host-asleep", isError:true},
      {kind:"turn", state:"queued", reason:"queued 15 min: busy", message:"work"}, {truncated:true}, {extra:"result"}]) {
      const row = {...expiry, ...patch, id:++id} as Report;
      await deliver(thread, dir, async () => [row], () => ({...view, latestRunId:String(id)}), s => messages.push(s));
      expect(messages).toHaveLength(id);
    }
  } finally { rmSync(dir, {recursive:true, force:true}); }
});

test("a failed state read stays subscribed, redacts details and retries only once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "retry-"));
  const messages: string[] = [], logs: string[] = [];
  const original = console.error;
  try {
    console.error = (...args) => { logs.push(args.join(" ")); };
    let reads = 0;
    const check = () => deliver(thread, dir, async () => [report], async () => {
      if (++reads === 2) throw Error("private");
      return view;
    }, async text => { messages.push(text); });
    await checkDelivery(check);
    expect(receipts(dir).seen.size).toBe(0);
    expect(logs.join(" ")).not.toContain("private");
    expect(logs.join(" ")).toContain("keepalive");
    await checkDelivery(check);
    await checkDelivery(check);
    expect(messages).toHaveLength(1);
    expect(receipts(dir).seen.size).toBe(1);
  } finally { console.error = original; rmSync(dir, {recursive:true, force:true}); }
});
