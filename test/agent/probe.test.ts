import { expect, setSystemTime, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentConfig } from "../../src/agent/config";
import { probe, resetLoginCache } from "../../src/agent/probe";

test("a usage-limited login counts as working and is not rechecked every two minutes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wd-probe-"));
  const claude = join(dir, "claude"), calls = join(dir, "calls");
  writeFileSync(claude, `#!/bin/sh\n[ "$1" = --version ] && { echo "2.1.0 (Claude Code)"; exit 0; }\necho x >> ${calls}\ncat ${dir}/answer\n`, { mode: 0o755 });
  writeFileSync(join(dir, "answer"), JSON.stringify({ is_error: true, result: "You've hit your weekly limit · resets Nov 26, 9am (America/Los_Angeles)", type: "result" }));
  const cfg = { claude, dataDir: join(dir, "data"), codex: "/no-codex" } as AgentConfig;
  resetLoginCache();
  try {
    expect(await probe(cfg, Infinity)).toMatchObject({ loginOk: true, loginError: null });
    await probe(cfg, Infinity);
    expect(readFileSync(calls, "utf8")).toBe("x\n");
  } finally { resetLoginCache(); }
});

test("a slow login check never holds a heartbeat's probe: it finishes in the background and a later probe has it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wd-probe-"));
  const claude = join(dir, "claude");
  writeFileSync(claude, `#!/bin/sh\n[ "$1" = --version ] && { echo "2.1.0 (Claude Code)"; exit 0; }\nsleep 1.5\necho '{"type":"result","is_error":false,"result":"ok"}'\n`, { mode: 0o755 });
  const cfg = { claude, dataDir: join(dir, "data"), codex: "/no-codex" } as AgentConfig;
  resetLoginCache();
  try {
    const t0 = Date.now();
    const first = await probe(cfg, 200);
    expect(Date.now() - t0).toBeLessThan(1400);
    expect(first).toMatchObject({ loginOk: false, loginError: "claude login check still running" });
    await Bun.sleep(1800);
    expect(await probe(cfg, 200)).toMatchObject({ loginOk: true, loginError: null });
  } finally { resetLoginCache(); }
});

test("a failing login is rechecked after 2, then 4 minutes, not every heartbeat", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wd-probe-"));
  const claude = join(dir, "claude"), calls = join(dir, "calls");
  writeFileSync(claude, `#!/bin/sh\n[ "$1" = --version ] && { echo "2.1.0 (Claude Code)"; exit 0; }\necho x >> ${calls}\necho '{"type":"result","is_error":true,"result":"Failed to authenticate"}'\n`, { mode: 0o755 });
  const cfg = { claude, dataDir: join(dir, "data"), codex: "/no-codex" } as AgentConfig;
  const n = () => readFileSync(calls, "utf8").length / 2, t0 = Date.now(), at = (min: number) => setSystemTime(new Date(t0 + min * 60_000));
  resetLoginCache();
  try {
    expect(await probe(cfg, Infinity)).toMatchObject({ loginOk: false, loginError: "Failed to authenticate" });
    at(1); await probe(cfg, Infinity); expect(n()).toBe(1);
    at(2.5); await probe(cfg, Infinity); expect(n()).toBe(2);
    at(5); await probe(cfg, Infinity); expect(n()).toBe(2);
    at(7); await probe(cfg, Infinity); expect(n()).toBe(3);
  } finally { setSystemTime(); resetLoginCache(); }
});

test("on a host with account tokens the login check uses the first account's token, not the host's login", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wd-probe-"));
  const claude = join(dir, "claude"), accounts = join(dir, "accounts");
  mkdirSync(accounts);
  writeFileSync(join(accounts, "team.token"), "tok-1\n");
  writeFileSync(claude, `#!/bin/sh\n[ "$1" = --version ] && { echo "2.1.0 (Claude Code)"; exit 0; }\n[ "$CLAUDE_CODE_OAUTH_TOKEN" = tok-1 ] && echo '{"type":"result","is_error":false,"result":"ok"}' || echo '{"type":"result","is_error":true,"result":"Invalid API key"}'\n`, { mode: 0o755 });
  const cfg = { claude, dataDir: join(dir, "data"), codex: "/no-codex", accountsDir: accounts } as AgentConfig;
  resetLoginCache();
  try {
    expect(await probe(cfg, Infinity)).toMatchObject({ loginOk: true, loginError: null });
    writeFileSync(join(accounts, "team.token"), "expired\n");
    resetLoginCache();
    expect(await probe(cfg, Infinity)).toMatchObject({ loginOk: false, loginError: "account team: Invalid API key" });
  } finally { resetLoginCache(); }
});

test("the claude version and login probes run without INVOCATION_ID, so a wrapper's container does not join the agent's service", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wd-probe-"));
  const claude = join(dir, "claude"), seen = join(dir, "seen");
  writeFileSync(claude, `#!/bin/sh\necho "$1 \${INVOCATION_ID-unset}" >> ${seen}\n[ "$1" = --version ] && { echo "2.1.0 (Claude Code)"; exit 0; }\necho '{"type":"result","is_error":false,"result":"ok"}'\n`, { mode: 0o755 });
  process.env.INVOCATION_ID = "abc";
  resetLoginCache();
  try {
    await probe({ claude, dataDir: join(dir, "data"), codex: "/no-codex" } as AgentConfig, Infinity);
    expect(readFileSync(seen, "utf8")).toBe("--version unset\n-p unset\n");
  } finally { delete process.env.INVOCATION_ID; resetLoginCache(); }
});
