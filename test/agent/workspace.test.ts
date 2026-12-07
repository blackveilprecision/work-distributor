import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentConfig } from "../../src/agent/config";
import { ensureMirror, mirrorPath } from "../../src/agent/workspace";
import { sh } from "./harness";

let root = "", server: ReturnType<typeof Bun.serve> | null = null;
afterEach(() => { server?.stop(true); server = null; rmSync(root, { recursive: true, force: true }); });

// origin served over dumb HTTP from a local bare repo, so a fetch can meet a connection that is not there yet
function setup() {
  root = mkdtempSync(join(tmpdir(), "wd-ws-"));
  const origin = join(root, "origin.git"), seed = join(root, "seed");
  sh(root, "git", "init", "-q", "--bare", "-b", "main", origin);
  sh(root, "git", "clone", "-q", origin, seed);
  sh(seed, "git", "commit", "-q", "--allow-empty", "-m", "one");
  sh(seed, "git", "push", "-q", "origin", "HEAD:main");
  const cfg = { dataDir: join(root, "data") } as AgentConfig;
  const port = (() => { const s = Bun.serve({ port: 0, fetch: () => new Response("") }); const p = s.port!; s.stop(true); return p; })();
  const serve = (found: boolean) => (server = Bun.serve({ port, fetch: (req) => {
    const f = join(origin, new URL(req.url).pathname.replace(/^\/r\.git/, ""));
    return found && existsSync(f) ? new Response(Bun.file(f)) : new Response("not found", { status: 404 });
  } }));
  return { origin, seed, cfg, url: `http://127.0.0.1:${port}/r.git`, serve };
}

test("a fetch that meets a dropped connection is tried once more and gets the new commit", async () => {
  const { origin, seed, cfg, url, serve } = setup();
  const mirror = await ensureMirror(cfg, "o/r", origin);
  sh(mirror, "git", "remote", "set-url", "origin", url);
  sh(seed, "git", "commit", "-q", "--allow-empty", "-m", "two");
  sh(seed, "git", "push", "-q", "origin", "HEAD:main");
  sh(origin, "git", "update-server-info");
  setTimeout(() => serve(true), 1000);   // the first try finds nothing listening ("Failed to connect")
  expect(await ensureMirror(cfg, "o/r", origin)).toBe(mirrorPath(cfg, "o/r"));
  expect(sh(mirror, "git", "rev-parse", "refs/remotes/origin/main")).toBe(sh(seed, "git", "rev-parse", "HEAD"));
}, 30_000);

test("a fetch that fails for another reason (repository not found) is not tried again", async () => {
  const { origin, cfg, url, serve } = setup();
  const mirror = await ensureMirror(cfg, "o/r", origin);
  sh(mirror, "git", "remote", "set-url", "origin", url);
  serve(false);
  const t = Date.now();
  await expect(ensureMirror(cfg, "o/r", origin)).rejects.toThrow(/fetch failed: .*not found/);
  expect(Date.now() - t).toBeLessThan(4000);   // under the 5 s pause before a second try
}, 30_000);
