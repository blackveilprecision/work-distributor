import { expect, test } from "bun:test";
import { inbox, mayBeSent, parseChats, watch, type Chat } from "../contrib/orca/wake";

test("only chats are told, and only when their turn has ended", () => {
  const agent = (orcaSessionId: string | undefined, kind: string, state: string, mainAgentState = state) => ({ orcaSessionId, kind, state, mainAgentState });
  expect(parseChats({ ok: true, result: { agents: [agent("a", "chat", "done"), agent("b", "chat", "working"),
    agent("c", "chat", "waiting"), agent("d", "terminal", "done"), agent(undefined, "chat", "done"),
    agent("e", "chat", "working", "done"), agent("f", "chat", "blocked", "done")] } }))
    .toEqual([{ id: "a", idle: true }, { id: "b", idle: false }, { id: "c", idle: false },
      { id: "e", idle: true }, { id: "f", idle: false }]);
  expect(() => parseChats({ ok: false, error: { message: "not running" } })).toThrow("not running");
});

test("a message is repeated only when Orca says it had no effect", () => {
  expect(mayBeSent({ ok: true })).toBe(true);
  expect(mayBeSent({ ok: false, error: { data: { effectsApplied: false } } })).toBe(false);
  expect(mayBeSent({ ok: false, error: { message: "timeout" } })).toBe(true);
});

test("tells an idle chat once per report, in its own inbox, and drops closed chats", async () => {
  const pending: Record<string, { id: number; createdAt: number; message: string }[]> = {};
  const streams = new Map<string, ReadableStreamDefaultController>();
  const caller = (r: Request) => new URL(r.url).searchParams.get("caller")!;
  const coord = Bun.serve({ port: 0, idleTimeout: 0, fetch(r) {
    const c = caller(r);
    if (new URL(r.url).pathname === "/reports") return Response.json(pending[c] ?? []);
    return new Response(new ReadableStream({
      start(ctl) { streams.set(c, ctl); ctl.enqueue(": hi\n\n"); }, cancel() { streams.delete(c); } }), { headers: { "content-type": "text/event-stream" } });
  } });
  const add = (id: string, n: number) => {
    (pending[inbox(id)] ??= []).push({ id: n, createdAt: n, message: "private" });
    streams.get(inbox(id))?.enqueue("data: {}\n\n");
  };
  let chats: Chat[] = [{ id: "a", idle: true }, { id: "b", idle: false }];
  const sent: [string, string][] = [];
  const results: (boolean | Error)[] = [];
  const ctl = new AbortController();
  const until = async (ok: () => boolean) => { for (let i = 0; i < 300 && !ok(); i++) await Bun.sleep(10); expect(ok()).toBe(true); };
  const done = watch({ url: `http://127.0.0.1:${coord.port}`, token: "t", caller: "x" }, ctl.signal, {
    chats: () => chats,
    send(id, text) { sent.push([id, text]); const r = results.shift() ?? true; if (r instanceof Error) throw r; return r; },
  }, 10);
  try {
    await until(() => streams.size === 2);
    results.push(false);          // refused with no effect: sent again
    add("a", 7); add("b", 8);
    await until(() => sent.length === 2);
    await Bun.sleep(100);
    expect(sent.map((s) => s[0])).toEqual(["a", "a"]);
    expect(sent[1]![1]).toContain("reports 7 are pending");
    expect(sent[1]![1]).toContain("--caller orca-a");
    expect(sent[1]![1]).not.toContain("private");

    add("b", 9);
    chats = [{ id: "a", idle: true }, { id: "b", idle: true }];
    await until(() => sent.length === 3);
    expect(sent[2]![0]).toBe("b");
    expect(sent[2]![1]).toContain("8, 9");

    results.push(new Error("lost reply"));   // outcome unknown: not repeated
    add("a", 10);
    await until(() => sent.length === 4);
    await Bun.sleep(100);
    expect(sent).toHaveLength(4);

    chats = [{ id: "a", idle: true }];
    await until(() => !streams.has("orca-b"));
  } finally { ctl.abort(); await done; coord.stop(true); }
});
