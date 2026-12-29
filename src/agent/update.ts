// Self-update: a host told to change its release (`wd host update`) finds that version in its heartbeat replies. The agent
// replaces its own binary with it, older or newer, and exits for systemd or launchd to start the new one. Turns are
// detached processes, so they keep running and the new agent tails them again.
import { chmodSync, copyFileSync, linkSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { releaseUrl, VERSION } from "../shared/version";

const RETRY_MS = 10 * 60 * 1000;
const tried = new Map<string, number>();

// Only a compiled wd replaces itself; an agent run from source has bun as its executable.
export const compiled = (exe = process.execPath) => !/^bun(\.exe)?$/.test(basename(exe));

export function wantUpdate(target: string | undefined, now = Date.now(), exe = process.execPath): target is string {
  if (!target || !compiled(exe) || target === VERSION) return false;
  if (now - (tried.get(target) ?? -Infinity) < RETRY_MS) return false;
  tried.set(target, now);
  return true;
}

const versionOf = (bin: string) => { try { return Bun.spawnSync([bin, "--version"], { stdout: "pipe", stderr: "pipe" }).stdout.toString().trim(); } catch { return null; } };

// Takes the release from `<exe>.prev` when that is it, else downloads it, checks the new binary reports the version, then
// renames it over `exe` (a new inode, so the running image is untouched) and keeps the old one as `<exe>.prev`: the way back,
// also by hand when the new one does not start. Throws without touching `exe` on any failure.
export async function replaceBinary(target: string, exe: string, os: string = process.platform, arch: string = process.arch, base?: string, safe = () => true) {
  if (versionOf(exe) === target) return true;   // `wd coord install` put it there: a restart is all it takes
  const tmp = `${exe}.new`, prev = `${exe}.prev`;
  try {
    if (versionOf(prev) === target) copyFileSync(prev, tmp);
    else {
      // About 95 MB, possibly onto a busy host: a generous limit.
      const res = await fetch(releaseUrl(target, os, arch, base), { signal: AbortSignal.timeout(600_000) });
      if (!res.ok) throw new Error(`download ${res.status}`);
      writeFileSync(tmp, new Uint8Array(await res.arrayBuffer()));
    }
    chmodSync(tmp, 0o755);
    const got = versionOf(tmp);
    if (got !== target) throw new Error(`downloaded binary reports ${JSON.stringify(got)}, not ${target}`);
    // A watchdog turn may have started during the download. Even a later manual restart must keep its agent.
    if (!safe()) { tried.delete(target); return false; }
    rmSync(prev, { force: true });
    linkSync(exe, prev);
    renameSync(tmp, exe);
    return true;
  } finally {
    rmSync(tmp, { force: true });
  }
}
