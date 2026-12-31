import { homedir } from "node:os";
import { existsSync, readFileSync } from "node:fs";

export interface HostCfg { url: string; token: string; labels?: string[]; maxThreads?: number }
export interface RepoCfg { url: string; defaultRef: string; doctor?: string; requires: string[] }
export interface Config {
  listen: string; db: string; callerToken: string;
  hosts: Record<string, HostCfg>; repos: Record<string, RepoCfg>;
  // pressure*: % of CPU pressure (Probe.cpuPressure); pacingSec: the least time between two pauses or resumes on a host.
  floors: { diskFreeGb: number; diskFreePct: number; memReserveMb: number; loadPerCore: number; pressureStart: number; pressurePause: number; pacingSec: number };
  tickMs: number; stallMin: number; lostAfterSec: number;
  asleepLostSec: number; runtimeMaxSec: number;
  memoryExamples?: Record<string, Record<string, string[]>>;  // repo -> profile -> comparable prior command IDs
  placement?: {
    automaticOnly?: boolean;
    hostLabels?: Record<string, string[]>;
    capabilities: Record<string, string[]>;
    resources?: Record<string, { repos: string[]; hosts: string[] }>;
    operatorTokenHash?: string;
  };
  backupHost?: string;   // the host that keeps a copy of the database and of this file (coord/backup.ts)
}

export const expand = (p: string) => (p === "~" || p.startsWith("~/") ? homedir() + p.slice(1) : p);

export const parseRepo = (r: any): RepoCfg => ({ url: r.url, defaultRef: r.defaultRef ?? "main", doctor: r.doctor, requires: r.requires ?? [] });

export function parseConfig(raw: any): Config {
  if (!raw?.callerToken) throw new Error("coord config: callerToken is required");
  for (const profiles of Object.values<any>(raw.memoryExamples ?? {})) {
    for (const ids of Object.values(profiles)) {
      if (!Array.isArray(ids) || ids.length > 20 || ids.some(id => typeof id !== "string" || !/^[a-f0-9]{8}$/.test(id)))
        throw new Error("coord config: memoryExamples expects up to 20 thread IDs per profile");
    }
  }
  if (raw.placement !== undefined) {
    const { capabilities, hostLabels, resources = {}, operatorTokenHash } = raw.placement ?? {};
    const strings = (v: unknown) => Array.isArray(v) && v.every(l => typeof l === "string" && l.trim());
    if (raw.placement?.automaticOnly !== undefined && typeof raw.placement.automaticOnly !== "boolean")
      throw new Error("coord config: placement automaticOnly must be a boolean");
    if (hostLabels !== undefined && (!hostLabels || typeof hostLabels !== "object" || Array.isArray(hostLabels) ||
        Object.entries(hostLabels).some(([host, labels]) => !host.trim() || !strings(labels))))
      throw new Error("coord config: invalid placement hostLabels");
    if (!resources || typeof resources !== "object" || Array.isArray(resources) ||
        Object.entries<any>(resources).some(([k,v]) => !k.trim() || !strings(v?.repos) || !strings(v?.hosts)))
      throw new Error("coord config: invalid placement resources");
    if (!capabilities || typeof capabilities !== "object" || Array.isArray(capabilities) ||
        Object.values(capabilities).some(labels => !strings(labels)) ||
        (operatorTokenHash !== undefined && (typeof operatorTokenHash !== "string" || !/^[a-f0-9]{64}$/.test(operatorTokenHash))))
      throw new Error("coord config: invalid placement capabilities or operator token hash");
  }
  const repos: Config["repos"] = {};
  for (const [id, r] of Object.entries<any>(raw.repos ?? {})) repos[id] = parseRepo(r);
  return {
    listen: raw.listen ?? "127.0.0.1:7780",
    db: expand(raw.db ?? "~/.local/share/wd/wd.sqlite"),
    callerToken: raw.callerToken,
    hosts: raw.hosts ?? {},
    repos,
    floors: { diskFreeGb: 20, diskFreePct: 5, memReserveMb: 2048, loadPerCore: 1.5, pressureStart: 40, pressurePause: 80, pacingSec: 60, ...raw.floors },
    tickMs: raw.tickMs ?? 5000,
    stallMin: raw.stallMin ?? 20,
    lostAfterSec: raw.lostAfterSec ?? 120,
    asleepLostSec: raw.asleepLostSec ?? 6 * 3600,   // a sleeping Mac resumes its sessions on wake
    runtimeMaxSec: raw.runtimeMaxSec ?? 4 * 3600,
    placement: raw.placement,
    memoryExamples: raw.memoryExamples, backupHost: raw.backupHost,
  };
}

export const configPath = () => process.env.WD_CONFIG ?? "~/.config/wd/coord.json";
export function loadConfig(path = configPath()): Config {
  if (!existsSync(expand(path))) throw new Error(`coordinator config not found: ${path} (see "wd coord install" or "wd init-local")`);
  return parseConfig(JSON.parse(readFileSync(expand(path), "utf8")));
}
