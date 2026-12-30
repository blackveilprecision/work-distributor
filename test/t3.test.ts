import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { deliver, idle, inbox, receipts } from "../contrib/t3/wake";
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
      {...report, id:9, caller:inbox("thread:other")}, {...report, id:10, kind:"turn" as const, state:"queued" as const}];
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
