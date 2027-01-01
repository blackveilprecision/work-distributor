// Optional client on the Orca machine: tells idle Orca chats about reports in their inbox, orca-<Orca session id>.
import { call, loadCfg, qs, type Cfg } from "../../src/cli/client";
import type { Report } from "../../src/shared/types";

export interface Chat { id: string; idle: boolean }
export interface Orca {
  chats(): Chat[] | Promise<Chat[]>;
  /** False when Orca says the message was not taken, so it can be sent again. */
  send(id: string, text: string): boolean | Promise<boolean>;
}

export const inbox = (id: string) => `orca-${id}`;

function orca(args: string[]) {
  const p = Bun.spawnSync(["orca", ...args, "--json"], { stdin: "ignore", stderr: "ignore", timeout: 15000 });
  try { return JSON.parse(p.stdout.toString()); }
  catch { throw Error(`orca ${args[0]} ${args[1]}: no answer (exit ${p.exitCode})`); }
}

// Terminal agents are left out: `orca agent send` only reaches chats. A chat whose turn has ended but which still has a
// background task is state "working" with mainAgentState "done"; "blocked" and "waiting" need the user first.
export function parseChats(r: any): Chat[] {
  if (!r.ok) throw Error(`orca agent list: ${r.error?.message}`);
  return r.result.agents.filter((a: any) => a.kind === "chat" && a.orcaSessionId)
    .map((a: any) => ({ id: a.orcaSessionId, idle: (a.mainAgentState ?? a.state) === "done" && (a.state === "done" || a.state === "working") }));
}

// Without an explicit "no effect" the chat may have the message, and repeating it would start another turn.
export const mayBeSent = (r: any) => r.ok === true || r.error?.data?.effectsApplied !== false;

const cli: Orca = {
  chats: () => parseChats(orca(["agent", "list"])),
  send(id, text) {
    const r = orca(["agent", "send", `orca_session_id:${id}`, text]);
    if (!r.ok) console.error(`orca agent send ${id}: ${r.error?.message}`);
    return mayBeSent(r);
  },
};

export const notice = (caller: string, ids: number[]) =>
  `WD reports ${ids.join(", ")} are pending. Read them with: wd reports --caller ${caller}. ` +
  `After handling each one, run: wd ack --caller ${caller} ID. Respect existing holds and approvals.`;

export async function watch(cfg: Cfg, signal: AbortSignal, app: Orca = cli, tickMs = 5000) {
  const open = new Map<string, { ctl: AbortController; dirty: boolean }>();
  const told = new Set<string>();
  let problem = "";
  const log = (e: unknown) => {
    const m = (e as Error).message;
    if (m !== problem) console.error(problem = m);
  };

  // The stream also makes the coordinator count the inbox as listened to, so `wd submit` does not warn.
  const listen = async (id: string, box: { ctl: AbortController; dirty: boolean }) => {
    while (!box.ctl.signal.aborted) {
      try {
        const res = await fetch(cfg.url + "/reports/stream" + qs({ caller: inbox(id) }), {
          headers: { authorization: `Bearer ${cfg.token}`, accept: "text/event-stream" }, redirect: "error", signal: box.ctl.signal });
        if (!res.ok || !res.body) throw Error(`report stream: ${res.status}`);
        for await (const _ of res.body) box.dirty = true;   // any data, keepalives too: the inbox itself is read below
      } catch (e) { if (!box.ctl.signal.aborted) log(e); }
      if (!box.ctl.signal.aborted) await Bun.sleep(tickMs);
    }
  };

  while (!signal.aborted) {
    try {
      const chats = await app.chats();
      for (const [id, box] of open) if (!chats.some((c) => c.id === id)) { box.ctl.abort(); open.delete(id); }
      for (const { id, idle } of chats) {
        let box = open.get(id);
        if (!box) { open.set(id, box = { ctl: new AbortController(), dirty: false }); void listen(id, box); }
        if (!idle || !box.dirty) continue;
        box.dirty = false;
        try {
          const key = (r: Report) => `${r.id}:${r.createdAt}`;
          const fresh = ((await call(cfg, "GET", "/reports" + qs({ caller: inbox(id) }))) as Report[]).filter((r) => !told.has(key(r)));
          if (!fresh.length) continue;
          const ids = fresh.map((r) => r.id);
          for (const r of fresh) told.add(key(r));   // before the send: if it throws, the chat may have the message
          if (await app.send(id, notice(inbox(id), ids))) console.log(`${inbox(id)}: told of ${ids.join(", ")}`);
          else { for (const r of fresh) told.delete(key(r)); box.dirty = true; }
        } catch (e) { box.dirty = true; log(e); }
      }
    } catch (e) { log(e); }
    await Bun.sleep(tickMs);
  }
  for (const box of open.values()) box.ctl.abort();
}

if (import.meta.main) await watch(loadCfg(), new AbortController().signal);
