import { configPath, expand, loadConfig } from "./config";
import { Db } from "./db";
import { Reports } from "./reports";
import { httpAgent, Scheduler } from "./scheduler";
import { startApi } from "./api";
import { backup, BACKUP_MS } from "./backup";

// wd coord [--config file]
export async function coordMain(args: string[]): Promise<void> {
  const at = args.indexOf("--config");
  const file = at >= 0 ? args[at + 1] : configPath(), cfg = loadConfig(file);
  const db = new Db(cfg.db);
  const reports = new Reports(db);
  const sched: Scheduler = new Scheduler(db, cfg, httpAgent((n) => sched.hostCfg(n)), reports);
  const server = startApi(sched, reports);
  console.log(`wd-coord listening on ${server.hostname}:${server.port}, db ${cfg.db}`);
  setInterval(() => void sched.tick(), cfg.tickMs);
  // On its own timer: a round can wait minutes for an unreachable host.
  const copy = () => void backup(sched, expand(file));
  copy(); setInterval(copy, BACKUP_MS);
  await new Promise<void>(() => {});   // serve until killed
}
