// The coordinator's database and settings, copied to another host every five minutes (`backupHost` in coord.json), so
// that losing this machine does not lose what was submitted. docs/how-it-works.md has the steps to start there.
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Db } from "./db";
import type { Scheduler } from "./scheduler";

export const BACKUP_MS = 5 * 60_000;

// Everything but the events of turns that are over (a running thread's last turn may still be read, also while it is
// being cancelled). They only show what a turn did, and are nearly all of the file: the
// whole of it would take minutes on a slow link. A new file in one transaction, so it is consistent.
export function copyDb(db: Db, path: string): void {
  const to = new Db(path);
  const tables = to.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
    .map(({ name }) => [name, to.all<{ name: string }>(`PRAGMA table_info(${name})`).map((c) => `"${c.name}"`).join(",")]);
  to.raw.exec("PRAGMA journal_mode=DELETE");   // one file, no WAL beside it
  to.raw.close();
  db.raw.run("ATTACH ? AS copy", [path]);
  try {
    db.tx(() => {
      for (const [name, cols] of tables) db.raw.run(`INSERT INTO copy.${name}(${cols}) SELECT ${cols} FROM main.${name}` +
        (name === "events" ? " AS e WHERE EXISTS (SELECT 1 FROM main.threads t WHERE t.id=e.thread AND t.turns=e.turn AND t.state='running')" : ""));
      // Agents know a message by its id and callers a report by its, so a used one must not come again. The copy cannot know
      // the ids given after it was made, so a coordinator started from it goes on far beyond them.
      db.raw.run("DELETE FROM copy.sqlite_sequence");
      db.raw.run("INSERT INTO copy.sqlite_sequence SELECT name, IFNULL(seq,0)+1000000 FROM main.sqlite_master LEFT JOIN main.sqlite_sequence USING(name) WHERE sql LIKE '%AUTOINCREMENT%'");
    });
  } finally { db.raw.run("DETACH copy"); }
}

export async function backup(s: Scheduler, config: string): Promise<void> {
  const host = s.cfg.backupHost, dir = `${s.cfg.db}.copy`, copy = join(dir, "wd.sqlite");
  if (!host) return;
  try {
    const h = s.hostCfg(host);
    if (!h) throw new Error("no such host");
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { mode: 0o700 });   // the copy holds tokens
    // Give the large upload the unused time of the small one, with room before the next round.
    const signal = AbortSignal.timeout(BACKUP_MS - 30_000);
    copyDb(s.db, copy);
    for (const [name, file] of [["wd.sqlite", copy], ["coord.json", config]]) {
      const r = await fetch(`${h.url}/backup/${name}`, { method: "POST", headers: { authorization: `Bearer ${h.token}` }, body: Bun.file(file), signal });
      if (!r.ok) throw new Error(`agent ${r.status}: ${(await r.text()).slice(0, 200)}`);
    }
    s.db.setMeta("backup", String(s.now()));
    s.backupError = null;
  } catch (e) {
    s.backupError = (e as Error).message;
    console.error(`database copy to ${host} failed:`, s.backupError);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
