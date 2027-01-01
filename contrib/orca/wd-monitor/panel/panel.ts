import { ago, clock, type Host, type Running, type Snapshot, type View, type Waiting } from "../src/model.ts";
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

function runningCard(t: Running) {
  const s = steps.get(t.id);
  return el("div", "card",
    row(t.id, () => void loadSteps(t.id),
      el("div", "line", el("span", "name cut", t.name), el("span", "right mono dim", `${t.host} · ${ago(t.startedAt)}`)),
      el("div", "line small", el("span", "dim cut", t.step || "No step yet"),
        el("span", `right ${t.quiet ? "warning" : "dim"}`, t.paused ? "paused" : t.quiet ? `quiet ${ago(t.stepAt)}` : `${ago(t.stepAt)} ago`))),
    open.has(t.id) && el("div", "more small", el("div", "dim wrap", `${t.id} · ${t.repo} · from ${t.caller}`),
      ...(Array.isArray(s) ? s.map((x) => el("div", "line", el("span", x.text.startsWith("↳") ? "dim wrap" : "wrap", x.text), el("span", "right mono dim", x.at ? ago(x.at) : "")))
        : [el("div", "dim", s ?? "Loading steps…")])));
}
function waitingCard(t: Waiting) {
  return el("div", "card",
    row(`w:${t.id}`, null,
      el("div", "line", el("span", "name cut", t.name), el("span", "right mono dim", `${t.followUp ? "follow-up · " : ""}${ago(t.since)}`)),
      t.stuck && el("div", "small warning", "No host can take this now"),
      ...t.reasons.map((r) => el("div", "small dim wrap", r))),
    open.has(`w:${t.id}`) && el("div", "more small", el("div", "dim", `${t.id} · ${t.repo}`), el("div", "wrap", t.text)));
}
function hostCard(h: Host) {
  const bar = el("i");
  bar.style.width = `${Math.min(100, Math.max(0, 100 - h.diskFreePct))}%`;
  const known = h.tone !== "off" && h.state !== "Lost";
  return el("div", "card",
    el("div", "line", el("span", "cut", el("span", `dot ${h.tone}`), el("span", "name", h.name)), el("span", `right small ${h.tone}`, h.state)),
    h.reason && el("div", "small dim wrap", h.reason),
    known && el("div", "stats",
      el("div", "", el("div", "small dim", "Running"), el("span", "big", String(h.running)), el("span", "mono dim", h.paused ? `${h.paused} paused` : h.running === 1 ? "thread" : "threads")),
      el("div", "", el("div", "small dim", "Cores requested"), el("span", "big", String(h.requested)), el("span", "mono dim", `of ${h.cores}`))),
    el("div", "line small", el("span", "dim", `Disk · ${h.idle} idle worktree${h.idle === 1 ? "" : "s"}`),
      el("span", `right mono ${h.diskTone === "ok" ? "" : h.diskTone}`, `${h.diskFreeGb === null ? "" : `${Math.round(h.diskFreeGb)} GB · `}${Math.round(h.diskFreePct)}% free`)),
    el("div", `bar ${known ? h.diskTone : "off"}`, bar),
    h.checksFail.length > 0 && el("div", "small dim wrap", `Setup check fails for ${h.checksFail.join(", ")}`));
}

function body(v: View): Child[] {
  return [
    v.alerts.length > 0 && section("Needs attention", null, ...v.alerts.map((a) => el("div", `card alert ${a.tone}`, el("p", "name", a.title), el("p", "small dim wrap", a.body)))),
    section("Running", v.running.length, ...(v.running.length ? v.running.map(runningCard) : [el("p", "small dim", "Nothing is running.")])),
    section("Waiting", v.waiting.length + v.moreWaiting, ...(v.waiting.length ? v.waiting.map(waitingCard) : [el("p", "small dim", "Nothing is waiting.")]),
      v.moreWaiting > 0 && el("p", "small dim", `and ${v.moreWaiting} more in wd queue`)),
    section("Hosts", null, ...v.hosts.map(hostCard)),
    v.accounts.length > 0 && section("Accounts", null, el("div", "card stack", ...v.accounts.map((a) => el("div", "",
      el("div", "line", el("span", "cut", a.name), a.heldUntil ? el("span", "right small warning", `held until ${clock(a.heldUntil)}`)
        : a.ok.length ? el("span", "right small ok", "OK") : el("span", "right small danger", "not usable")),
      a.problems.length > 0 && el("div", "small dim wrap", a.problems.join(", ")))))),
    v.idleTotal > 0 && el("section", "", el("div", "card", row("idle", null, el("div", "line", el("span", "name", "Idle worktrees"), el("span", "right mono dim", String(v.idleTotal)))),
      open.has("idle") && el("div", "more small", ...v.idle.map((i) => el("div", "line", el("span", "", i.host), el("span", "right mono dim", `${i.count} · oldest ${ago(i.oldest)}`)))))),
  ];
}

function render() {
  const { view: v, error } = snap, focus = (document.activeElement as HTMLElement | null)?.dataset?.key;
  const head = el("header", "", el("h1", "", "WD Monitor"), v && el("p", "small dim", `${v.hosts.filter((h) => h.tone === "ok" || h.tone === "warning").length} of ${v.hosts.length} hosts up · read ${clock(v.at)}`));
  app.replaceChildren(...[head, error && el("div", "card alert danger", el("p", "name", v ? "Showing the last reading" : "No reading yet"), el("p", "small dim wrap", error)),
    ...(v ? body(v) : [!error && el("p", "dim", "Reading wd…")])].filter((c): c is HTMLElement => !!c));
  if (focus) app.querySelector<HTMLElement>(`[data-key="${CSS.escape(focus)}"]`)?.focus({ preventScroll: true });
}

function take(s: Snapshot) {
  snap = s;
  render();
  for (const t of s.view?.running ?? []) if (open.has(t.id)) void loadSteps(t.id);
}
orcaApi.plugin.on("snapshot", take);
render();
orcaApi.plugin.request("snapshot", {}).then(take, (e: Error) => take({ view: null, error: e.message }));
