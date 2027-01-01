import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
// The apps are the folders of contrib/, so a new one is covered without a list to keep.
const apps = readdirSync(join(root, "contrib"), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
// What core may read from its environment: its own settings, Claude Code's, and what every login session has.
const OWN_ENV = /^(WD_|CLAUDE_|GIT_SSH_COMMAND$|HOME$|LOGNAME$|PATH$|SHELL$|USER$)/;

function violations(file: string, text: string) {
  return text.split("\n").flatMap((line, i) => {
    const at = `${file}:${i + 1}`;
    return [
      ...apps.filter((a) => new RegExp(`(?<![a-z0-9])${a}(?![0-9])`, "i").test(line))
        .map((a) => `${at} names ${a}: put this in contrib/${a}/ and let it choose the inbox with WD_CALLER`),
      ...[...line.matchAll(/\benv(?:\.|\[["'])([A-Z][A-Z0-9_]+)/g)].filter((m) => !OWN_ENV.test(m[1]!))
        .map((m) => `${at} reads ${m[1]}: another app's variable belongs in contrib/<app>/, which sets WD_CALLER; one that core needs goes in OWN_ENV in test/boundary.test.ts`),
    ];
  });
}

test("src and plugin know no session manager: that code is in contrib", () => {
  const files = ["src", "plugin"].flatMap((d) => (readdirSync(join(root, d), { recursive: true, withFileTypes: true }))
    .filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name)));
  expect(files.length).toBeGreaterThan(20);
  expect(files.flatMap((f) => violations(f.slice(root.length + 1), readFileSync(f, "utf8")))).toEqual([]);
});

test("the check finds the T3 routing that was once in src/cli/client.ts, and an app that has no contrib folder yet", () => {
  expect(violations("src/cli/client.ts", "export function t3Caller(thread: string) {")).toHaveLength(1);
  expect(violations("src/cli/client.ts", "  const thread = env.T3CODE_THREAD_ID;")).toHaveLength(2);
  expect(violations("src/cli/client.ts", "const s = process.env.OTHERAPP_SESSION_ID;")).toHaveLength(1);
  expect(violations("src/cli/client.ts", 'caller: env.WD_CALLER || f.caller, dir: "/home/u/wt3"')).toEqual([]);
});
