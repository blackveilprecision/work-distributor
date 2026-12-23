// `wd usage` (GET /usage): spans where queued threads waited while no turn, or fewer turns, ran, and why. Read-only,
// from the coordinator's own records: turns (what ran), threads (what waited: from submit to its first turn), rate-limit
// reports (account holds) and the once-a-minute samples of why hosts did not take the first waiting thread (Scheduler.sample).
import type { UsageSpan, UsageView } from "../shared/types";
import type { Db } from "./db";

export const SAMPLE_MS = 60_000;
const CATS: [RegExp, string][] = [
  [/^usage-limit hold/, "account hold"], [/^(lost|asleep|refused|closed)\b/, "host $1"], [/^draining/, "host draining"],
  [/^reserved for/, "host reserved"], [/^project paused/, "project paused"], [/^off /, "host off-window"], [/^disk /, "floor: disk"], [/^memory /, "floor: memory"],
  [/^(cpu |load |\d+ paused)/, "floor: cpu"],
];
// A fit() reason as a usage category.
export function category(why: string): string {
  for (const [re, c] of CATS) { const m = re.exec(why); if (m) return c.replace("$1", m[1] ?? ""); }
  return "other";
}

export function usage(db: Db, since: number, until: number, expected: string[]): UsageView {
  // +1/-1 at each start and end of a running turn (r) and of a queued thread's wait (q).
  const ev: { at: number; r: number; q: number }[] = [];
  for (const u of db.all<{ s: number; e: number }>("SELECT started s, COALESCE(ended, ?) e FROM turns WHERE started<? AND COALESCE(ended, ?)>?", until, until, until, since))
    ev.push({ at: u.s, r: 1, q: 0 }, { at: u.e, r: -1, q: 0 });
  for (const w of db.all<{ s: number; e: number }>(
    `SELECT created s, COALESCE((SELECT MIN(started) FROM turns WHERE thread=t.id), final_at, ?) e FROM threads t WHERE created<?`, until, until))
    if (w.e > since) ev.push({ at: w.s, r: 0, q: 1 }, { at: w.e, r: 0, q: -1 });
  // Holds as the rate-limit reports gave them: from the report until the reset. A `wd hold --clear` is not recorded.
  const holds = db.all<{ created: number; body: string }>(`SELECT created, body FROM reports WHERE created<? AND body LIKE '%"reason":"rate-limit: %'`, until)
    .flatMap((r) => {
      const m = /rate-limit: (?:account (\S+)|session-billed starts with the host's login) held until (\S+)/.exec(JSON.parse(r.body).reason ?? "");
      return m ? [{ name: m[1] ?? "host login", from: r.created, to: Date.parse(m[2]) }] : [];
    }).filter((h) => h.to > since);
  const samples = db.all<{ at: number; why: string | null }>("SELECT at, why FROM usage WHERE at>? AND at<? ORDER BY at", since - 2 * SAMPLE_MS, until);
  const recordedFrom = db.get<{ at: number | null }>("SELECT MIN(at) at FROM usage")!.at;
  const cuts = [...new Set([since, until, ...ev.map((e) => e.at), ...holds.flatMap((h) => [h.from, h.to]), ...samples.map((x) => x.at)])]
    .filter((x) => x >= since && x <= until).sort((a, b) => a - b);
  ev.sort((a, b) => a.at - b.at);
  const want = expected.length ? expected : ["host login"];
  const spans: UsageSpan[] = [], totals: Record<string, number> = {};
  let r = 0, q = 0, i = 0, j = -1;
  for (let k = 0; k + 1 < cuts.length; k++) {
    const a = cuts[k], b = cuts[k + 1];
    for (; i < ev.length && ev[i].at <= a; i++) { r += ev[i].r; q += ev[i].q; }
    while (j + 1 < samples.length && samples[j + 1].at <= a) j++;
    const sample = j >= 0 && a - samples[j].at < 2 * SAMPLE_MS ? samples[j] : null;   // none: before recording began, or the coordinator was down
    const held = [...new Set(holds.filter((h) => h.from <= a && a < h.to).map((h) => h.name))].sort();
    let reasons: string[];
    if (!q) { if (r) continue; reasons = ["no ready work"]; }
    else if (sample) {
      reasons = [...new Set(Object.values(JSON.parse(sample.why ?? "{}") as Record<string, string>))].sort();
      if (!reasons.length) { if (r) continue; reasons = ["other"]; }
    } else {
      if (r) continue;   // without a sample, fewer turns than the hosts could run cannot be told from a full fleet
      reasons = [want.every((x) => held.includes(x)) ? "account hold" : "unknown"];
    }
    const kind = r ? "reduced" : "zero", last = spans.at(-1);
    for (const x of reasons) totals[x] = (totals[x] ?? 0) + (b - a) / 1000;
    if (last && last.to === a && last.kind === kind && last.reasons.join() === reasons.join())
      Object.assign(last, { to: b, queued: Math.max(last.queued, q), running: Math.max(last.running, r), holds: [...new Set([...last.holds, ...held])].sort() });
    else spans.push({ from: a, to: b, kind, queued: q, running: r, reasons, holds: held });
  }
  for (const x of Object.keys(totals)) totals[x] = Math.round(totals[x]);
  const lostSec = Math.round(spans.filter((s) => s.reasons[0] !== "no ready work").reduce((n, s) => n + (s.to - s.from) / 1000, 0));
  const notes = ["Ready work is queued threads (submit to first turn); follow-ups waiting for a turn are not counted.",
    "A span with several reasons counts toward each total; lostSec counts it once and leaves out \"no ready work\".",
    "Account holds come from rate-limit reports; a hold ended early with `wd hold --clear` is not recorded."];
  if (recordedFrom === null || recordedFrom > since)
    notes.push(`Host reasons are sampled from ${recordedFrom ? new Date(recordedFrom).toISOString() : "the next coordinator tick"}: before that only spans with no turn running are listed, as "account hold" when every account was held, else "unknown".`);
  return { since, until, recordedFrom, spans, totals, lostSec, notes };
}
