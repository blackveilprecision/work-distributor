import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { AgentThreads, EventsBatch, Freeze, Heartbeat, HostState, HostView, Report, SubmitRequest, TurnEnd } from "../shared/types";
import { parseRepo, type Config } from "./config";
import { endings, loadOf, pausesOf, threadView, verdictOf } from "./db";
import { threadSteps } from "./steps";
import { TOOLS, toolRoute } from "./tools";
import { VERSION } from "../shared/version";
import type { Reports } from "./reports";
import { HttpError, parseSchedule, type Scheduler } from "./scheduler";
import { usage } from "./usage";

const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const json = (v: unknown, status = 200) => Response.json(v, { status });
const NAME = /^\w[\w.-]*$/, REPO_ID = /^\w[\w.-]*(\/\w[\w.-]*)*$/;

export function hostViews(s: Scheduler, repo?: string): HostView[] {
  const base = s.snapshot(), elig = repo ? s.eligibility(repo, base) : null;
  return Object.entries(s.hostCfgs()).map(([name, c]) => {
    const held = { drainUntil: s.holdEnds(`drain:${name}`), reservedUntil: s.holdEnds(`reserve:${name}`), updateTo: s.db.meta(`update:${name}`) };
    const slot = base.get(name), why = elig ? { why: slot ? elig[name] : "never seen" } : {};
    const doctorFailed = s.db.all<{ repo: string }>("SELECT repo FROM doctor WHERE host=? AND ok=0 ORDER BY repo", name).map((d) => d.repo).filter((r) => s.repo(r));
    const doctorPending = Object.entries(s.repos()).filter(([id, r]) => r.doctor && !s.db.get("SELECT 1 FROM doctor WHERE host=? AND repo=?", name, id)).map(([id]) => id).sort();
    if (!slot) {
      return { name, os: "linux", state: "lost" as HostState, reason: "never seen", labels: s.labelsFor(repo, name, c.labels ?? []), cores: 0, memTotalMb: 0, memAvailMb: 0,
        diskFreePct: 0, diskFreeGb: null, load1: 0, loadLimit: 0, cpuBusyPct: null, cpuPressure: null, paused: 0, cpuRequested: 0, cpuScore: null, running: 0, maxThreads: c.maxThreads ?? null, draining: !!s.db.meta(`drain:${name}`), reservedFor: s.db.meta(`reserve:${name}`) ?? null, schedule: s.schedule(name), agentVersion: null, claudeVersion: null, loginExpiresAt: null, loginError: null,
        piVersion: null, piOk: false, piError: null, runners: [], codexVersion: null, codexError: null, accounts: [], accountStates: [], lastSeenAt: null, doctorFailed, doctorPending, ...held, ...why };
    }
    const { row, hb } = slot, p = hb.probe;
    return { name, os: p.os, state: row.state as HostState, reason: row.reason, labels: s.labelsFor(repo, name, hb.labels ?? c.labels ?? []), cores: p.cores,
      memTotalMb: p.memTotalMb, memAvailMb: p.memAvailMb, diskFreePct: p.diskFreePct, diskFreeGb: p.diskFreeBytes == null ? null : +(p.diskFreeBytes / 1e9).toFixed(1), load1: p.load1 ?? 0, loadLimit: +(p.cores * s.cfg.floors.loadPerCore).toFixed(1), cpuBusyPct: p.cpuBusyPct ?? null, cpuPressure: p.cpuPressure ?? null, paused: slot.paused, cpuRequested: slot.cpu, cpuScore: p.cpuScore ?? null,
      running: slot.run, maxThreads: slot.max, draining: slot.drain, reservedFor: slot.reserve, schedule: s.schedule(name),
      agentVersion: hb.agentVersion ?? null, claudeVersion: p.claudeVersion, loginExpiresAt: p.loginExpiresAt, loginError: p.loginOk ? null : p.loginError,
      piVersion: p.piVersion ?? null, piOk: p.piOk ?? false, piError: p.piError ?? null, runners: p.runners ?? [], codexVersion: p.codexVersion ?? null, codexError: p.codexError ?? null, accounts: hb.accounts ?? [], accountStates: s.accountStates(hb), lastSeenAt: row.seen, doctorFailed, doctorPending, releaseFailed: s.releaseFailures(name), ...held, ...why };
  });
}

