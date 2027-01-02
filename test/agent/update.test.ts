import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compiled, replaceBinary, wantUpdate } from "../../src/agent/update";
import { knowsWatchdog, newer, VERSION } from "../../src/shared/version";

let stops: (() => void)[] = [];
afterEach(() => { stops.forEach((f) => f()); stops = []; });

// A release server whose "binary" is a shell script printing a version.
function releases(prints: string) {
  const s = Bun.serve({ port: 0, fetch: (req) => /^\/v9\.9\.\d\/wd-linux-x64$/.test(new URL(req.url).pathname)
    ? new Response(`#!/bin/sh\necho ${prints}\n`) : new Response("no", { status: 404 }) });
  stops.push(() => s.stop(true));
  return `http://127.0.0.1:${s.port}`;
}

test("versions compare numerically", () => {
  expect(newer("0.10.0", "0.9.9")).toBe(true);
  expect(newer("0.2.0", "0.2.0")).toBe(false);
  expect(newer("0.1.9", "0.2.0")).toBe(false);
});

test("only a release that does not know command watchdogs waits for them", () => {
  expect(["", "0.4.90", "0.4.91", "0.4.93", "0.5.0"].map(knowsWatchdog)).toEqual([false, false, true, true, true]);
});

test("only a compiled wd updates itself", () => {
  expect(compiled("/home/u/.bun/bin/bun")).toBe(false);
  expect(compiled("/home/u/.local/bin/wd")).toBe(true);
});

test("an agent takes the version it is told, down as well as up, and none when told none", () => {
  const exe = "/home/u/.local/bin/wd";
  expect(wantUpdate("999.0.0", 0, exe)).toBe(true);
  expect(wantUpdate("0.0.1", 0, exe)).toBe(true);
  expect(wantUpdate(VERSION, 0, exe)).toBe(false);
  expect(wantUpdate(undefined, 0, exe)).toBe(false);
});

test("the release replaces the binary only once it reports the right version", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wd-upd-")), exe = join(dir, "wd");
  writeFileSync(exe, "old");
  await expect(replaceBinary("9.9.9", exe, "linux", "x64", releases("9.9.8"))).rejects.toThrow("not 9.9.9");
  expect(readFileSync(exe, "utf8")).toBe("old");
  await expect(replaceBinary("9.9.9", exe, "darwin", "arm64", releases("9.9.9"))).rejects.toThrow("404");
  expect(readFileSync(exe, "utf8")).toBe("old");
  await replaceBinary("9.9.9", exe, "linux", "x64", releases("9.9.9"));
  expect(Bun.spawnSync([exe]).stdout.toString().trim()).toBe("9.9.9");
});

test("each failed download in a row doubles the wait, up to 10 minutes", async () => {
  const exe = join(mkdtempSync(join(tmpdir(), "wd-upd-")), "wd"), target = "9.9.7", base = releases("9.9.8");
  writeFileSync(exe, "old");
  const waits: number[] = [];
  for (let i = 0; i < 6; i++) {
    await expect(replaceBinary(target, exe, "linux", "x64", base)).rejects.toThrow("not 9.9.7");
    const now = Date.now();
    waits.push([...Array(20).keys()].find((m) => wantUpdate(target, now + m * 60_000, exe))!);
  }
  expect(waits).toEqual([1, 2, 4, 8, 10, 10]);
  expect(wantUpdate("9.9.6", Date.now(), exe)).toBe(true);   // another release does not wait for this one
});

test("the binary it replaces stays beside it: the way back needs no download, and one already in place needs nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wd-upd-")), exe = join(dir, "wd"), bin = (v: string) => `#!/bin/sh\necho ${v}\n`;
  writeFileSync(exe, bin("9.9.8"), { mode: 0o755 });
  await replaceBinary("9.9.9", exe, "linux", "x64", releases("9.9.9"));
  expect([exe, `${exe}.prev`].map((f) => readFileSync(f, "utf8"))).toEqual([bin("9.9.9"), bin("9.9.8")]);
  const none = "http://127.0.0.1:1";   // any download fails
  await replaceBinary("9.9.8", exe, "linux", "x64", none);
  expect([exe, `${exe}.prev`].map((f) => readFileSync(f, "utf8"))).toEqual([bin("9.9.8"), bin("9.9.9")]);
  await replaceBinary("9.9.8", exe, "linux", "x64", none);
  expect(readFileSync(`${exe}.prev`, "utf8")).toBe(bin("9.9.9"));
});

test("a command started during download defers binary replacement without a retry penalty", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wd-upd-")), exe = join(dir, "wd"), target = "9.9.5";
  writeFileSync(exe, "old");
  expect(wantUpdate(target, 0, exe)).toBe(true);
  expect(await replaceBinary(target, exe, "linux", "x64", releases(target), () => false)).toBe(false);
  expect(readFileSync(exe, "utf8")).toBe("old");
  expect(wantUpdate(target, 1, exe)).toBe(true);
});
