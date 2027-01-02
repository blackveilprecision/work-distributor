// What the panel, the status bar and the alerts say, worked out from one GET /queue. Pure: no Orca, no network.
import type { QueueView, Schedule } from "../../../../src/shared/types.ts";

export interface Options { quietMinutes: number; diskPercent: number }
export type Tone = "danger" | "warning" | "info";
/** notify: worth a desktop notification. inPlace: the panel shows it on its host or thread, so not again above them. key: the same problem has the same key at every poll. */
export interface Alert { key: string; tone: Tone; title: string; body: string; notify: boolean; inPlace: boolean }
/** Megabytes; null: not known, which is not 0. charged: what wd keeps for it, used or not. */
export interface ThreadMemory { used: number | null; charged: number | null; cap: number | null; peak: number | null }
export interface Running { id: string; name: string; repo: string; runner: string; state: string; memory: ThreadMemory; caller: string; startedAt: number; stepAt: number; step: string; paused: boolean; quiet: boolean }
export interface Waiting { id: string; name: string; repo: string; runner: string; since: number; followUp: boolean; short: string; reasons: string[]; stuck: boolean; text: string }
/** Megabytes, all the coordinator's own numbers; null: not known. unused: reserved for running turns and not used yet. left: below 0 when the host is over. */
export interface HostMemory { total: number; used: number; wdUsed: number | null; charged: number | null; unused: number | null; reserve: number | null; growth: number | null; left: number | null }
/** note: what the panel says under the name; reason: only in the detail. brief: nothing to show but that it is away. */
export interface Host {
  note: string; brief: boolean;
  live: boolean; seenAt: number | null; memory: HostMemory | null; threads: Running[];
  name: string; tone: "ok" | "off" | "warning" | "danger"; state: string; reason: string; running: number; paused: number;
  cores: number; requested: number; diskFreePct: number; diskFreeGb: number | null; diskTone: "ok" | "warning" | "danger"; idle: number; checksFail: string[];
}
export interface Account { name: string; heldUntil: number | null; ok: string[]; problems: string[] }
export interface Idle { host: string; count: number; oldest: number }
export interface View {
  at: number; alerts: Alert[]; running: number; waiting: Waiting[]; moreWaiting: number; hosts: Host[]; accounts: Account[]; idle: Idle[]; idleTotal: number;
  status: { text: string; tone: "neutral" | "warning" | "danger"; tooltip: string };
}
/** view is the last good one; error says why there is no newer one. */
export interface Snapshot { view: View | null; error: string | null }

const MIN = 60_000, SHOWN = 50, OFF_GRACE_MIN = 15, STUCK_MS = 5 * MIN;
// The coordinator's BUSY: reasons that clear as turns end. test/wd-monitor.test.ts keeps the two the same.
export const BUSY = /^(full \d|memory |cpu |load [\d.]+ > |\d+ paused turns? resume|waiting for a heartbeat|held for |doctor not run yet$|frozen$|project paused$)/;
const LATER = /^(usage-limit hold|off )/;   // ends at a time wd knows

export const clock = (ms: number, now = Date.now()) => {
  const d = new Date(ms), time = d.toLocaleTimeString("en-US", { hour: "numeric", ...(d.getMinutes() ? { minute: "2-digit" } : {}) }).replace(/\s/g, "").toLowerCase();
  return d.toDateString() === new Date(now).toDateString() ? time : `${d.toLocaleDateString("en-US", { weekday: "short" })} ${time}`;
};
export const ago = (ms: number, now = Date.now()) => {
  const m = Math.max(0, Math.floor((now - ms) / MIN));
  return m < 1 ? "<1m" : m < 60 ? `${m}m` : m < 2880 ? `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ""}` : `${Math.floor(m / 1440)}d`;
};
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
const localTimes = (s: string, now: number) => s.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, (t) => clock(Date.parse(t), now));
/** 0.8 GB, 12 GB; a dash when not known. */
export const gb = (mb: number | null) => (mb === null ? "–" : `${Math.abs(mb) < 9950 ? +(mb / 1024).toFixed(1) : Math.round(mb / 1024)} GB`);
/** The line under a memory bar: one "GB" for all of it, nothing for a zero reservation, and unknown said as such. */
export function memoryLine(m: HostMemory): string[] {
  const n = (mb: number) => gb(mb).replace(" GB", ""), used = `${n(m.used)} of ${gb(m.total)} used`;
  if (m.unused === null && m.left === null) return [used, "rest unknown"];
  return [used, m.unused === null ? "unknown reserved" : m.unused ? `+${n(m.unused)} reserved` : "", m.left === null ? "unknown left" : m.left < 0 ? `${n(-m.left)} over` : `${n(m.left)} left`].filter(Boolean);
}
/** 3 / 8.3 GB: what a thread uses and what is reserved for it. */
export const usedOf = ({ used, charged }: ThreadMemory) =>
  used === null && charged === null ? "memory unknown" : `${used === null ? "?" : gb(used).replace(" GB", "")} / ${charged === null ? "? GB" : gb(charged)}`;