function stream(reports: Reports, caller: string, after: number) {
  const enc = new TextEncoder(), seen = new Set<number>();
  let unsub = () => {}, timer: ReturnType<typeof setInterval>;
  const body = new ReadableStream({
    start(c) {
      const send = (r: Report) => { if (!seen.has(r.id)) { seen.add(r.id); c.enqueue(enc.encode(`id: ${r.id}\ndata: ${JSON.stringify(r)}\n\n`)); } };
      unsub = reports.subscribe(caller, send);   // before the backlog, so nothing falls in the gap
      for (const r of reports.pending(caller, after)) send(r);
      timer = setInterval(() => c.enqueue(enc.encode(": keepalive\n\n")), 15_000);
    },
    cancel() { unsub(); clearInterval(timer); },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
}

export function makeHandler(s: Scheduler, reports: Reports) {
  const cfg: Config = s.cfg;
  const bearer = (req: Request) => (req.headers.get("authorization") ?? "").replace(/^Bearer /i, "");

  async function agentRoute(path: string, req: Request, body: any, url: URL) {
    const host: string | undefined = body?.host ?? url.searchParams.get("host") ?? undefined;   // a GET has no body
    const h = host ? s.hostCfg(host) : undefined;
    if (!h || !same(bearer(req), h.token)) throw new HttpError(401, "bad host token");
    if (path === "/agent/heartbeat") return json(s.onHeartbeat(body as Heartbeat));
    if (path === "/agent/events") {
      const ack = s.onEvents(body as EventsBatch);
      return ack ? json(ack) : json({ error: "stale epoch" }, 409);
    }
    if (path === "/agent/turn-end") return s.onTurnEnd(body as TurnEnd) ? json({ ok: true }) : json({ error: "stale epoch" }, 409);
    // Frozen: an agent's orphan sweep (old ones too) removes nothing without this list.
    if (req.method === "GET" && path === "/agent/threads" && s.freeze()) throw new HttpError(409, "frozen");
    if (req.method === "GET" && path === "/agent/threads") return json({ threads: s.liveThreads(host!) } satisfies AgentThreads);
    throw new HttpError(404, "not found");
  }

  async function callerRoute(method: string, path: string, url: URL, body: any, operator = false): Promise<Response> {
    const caller = url.searchParams.get("caller");
    let m: RegExpMatchArray | null;
    if (method === "GET" && path === "/mcp/tools") return json({ version: VERSION, tools: TOOLS });
    if (method === "POST" && path === "/mcp/call") {
      if (typeof body?.caller !== "string" || !body.caller) throw new HttpError(400, "caller is required");
      const r = toolRoute(String(body.name), body.arguments ?? {}, body.caller), u = new URL(r.path, url);
      const res = await callerRoute(r.method, u.pathname, u, r.body ?? {});
      if (!res.ok) return res;
      const v = await res.json();
      const out = r.shape ? r.shape(v) : v, notices = /^wd_(status|hosts)$/.test(String(body.name)) ? s.notices() : [];   // wd_queue has them in its answer
      return json(notices.length ? { notices, result: out } : out);
    }
    if (method === "POST" && path === "/threads") return json({ ...s.submit(body as SubmitRequest, operator), listening: reports.listening(body.caller) }, 201);
    if (method === "GET" && path === "/threads") return json(s.views(caller));
    if ((m = path.match(/^\/threads\/([\w-]+)(?:\/(send|cancel|release|steps|extend|priority|billing|revive))?$/))) {
      const [, id, act] = m;
      if (method === "GET" && act === "steps") {
        const num = (k: string) => (url.searchParams.has(k) ? Number(url.searchParams.get(k)) : undefined);
        const r = threadSteps(s.db, s.get(id).id, { turn: num("turn"), n: Math.min(num("n") ?? 20, 500), after: num("after") });
        if (!r) throw new HttpError(404, "no such turn");
        return json(r);
      }
      if (method === "GET" && !act) {
        const t = s.get(id), v = { ...threadView(t), runtime: s.runtime(t), endings: endings(s.db, id), verdict: verdictOf(s.db, id), load: loadOf(s.db.turn(id, t.turns)), ...pausesOf(s.db, id, t.turns) };
        // last_message and reports are cut at 16000 chars; the turn keeps the whole text.
        if (url.searchParams.get("full")) {
          v.messages = s.db.all<{ n: number; result: string }>("SELECT n, result FROM turns WHERE thread=? AND result IS NOT NULL ORDER BY n", id).map((u) => ({ turn: u.n, text: u.result }));
          v.lastMessage = v.messages.at(-1)?.text ?? v.lastMessage;
        }
        return json(v);
      }
      if (method === "POST" && act === "extend") {
        const runtime = s.extend(id, body?.maxTime);
        return json(runtime, runtime.pending ? 202 : 200);
      }
      if (method === "POST" && act === "send") return json(await s.send(id, body?.text, body?.now === true), 202);
      if (method === "POST" && act === "cancel") return json(threadView(await s.cancel(id)));
      if (method === "POST" && act === "billing") {
        if (body?.billing !== "api" && body?.billing !== "session") return json({ error: "billing must be api or session" }, 400);
        return json(threadView(s.setBilling(id, body.billing)));
      }
      if (method === "POST" && act === "revive") return json(threadView(s.revive(id)));
      if (method === "POST" && act === "priority") return json(threadView(s.setPriority(id, body?.priority !== false)));
      if (method === "POST" && act === "release") return json(threadView(await s.release(id)));
    }
    if (method === "GET" && path === "/reports") return json(reports.pending(caller, Number(url.searchParams.get("after") ?? 0)));
    if (method === "GET" && path === "/reports/stream") {
      if (!caller) throw new HttpError(400, "caller is required");
      return stream(reports, caller, Number(url.searchParams.get("after") ?? 0));
    }
    if (method === "POST" && (m = path.match(/^\/reports\/(\d+)\/ack$/))) return json({ ok: reports.ack(Number(m[1])) });
    if (method === "PUT" && (m = path.match(/^\/callers\/([^/]+)$/))) {
      const name = decodeURIComponent(m[1]), webhook = body?.webhook ?? null;
      s.db.run("INSERT OR REPLACE INTO callers(name,webhook) VALUES(?,?)", name, webhook);
      return json({ name, webhook });
    }
    if (method === "GET" && path === "/hosts") {
      const repo = url.searchParams.get("repo") ?? undefined;
      if (repo && !s.repo(repo)) throw new HttpError(404, `unknown repo ${repo}`);
      return json(hostViews(s, repo));
    }
    if (method === "GET" && path === "/queue") return json(s.queue(hostViews(s)));
    if (method === "GET" && path === "/usage") {
      const since = Number(url.searchParams.get("since") ?? new Date().setHours(0, 0, 0, 0));
      if (!Number.isFinite(since) || since >= s.now()) throw new HttpError(400, "since is a time in ms, before now");
      return json(usage(s.db, since, s.now(), s.expected()));
    }
    // A usage-limit hold ends at the reset time Claude gave; limits reset early (by the owner) are all cleared here.
    if (method === "DELETE" && path === "/hold") {
      const was = s.db.get<{ m: number | null }>("SELECT MAX(CAST(v AS INTEGER)) m FROM meta WHERE k='hold_until' OR k LIKE 'hold:%'")!.m || null;
      s.db.run("DELETE FROM meta WHERE k='hold_until' OR k LIKE 'hold:%'");
      return json({ cleared: was !== null && was > Date.now(), was: was ? new Date(was).toISOString() : null });
    }
    if (method === "PUT" && (m = path.match(/^\/hosts\/([^/]+)$/))) {
      const name = decodeURIComponent(m[1]), url = String(body?.url ?? "").replace(/\/$/, "");
      if (!NAME.test(name)) throw new HttpError(400, "bad host name");
      if (Object.hasOwn(cfg.placement?.resources ?? {}, name)) throw new HttpError(409, "host name reserved for a placement resource");
      if (cfg.placement?.hostLabels && (!Object.hasOwn(cfg.placement.hostLabels, name) || body?.labels !== undefined))
        throw new HttpError(403, "Host names and labels are managed in coordinator configuration");
      if (!/^https?:\/\/\S+$/.test(url)) throw new HttpError(400, "url is required (the agent's http://host:7781)");
      const cur = s.hostCfg(name);
      if (cfg.hosts[name]) return json({ name, url: cfg.hosts[name].url, source: "config" });   // coord.json wins; its token is never returned
      // A token is handed out only when it is created or rotated here: reading an existing one back would let any caller-token holder take over a host.
      const fresh = !cur || !!body?.rotate, token = fresh ? randomBytes(24).toString("hex") : cur!.token;
      s.db.run("INSERT OR REPLACE INTO reg_hosts(name,url,token) VALUES(?,?,?)", name, url, token);
      return json({ name, url, ...(fresh ? { token } : {}), source: "db" });
    }
    // The host installs this coordinator's release, or with back the one it ran before, and restarts its agent on it.
    if (method === "PUT" && (m = path.match(/^\/hosts\/([^/]+)\/update$/))) {
      const name = decodeURIComponent(m[1]);
      if (!s.hostCfg(name)) throw new HttpError(404, "no such host");
      s.update(name, !!body?.back);
      return json(hostViews(s).find((h) => h.name === name));
    }
    // A drained host keeps its running turns and starts no new turn, follow-ups included, until the drain ends. PUT again renews it.
    if ((method === "PUT" || method === "DELETE") && (m = path.match(/^\/hosts\/([^/]+)\/drain$/))) {
      const name = decodeURIComponent(m[1]);
      if (!s.hostCfg(name)) throw new HttpError(404, "no such host");
      if (method === "PUT") s.setHold(`drain:${name}`, String(s.now())); else s.endHold(`drain:${name}`);
      return json(hostViews(s).find((h) => h.name === name));
    }
    // A reserved host starts only the reserving caller's threads and follow-ups; that caller's threads still go anywhere.
    if ((method === "PUT" || method === "DELETE") && (m = path.match(/^\/hosts\/([^/]+)\/reserve$/))) {
      const name = decodeURIComponent(m[1]);
      if (!s.hostCfg(name)) throw new HttpError(404, "no such host");
      if (method === "PUT" && (!body?.caller || typeof body.caller !== "string")) throw new HttpError(400, "caller is required");
      if (method === "PUT") s.setHold(`reserve:${name}`, body.caller); else s.endHold(`reserve:${name}`);
      return json(hostViews(s).find((h) => h.name === name));
    }
    if (method === "GET" && path === "/freeze") return json(s.freeze());
    if (method === "PUT" && path === "/freeze") {
      const allow = body?.allow ?? [];
      if (!Array.isArray(allow) || !allow.every((a) => typeof a === "string")) throw new HttpError(400, "allow is a list of thread ids");
      const unknown = allow.filter((id: string) => !s.db.thread(id));
      if (unknown.length) throw new HttpError(400, `no such thread: ${unknown.join(", ")}`);
      if (body?.note != null && typeof body.note !== "string") throw new HttpError(400, "note is a string");
      const f: Freeze = { allow, since: s.freeze()?.since ?? s.now(), ...(body?.note ? { note: body.note } : {}) };
      s.setHold("freeze", JSON.stringify(f));
      return json(s.freeze());
    }
    if (method === "DELETE" && path === "/freeze") { s.endHold("freeze"); return json(null); }
    if (method === "GET" && path === "/notices") return json(s.notices());
    // A paused project's running turns go on; it starts no other until the pause is lifted.
    if ((method === "PUT" || method === "DELETE") && (m = path.match(/^\/pauses\/(.+)$/))) {
      const id = decodeURIComponent(m[1]), k = `pause:${id}`;
      if (method === "PUT" && !s.repo(id)) throw new HttpError(404, "no such repo");
      if (body?.note != null && typeof body.note !== "string") throw new HttpError(400, "note is a string");
      if (method === "PUT") s.db.setMeta(k, JSON.stringify({ since: s.now(), ...(body?.note ? { note: body.note } : {}) })); else s.db.run("DELETE FROM meta WHERE k=?", k);
      return json(s.notices());
    }
    // A daily off-window: inside it, and within marginMin before it, the host starts no turn; running ones go on.
    if ((method === "PUT" || method === "DELETE") && (m = path.match(/^\/hosts\/([^/]+)\/schedule$/))) {
      const name = decodeURIComponent(m[1]);
      if (!s.hostCfg(name)) throw new HttpError(404, "no such host");
      if (method === "PUT") s.db.setMeta(`schedule:${name}`, JSON.stringify(parseSchedule(body))); else s.db.run("DELETE FROM meta WHERE k=?", `schedule:${name}`);
      return json(hostViews(s).find((h) => h.name === name));
    }
    if (method === "DELETE" && (m = path.match(/^\/hosts\/([^/]+)$/))) {
      const name = decodeURIComponent(m[1]);
      if (cfg.hosts[name]) throw new HttpError(409, "host is defined in coord.json");
      if (!s.hostCfg(name) && !s.db.host(name)) throw new HttpError(404, "no such host");   // a heartbeat row alone is removable too
      if (s.db.get("SELECT 1 FROM threads WHERE state='running' AND host=?", name)) throw new HttpError(409, "host has running threads");
      s.db.tx(() => { for (const t of ["reg_hosts", "hosts"]) s.db.run(`DELETE FROM ${t} WHERE name=?`, name); s.db.run("DELETE FROM doctor WHERE host=?", name);
        for (const k of ["drain", "reserve"]) s.endHold(`${k}:${name}`);
        s.db.run("DELETE FROM meta WHERE k IN (?,?)", `update:${name}`, `prev:${name}`); });
      return json({ ok: true });
    }
    if (method === "GET" && path === "/repos") return json(Object.entries(s.repos()).map(([id, r]) => ({ id, ...r, source: cfg.repos[id] ? "config" : "db" })));
    if (method === "PUT" && (m = path.match(/^\/repos\/(.+)$/))) {
      const id = decodeURIComponent(m[1]);
      if (!REPO_ID.test(id)) throw new HttpError(400, "bad repo id (owner/name)");
      if (typeof body?.url !== "string" || !body.url) throw new HttpError(400, "url is required");
      const repo = parseRepo(body);
      if (cfg.repos[id]) return json({ id, ...cfg.repos[id], source: "config" });   // coord.json wins
      if (cfg.placement?.hostLabels && JSON.stringify(repo.requires) !== JSON.stringify(s.repo(id)?.requires ?? []))
        throw new HttpError(403, "Repository labels are managed in coordinator configuration");
      s.validateRequirements(id, repo.requires, "repository");
      s.db.tx(() => { s.db.run("INSERT OR REPLACE INTO reg_repos(id,spec) VALUES(?,?)", id, JSON.stringify(repo)); s.db.run("DELETE FROM doctor WHERE repo=?", id); });
      return json({ id, ...repo, source: "db" });
    }
    if (method === "DELETE" && (m = path.match(/^\/repos\/(.+)$/))) {
      const id = decodeURIComponent(m[1]);
      if (cfg.repos[id]) throw new HttpError(409, "repo is defined in coord.json");
      if (!s.repo(id)) throw new HttpError(404, "no such repo");
      if (cfg.placement?.hostLabels && s.repo(id)!.requires?.length)
        throw new HttpError(403, "Repository labels are managed in coordinator configuration");
      s.db.run("DELETE FROM reg_repos WHERE id=?", id);
      return json({ ok: true });
    }
    throw new HttpError(404, "not found");
  }

  return async (req: Request): Promise<Response> => {
    try {
      const url = new URL(req.url), path = url.pathname;
      if (path === "/healthz") {   // answering is not working: a round must have begun in the last minute
        const ok = s.now() - s.round <= 60_000;
        return json({ ok, lastRound: s.round ? new Date(s.round).toISOString() : null }, ok ? 200 : 503);
      }
      const body = req.method === "POST" || req.method === "PUT" ? await req.json().catch(() => ({})) : {};
      if (path.startsWith("/agent/")) return await agentRoute(path, req, body, url);
      const token = bearer(req);
      if (same(token, cfg.callerToken)) return await callerRoute(req.method, path, url, body);
      const hash = cfg.placement?.operatorTokenHash;
      if (token && hash && path === "/threads" && req.method === "POST" && same(createHash("sha256").update(token).digest("hex"), hash))
        return await callerRoute(req.method, path, url, body, true);
      throw new HttpError(401, "bad token");
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      console.error("api error:", e);
      return json({ error: "internal error" }, 500);
    }
  };
}

export function startApi(s: Scheduler, reports: Reports) {
  const [hostname, port] = [s.cfg.listen.slice(0, s.cfg.listen.lastIndexOf(":")), Number(s.cfg.listen.slice(s.cfg.listen.lastIndexOf(":") + 1))];
  return Bun.serve({ hostname, port, idleTimeout: 255, fetch: makeHandler(s, reports) });
}
