import { ago, clock, gb, memoryLine, usedOf, type Host, type Running, type Snapshot, type View, type Waiting } from "../src/model.ts";
import type { Step } from "../../../../src/shared/types.ts";

type Child = Node | string | null | false;
// Everything from wd goes in as text, never as HTML: prompts and steps hold whatever an agent wrote.
function el(tag: string, cls = "", ...children: Child[]): HTMLElement {
  const e = document.createElement(tag);
  e.className = cls;
  e.append(...children.filter((c): c is Node | string => c !== null && c !== false));
  return e;
}
const orcaApi = (window as any).orca, app = document.getElementById("app")!;
const open = new Set<string>(), steps = new Map<string, Step[] | string>();
let snap: Snapshot = { view: null, error: null };

async function loadSteps(id: string) {
  try { steps.set(id, await orcaApi.plugin.request("steps", { id })); }
  catch { if (!Array.isArray(steps.get(id))) steps.set(id, "Could not read its steps."); }
  render();
}

function section(title: string, count: number | null, ...body: Child[]) {
  return el("section", "", el("h2", "", title, count !== null && el("span", "", String(count))), el("div", "stack", ...body));
}
function row(key: string, onOpen: (() => void) | null, ...body: Child[]) {
  const b = el("button", "row", ...body);
  b.dataset.key = key;
  b.setAttribute("aria-expanded", String(open.has(key)));
  b.onclick = () => { if (open.has(key)) open.delete(key); else { open.add(key); onOpen?.(); } render(); };
  return b;
}

const facts = (...f: (string | false)[]) => f.filter(Boolean).join(" · ");
const fact = (label: string, value: string, cls = "") => el("div", "line", el("span", "dim", label), el("span", `right mono ${cls}`, value));
const known = (mb: number | null) => (mb === null ? "unknown" : gb(mb));
function threadRow(t: Running) {
  const s = steps.get(t.id), m = t.memory, state = t.quiet ? `Quiet ${ago(t.stepAt)}` : t.state === "Running" ? "" : t.state, mem = el("span", "right mono", usedOf(m));
  mem.title = `Memory: ${known(m.used)} used, ${known(m.charged)} reserved`;
  return el("div", "thread",
    row(t.id, () => void loadSteps(t.id),
      el("div", "line", el("span", "name cut", t.name), state && el("span", `right small ${t.quiet || t.paused ? "warning" : "dim"}`, state), el("span", "right small dim", ago(t.startedAt))),
      el("div", "line small dim", el("span", "cut", facts(t.repo, t.step)), mem)),
    open.has(t.id) && el("div", "more small",
      fact("Memory cap", known(m.cap)), m.peak !== null && fact("Memory peak", gb(m.peak)),
      el("div", "dim wrap", facts(t.runner, t.id, `from ${t.caller}`)),
      ...(Array.isArray(s) ? s.map((x) => el("div", "line", el("span", x.text.startsWith("↳") ? "dim wrap" : "wrap", x.text), el("span", "right mono dim", x.at ? ago(x.at) : "")))
        : [el("div", "dim", s ?? "Loading steps…")])));
}
function waitingCard(t: Waiting) {
  return el("div", "card",
    row(`w:${t.id}`, null,
      el("div", "line", el("span", "name cut", t.name), el("span", "right small dim", `${t.followUp ? "follow-up · " : ""}${ago(t.since)}`)),
      el("div", `small cut ${t.stuck ? "warning" : "dim"}`, t.short)),
    open.has(`w:${t.id}`) && el("div", "more small", ...t.reasons.map((r) => el("div", "wrap", r)), el("div", "dim wrap", facts(t.repo, t.runner, t.id)), el("div", "wrap", t.text)));
}
const PARTS = [["used", "Used"], ["unused", "Reserved"], ["kept", "Kept free"], ["left", "Left"]] as const;
const kept = (m: NonNullable<Host["memory"]>) => (m.reserve === null || m.growth === null ? null : m.reserve + m.growth);
function memory(h: Host, old: boolean): Child[] {
  const m = h.memory;
  if (!m) return [el("div", "small dim", "Memory unknown")];
  const mb = { used: m.used, unused: m.unused, kept: kept(m) }, bar = el("div", `membar${old ? " old" : ""}`);
  const sum = Math.max(m.total, m.used + (m.unused ?? 0) + (mb.kept ?? 0) + Math.max(0, m.left ?? 0));
  for (const [cls, label] of PARTS) if (cls !== "left" && mb[cls]) {
    const i = el("i", cls);
    i.style.width = `${(100 * mb[cls]!) / sum}%`;
    i.title = `${label}: ${gb(mb[cls])}`;
    bar.append(i);
  }
  bar.setAttribute("aria-hidden", "true");   // the line under it and the detail say the same in words
  return [bar, el("div", "figures small", ...memoryLine(m).map((t) => el("span", t.endsWith(" over") ? "warning" : t.includes("unknown") ? "dim" : "", t)))];
}
function hostDetail(h: Host) {
  const m = h.memory;
  return el("div", "more small", h.reason && el("div", "wrap", h.reason),
    ...(m ? [...(h.brief ? [el("div", "", memoryLine(m).join(" · "))] : []), fact("Used by wd's threads", known(m.wdUsed)), fact("Reserved, used or not", known(m.charged)),
      fact("Kept free: reserve", known(m.reserve)), fact("Kept free: room to grow", known(m.growth)),
      fact("Cores requested", `${h.requested} of ${h.cores}`), fact("Disk free", `${h.diskFreeGb === null ? "" : `${Math.round(h.diskFreeGb)} GB · `}${Math.round(h.diskFreePct)}%`, h.diskTone === "ok" ? "" : h.diskTone)]
      : [el("div", "dim", "No memory, core or disk reading")]),
    h.idle > 0 && fact("Idle worktrees", String(h.idle)));
}
function hostCard(h: Host) {
  const old = !h.live || (h.seenAt !== null && Date.now() - h.seenAt >= 60_000), key = `h:${h.name}`, problem = h.tone !== "ok";
  const seen = old && (h.seenAt === null ? "never seen" : `seen ${ago(h.seenAt)} ago`), cores = h.threads.length ? `${h.requested}/${h.cores} cores` : "Idle";
  return el("div", "card",
    row(key, null,
      el("div", "line", el("span", "cut", el("span", `dot ${problem ? h.tone : h.diskTone}`), el("span", "name", h.name)), el("span", "right small", problem && el("span", h.tone, h.state), el("span", "dim", `${problem && seen ? " · " : ""}${seen || (problem ? "" : cores)}`))),
      h.note && el("div", "small wrap", h.note),
      ...(h.brief ? [] : memory(h, old)),
      h.live && h.diskTone !== "ok" && el("div", `small ${h.diskTone}`, `Disk ${Math.round(h.diskFreePct)}% free`),
      h.live && h.checksFail.length > 0 && el("div", "small warning wrap", `Setup check fails for ${h.checksFail.join(", ")}`)),
    open.has(key) && hostDetail(h),
    h.threads.length > 0 && el("div", "threads", ...h.threads.map(threadRow)));
}