const repoName = (r: string) => r.split("/").pop()!;

/** Whether the host is in its daily off-window, or so soon after it that it may still be starting. */
export function isOff(s: Schedule | null, now: number): boolean {
  if (!s) return false;
  const mins = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  const [h, m] = new Intl.DateTimeFormat("en-GB", { timeZone: s.tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(now).split(":").map(Number);
  const [from, to] = s.off.split("-").map(mins), day = 1440;
  return (h! * 60 + m! - from! + day) % day < (to! - from! + day) % day + OFF_GRACE_MIN;
}

/** "a: why; b: why" by host. A reason may hold "; " itself, so only a known host's name starts a new one. */
export function splitReasons(waiting: string, hosts: string[]): { host: string; why: string }[] {
  const out: { host: string; why: string }[] = [];
  for (const part of waiting.split("; ")) {
    const host = hosts.find((h) => part.startsWith(`${h}: `));
    if (host) out.push({ host, why: part.slice(host.length + 2) });
    else if (out.length) out[out.length - 1]!.why += `; ${part}`;
    else out.push({ host: "", why: part });
  }
  return out;
}

// The coordinator's reasons that clear by themselves, in plain words; "on" is followed by the host.
const PLAIN: [RegExp, string, boolean][] = [
  [/^frozen$/, "wd is frozen", false], [/^project paused$/, "Project paused", false], [/^usage-limit hold/, "Usage limit reached", false],
  [/^memory /, "Needs memory", true], [/^(cpu |load |\d+ paused turn)/, "Needs CPU", true], [/^full /, "Needs a slot", true],
  [/^held for /, "Behind another thread", true], [/^waiting for a heartbeat/, "No new heartbeat", true], [/^doctor not run yet$/, "No setup check yet", true], [/^off /, "Off hours", true],
];
/** One short reason for the whole thread; the reasons of each host are in the detail. */
export function shortReason(why: { host: string; why: string }[], stuck: boolean): string {
  if (!why.length) return "Starts next";
  const one = new Set(why.map((r) => r.why)).size === 1 ? why[0]! : null;
  if (stuck) return `No host can take it${one ? `: ${one.why}` : ""}`;
  for (const [re, text, on] of PLAIN) {
    const match = why.filter((r) => re.test(r.why)), hosts = match.map((r) => r.host).filter(Boolean);
    // A host short of memory names CPU after it when that is short too.
    const what = text === "Needs memory" && match.every((r) => r.why.includes(", and ")) ? "Needs memory and CPU" : text;
    if (match.length) return !on || !hosts.length ? what : `${what} on ${hosts.length > 2 ? `${hosts.length} hosts` : hosts.join(" or ")}`;
  }
  if (!one) return "Needs a host to come back";
  return !one.host ? one.why[0]!.toUpperCase() + one.why.slice(1) : /^(draining|lost|asleep|refused|closed)$/.test(one.why) ? `${one.host} is ${one.why}` : `${one.host}: ${one.why}`;
}

export function buildView(q: QueueView, o: Options, now: number): View {
  const alerts: Alert[] = [], names = q.hosts.map((h) => h.name), off = new Set(q.hosts.filter((h) => isOff(h.schedule, now)).map((h) => h.name));
  const alert = (key: string, tone: Tone, title: string, body: string, notify = tone !== "info") => alerts.push({ key, tone, title, body: localTimes(body, now), notify, inPlace: /^(lost|refused|disk|quiet|stuck):/.test(key) });

  const threadsOn = (h: QueueView["hosts"][number]) => h.threads.map((t): Running => {
    const stepAt = Math.max(t.startedAt, t.activity?.at ?? 0), name = t.tag ?? t.title ?? t.id, live = h.state === "ok";
    const quiet = live && !t.paused && now - stepAt >= o.quietMinutes * MIN;
    if (quiet) alert(`quiet:${t.id}:${t.turn}`, "warning", `${name} has gone quiet`, `No new step on ${h.name} for ${ago(stepAt, now)}, running for ${ago(t.startedAt, now)}.`);
    return { id: t.id, name, repo: repoName(t.repo), runner: t.runner ?? "", state: !live ? "No contact" : t.paused ? "Paused" : quiet ? "Quiet" : "Running", caller: t.caller, startedAt: t.startedAt, stepAt, step: t.activity?.text ?? "", paused: t.paused, quiet,
      memory: { used: t.currentMb ?? null, charged: t.chargedMb ?? null, cap: t.capMb || null, peak: t.memPeakMb || null } };
  }).sort((a, b) => a.startedAt - b.startedAt);
  // A host never seen, or whose probe failed, says 0 MB in total.
  const memoryOf = (h: QueueView["hosts"][number]): HostMemory | null => (h.memTotalMb ? { total: h.memTotalMb, used: h.memTotalMb - h.memAvailMb, wdUsed: h.currentMb ?? null,
    charged: h.chargedMb ?? null, unused: h.reservedMb ?? null, reserve: h.memReserveMb ?? null, growth: h.growthMb ?? null, left: h.placeableMb ?? null } : null);

  const hosts = q.hosts.map((h): Host => {
    const idle = q.idle.filter((t) => t.host === h.name).length, reason = localTimes(h.reason ?? "", now);
    const floor = Object.values(h.repos).find((w) => w?.startsWith("disk ")), low = h.diskFreePct < o.diskPercent;
    const live = h.state === "ok", away = !live && off.has(h.name);
    if (h.state === "lost" && !away) alert(`lost:${h.name}`, "danger", `${h.name} is lost`, `${h.threads.length ? `${plural(h.threads.length, "thread")} running there. ` : ""}${reason || "No heartbeat."}`);
    if (h.state === "refused") alert(`refused:${h.name}`, "warning", `${h.name} is refused`, reason, false);
    if (live && (floor || low)) alert(`disk:${h.name}`, floor ? "danger" : "warning", `${h.name} is low on disk`,
      `${h.diskFreeGb == null ? "" : `${h.diskFreeGb} GB, `}${h.diskFreePct}% free, with ${plural(idle, "idle worktree")} kept there.${floor ? " Nothing new starts there." : ""}`);
    if (h.releaseFailed?.length) alert(`release:${h.name}`, "warning", `${plural(h.releaseFailed.length, "worktree")} on ${h.name} could not be removed`, h.releaseFailed[0]!, false);
    const until = (t?: number | null) => (t ? ` until ${clock(t, now)}` : "");
    const [tone, state, why]: [Host["tone"], string, string] =
      away ? ["off", "Off", `Off ${h.schedule!.off}`]
      : h.state === "lost" ? ["danger", "Lost", reason]
      : h.state === "refused" ? ["danger", "Refused", reason]
      : !live ? ["off", h.state === "asleep" ? "Asleep" : "Closed", reason]
      : h.draining ? ["warning", `Draining${until(h.drainUntil)}`, "No new work"]
      : h.reservedFor ? ["warning", "Reserved", `For ${h.reservedFor}${until(h.reservedUntil)}`]
      : h.paused ? ["warning", "Overloaded", `${plural(h.paused, "turn")} paused for CPU`]
      : off.has(h.name) ? ["off", "Off hours", h.schedule!.off]
      : ["ok", "OK", ""];
    const note = state === "Refused" || state === "Reserved" ? why : live && floor ? "Too little disk for new work" : "";
    return { name: h.name, live, note, brief: !live && !h.threads.length && !note, seenAt: h.lastSeenAt ?? null, memory: memoryOf(h), threads: threadsOn(h), tone, state, reason: note === why ? "" : why, running: h.threads.length, paused: h.paused, cores: h.cores, requested: h.cpuRequested,
      diskFreePct: h.diskFreePct, diskFreeGb: h.diskFreeGb, diskTone: floor ? "danger" : low ? "warning" : "ok", idle, checksFail: h.doctorFailed.map(repoName) };
  });

  // What needs attention first, hosts that are away for a known reason last; the order is otherwise wd's.
  const place = (h: Host) => (h.tone === "danger" || (h.live && h.diskTone === "danger") ? 0 : h.live ? 1 : 2);
  hosts.sort((a, b) => place(a) - place(b));
  const running = hosts.reduce((n, h) => n + h.threads.length, 0);

  const wait = (e: QueueView["queued"][number] | QueueView["followUps"][number], followUp: boolean): Waiting => {
    const why = e.waiting ? splitReasons(followUp ? e.waiting.replace(/^host (?=\S+: )/, "") : e.waiting, names) : [], by = new Map<string, string[]>();
    for (const { host, why: w } of why) by.set(w, [...(by.get(w) ?? []), host].filter(Boolean));
    const stuck = !followUp && why.length > 0 && !why.some((r) => BUSY.test(r.why) || LATER.test(r.why) || off.has(r.host));
    const name = e.tag ?? e.title ?? e.id, reasons = [...by].map(([w, on]) => localTimes(on.length ? `${on.join(", ")}: ${w}` : w, now));
    if (stuck && now - e.since >= STUCK_MS) alert(`stuck:${e.id}`, "warning", `No host can take ${name}`, reasons.join("; "));
    return { id: e.id, name, repo: repoName(e.repo), runner: e.runner ?? "", since: e.since, followUp, short: localTimes(shortReason(why, stuck), now), reasons, stuck,
      text: "prompt" in e ? e.prompt : e.texts.join("\n\n") };
  };
  const waiting = [...q.queued.map((e) => wait(e, false)), ...q.followUps.map((e) => wait(e, true))];
  waiting.sort((a, b) => Number(b.stuck) - Number(a.stuck));   // the list is cut, and a stuck thread shows nowhere else

  // Only hosts that answer count: a lost one keeps saying what it last had.
  const up = q.hosts.filter((h) => h.state === "ok"), accounts = [...new Set(up.flatMap((h) => h.accountStates.map((a) => a.name)))].sort().map((name): Account => {
    const on = up.flatMap((h) => h.accountStates.filter((a) => a.name === name).map((a) => ({ ...a, host: h.name })));
    return { name, heldUntil: q.accountHolds[name] ?? on.find((a) => a.state === "held")?.until ?? null, ok: on.filter((a) => a.state === "ok").map((a) => a.host),
      problems: on.filter((a) => a.state !== "ok" && a.state !== "held").map((a) => `${a.state} on ${a.host}`) };
  });
  if (q.accountHolds["@codex"]) accounts.push({ name: "Codex login", heldUntil: q.accountHolds["@codex"], ok: [], problems: [] });
  const claude = accounts.filter((a) => a.name !== "Codex login"), held = claude.filter((a) => a.heldUntil), next = Math.min(...held.map((a) => a.heldUntil!));
  const none = held.length > 0 && claude.every((a) => a.heldUntil || !a.ok.length);
  if (none) alert("accounts", "danger", "No Claude account is usable", `All are held or have a problem. First back at ${clock(next, now)}.`);

  if (q.freeze) alert("freeze", "info", "wd is frozen", `${q.freeze.note ?? "No new turn starts"}${q.freeze.until ? `, until ${clock(q.freeze.until, now)}` : ""}.`);
  for (const n of q.notices ?? []) alert(`notice:${n.slice(0, 60)}`, "warning", n.startsWith("PAUSED") ? "Project paused" : "Coordinator notice", n, false);
  const unread = q.silentCallers.filter((c) => c.caller.startsWith("orca-"));
  if (unread.length) alert("unread", "info", `${plural(unread.reduce((n, c) => n + c.unacked, 0), "unread report")} in ${plural(unread.length, "Orca chat")}`, "The oldest in each is over 30 minutes old.");
  const rank = { danger: 0, warning: 1, info: 2 };
  alerts.sort((a, b) => rank[a.tone] - rank[b.tone]);

  const idle = [...new Set(q.idle.map((t) => t.host ?? "no host"))].sort().map((host) => {
    const at = q.idle.filter((t) => (t.host ?? "no host") === host).map((t) => t.since);
    return { host, count: at.length, oldest: Math.min(...at) };
  });
  const holdText = none ? `no account until ${clock(next, now)}` : held.length === 1 ? `${held[0]!.name} held to ${clock(next, now)}` : held.length ? `${held.length} accounts held` : "";
  const worst = alerts.find((a) => a.tone !== "info");
  return { at: now, alerts, running, waiting: waiting.slice(0, SHOWN), moreWaiting: Math.max(0, waiting.length - SHOWN), hosts, accounts, idle, idleTotal: q.idle.length,
    status: { text: [`wd ${running} running`, `${q.queued.length} queued`, holdText].filter(Boolean).join(" · ").slice(0, 64),
      tone: worst ? (worst.tone as "warning" | "danger") : "neutral", tooltip: (alerts.filter((a) => a.tone !== "info").map((a) => a.title).join("\n") || "WD Monitor: nothing needs you").slice(0, 256) } };
}

/** Problems already notified: null while one lasts, else when it was first seen gone. */
export type Told = Record<string, number | null>;
const FORGET_MS = 15 * MIN;   // a host on bad wifi that comes and goes is one alert

export function newAlerts(alerts: Alert[], told: Told, now: number): { fresh: Alert[]; told: Told } {
  const live = alerts.filter((a) => a.notify), next: Told = {};
  for (const [k, gone] of Object.entries(told)) if (!live.some((a) => a.key === k) && now - (gone ?? now) < FORGET_MS) next[k] = gone ?? now;
  for (const a of live) next[a.key] = null;
  return { fresh: live.filter((a) => !(a.key in told) || now - (told[a.key] ?? now) >= FORGET_MS), told: next };
}
