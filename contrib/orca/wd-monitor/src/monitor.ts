// Polls the coordinator and tells the status bar, the open panels and, for a new problem, the desktop. It only reads.
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { QueueView, Steps } from "../../../../src/shared/types.ts";
import { buildView, newAlerts, type Snapshot, type Told } from "./model.ts";

/** The part of Orca's worker API used here, so that wd's own tests need no Orca. */
export interface OrcaLike {
  log(message: string): void;
  host: { call(method: string, params: any): Promise<unknown> };
  panels: { handle(name: string, fn: (input: any) => Promise<any>): unknown; post(event: string, payload: any): unknown };
  commands: { register(id: string, fn: () => Promise<void>): unknown };
  settings: { get(key: string): Promise<unknown> };
  storage: { get(key: string): Promise<unknown>; set(key: string, value: any): Promise<unknown> };
}

const EVERY_MS = 15_000;   // how often an agent reports to the coordinator

async function get(path: string): Promise<any> {
  // Read at every call, so a new token or address needs no restart.
  const cfg = JSON.parse(readFileSync(process.env.WD_CLIENT_CONFIG || join(homedir(), ".config/wd/client.json"), "utf8"));
  const res = await fetch(String(cfg.url).replace(/\/$/, "") + path, { headers: { authorization: `Bearer ${cfg.token}` }, redirect: "error", signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw Error(`the coordinator answered ${res.status}`);
  return res.json();
}

// Orca has no host call that opens a panel, but its CLI does.
// shortcut: the key of a plugin loaded from a folder; look it up in `orca plugin list` if this is ever published.
async function showPanel(): Promise<void> {
  const inApp = ((process as { resourcesPath?: string }).resourcesPath ?? "/Applications/Orca.app/Contents/Resources") + "/bin/orca";
  await promisify(execFile)(existsSync(inApp) ? inApp : "orca", ["plugin", "open", "local.wd-monitor", "--panel", "wd"], { timeout: 10_000 });
}

export function start(orca: OrcaLike, everyMs = EVERY_MS): () => void {
  let last: Snapshot = { view: null, error: null }, busy: Promise<void> | null = null;

  const poll = async () => {
    try {
      const q: QueueView = await get("/queue"), num = async (k: string, d: number) => Number((await orca.settings.get(k)) ?? d);
      const view = buildView(q, { quietMinutes: await num("quietMinutes", 30), diskPercent: await num("diskPercent", 10) }, Date.now());
      last = { view, error: null };
      const before = ((await orca.storage.get("told")) ?? {}) as Told, { fresh, told } = newAlerts(view.alerts, before, view.at);
      // Saved first and also with notifications off: a repeat, or a burst when they are turned on, is worse than a miss.
      if (JSON.stringify(told) !== JSON.stringify(before)) await orca.storage.set("told", told);
      if (fresh.length && (await orca.settings.get("notify")) !== false) {
        const say = fresh.length > 3 ? [{ title: `wd: ${fresh.length} things need you`, body: fresh.map((a) => a.title).join("; ") }] : fresh;
        for (const a of say)
          await orca.host.call("notifications.show", { title: a.title.slice(0, 120), body: a.body.slice(0, 240) })
            .catch((e) => orca.log(`notification not shown: ${(e as Error).message}`));
      }
    } catch (e) { last = { view: last.view, error: `Cannot read wd: ${(e as Error).message}` }; }
    orca.panels.post("snapshot", last);
    const s = last.error ? { text: "wd unreachable", tone: "warning", tooltip: last.error.slice(0, 256) } : last.view!.status;
    await orca.host.call("statusBar.update", { id: "wd", ...s }).catch(() => {});
  };
  const tick = () => (busy ??= poll().finally(() => { busy = null; }));

  orca.panels.handle("snapshot", async () => { if (!last.view) await tick(); return last; });
  orca.panels.handle("steps", async ({ id }: { id: string }) => ((await get(`/threads/${encodeURIComponent(id)}/steps?n=12`)) as Steps).steps);
  orca.commands.register("wd.show", showPanel);
  void tick();
  const timer = setInterval(() => void tick(), everyMs);
  return () => clearInterval(timer);
}