function body(v: View): Child[] {
  const alerts = v.alerts.filter((a) => !a.inPlace), well = v.accounts.filter((a) => !a.heldUntil && a.ok.length && !a.problems.length);
  const legend = el("div", "legend small dim", ...PARTS.map(([cls, label]) => el("span", "", el("i", `key ${cls}`), label)), el("span", "", "Threads: used / reserved"));
  return [
    alerts.length > 0 && section("Needs attention", null, ...alerts.map((a) => el("div", `card alert ${a.tone}`, el("p", "name", a.title), el("p", "small dim wrap", a.body)))),
    section("Hosts", null, legend, ...v.hosts.map(hostCard)),
    v.waiting.length > 0 && section("Waiting", v.waiting.length + v.moreWaiting, ...v.waiting.map(waitingCard), v.moreWaiting > 0 && el("p", "small dim", `and ${v.moreWaiting} more in wd queue`)),
    v.accounts.length > 0 && section("Accounts", null, el("div", "card stack", ...v.accounts.filter((a) => !well.includes(a)).map((a) => el("div", "",
      el("div", "line", el("span", "cut", a.name), a.heldUntil ? el("span", "right small warning", `held until ${clock(a.heldUntil)}`)
        : a.ok.length ? el("span", "right small ok", "OK") : el("span", "right small danger", "not usable")),
      a.problems.length > 0 && el("div", "small dim wrap", a.problems.join(", ")))),
      well.length > 0 && el("div", "line", el("span", "wrap", well.map((a) => a.name).join(", ")), el("span", "right small ok", "OK")))),
    v.idleTotal > 0 && el("section", "", el("div", "card", row("idle", null, el("div", "line", el("span", "name", "Idle worktrees"), el("span", "right small dim", String(v.idleTotal)))),
      open.has("idle") && el("div", "more small", ...v.idle.map((i) => el("div", "line", el("span", "", i.host), el("span", "right mono dim", `${i.count} · oldest ${ago(i.oldest)}`)))))),
  ];
}

function render() {
  const { view: v, error } = snap, focus = (document.activeElement as HTMLElement | null)?.dataset?.key;
  const head = el("header", "", el("h1", "", "WD Monitor"), v && el("p", "small dim", `${v.hosts.filter((h) => h.tone === "ok" || h.tone === "warning").length} of ${v.hosts.length} hosts up · ${v.running} running · read ${clock(v.at)}`));
  app.replaceChildren(...[head, error && el("div", "card alert danger", el("p", "name", v ? "Showing the last reading" : "No reading yet"), el("p", "small dim wrap", error)),
    ...(v ? body(v) : [!error && el("p", "dim", "Reading wd…")])].filter((c): c is HTMLElement => !!c));
  if (focus) app.querySelector<HTMLElement>(`[data-key="${CSS.escape(focus)}"]`)?.focus({ preventScroll: true });
}

function take(s: Snapshot) {
  snap = s;
  render();
  for (const t of s.view?.hosts.flatMap((h) => h.threads) ?? []) if (open.has(t.id)) void loadSteps(t.id);
}
orcaApi.plugin.on("snapshot", take);
render();
orcaApi.plugin.request("snapshot", {}).then(take, (e: Error) => take({ view: null, error: e.message }));
