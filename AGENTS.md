# Working on wd

**This repo is public, and so are its commit messages, pull requests, issues and their edit history.** Never put real names in any of them: hosts, projects, accounts, people, containers, paths, addresses, job ids or text from a real job. Use made-up ones (`worker-a`, `acme/shop`). Editing or deleting later does not take it back.

wd queues threads (Claude Code, Codex or pi sessions, and plain commands), runs them on hosts and reports back.
- What it is and how to use it: [README.md](README.md).
- How it works inside: [docs/how-it-works.md](docs/how-it-works.md). Read it before changing behaviour.
- Contributing (setup, pull requests, security reports): [CONTRIBUTING.md](CONTRIBUTING.md).
- `contrib/orca/`, `contrib/t3/`: optional listeners that wake an idle session when its reports arrive. Code for one session manager goes there, not in `src/`.
- `contrib/orca/wd-monitor/`: an optional read-only Orca plugin that shows `wd queue` and alerts; not part of the binary.
- `contrib/herdr/`: an optional panel for the Herdr app that shows `wd queue`; not part of the binary.

`src/shared/types.ts` is the contract between the coordinator, the agent and the clients. Change it first, then the parts that use it.

## Commands
```sh
bun install
bun run check                    # what CI and the release run: types, all tests with e2e (several minutes), build
bun test test/coord              # one area; or one file: bun test test/agent/agent.test.ts
bunx tsc --noEmit
bun run build                    # dist/wd for this machine
bun run build:linux              # dist/wd-linux-x64
```
Before a change is done, run `bun run check` and fix anything that fails.

## Rules
- **Scope:** wd runs threads and reports on them. Planning, PR handling, merging, review and retries belong to the caller. Don't add them.
- **Keep it small:** non-test source in `src/` stays as small as the task allows (`contrib/` is not counted). Write plain code with no frameworks, and add no npm dependencies beyond `@modelcontextprotocol/sdk` and `citty` (the CLI: every command in `src/cli/main.ts` is a citty command with a description and described args, which is what `wd <command> --help` prints).
- **The coordinator is the only writer to SQLite.** The agent keeps its state as files in its data dir.
- **Host tools:** the binary may rely only on `git`, `claude`, `systemd-run`/`systemctl` on Linux, `ps`/`kill` on macOS, and the user's bash or zsh, run once at start as an interactive login shell to read its PATH. No `flock`, `timeout`, GNU-only flags or `chmod --`, because macOS hosts don't have them. The installers run POSIX shell, `bash -l` (and the login shell with `-lic` to find `claude`), `curl` and, when present, `tailscale` and `gh` on the target; keep their commands to that.
- **Epochs:** every message between agent and coordinator carries the epoch, and stale ones are refused. Don't add a path that pushes or reports without it.
- **Workers:** worker sessions get a fixed environment with no GitHub tokens and no wd plugin. git and gh still use the host user's own login (`~/.gitconfig`, gh's config), where the host has one; that is host setup, not wd. The agent pushes the thread's branch; workers don't. Work that needs GitHub is targeted with a label (`requires`) and checks `gh auth status` first.
- **Tests:**
  - Never run a real `claude` and never call GitHub. Use `test/fake-claude.ts` and a local bare repo as origin.
  - The fake must keep the real CLI's output shape. Real `claude` writes `"type"` late in its `result` line, and its `duration_ms` leaves out tool time.
  - Tests run on macOS, where turns are process groups, and on Linux with a systemd user session, where they are units.
  - The installers (`src/cli/install.ts`) run through a `Target`; tests pass a recording fake, so nothing touches ssh, `launchctl`, `systemctl` or the real `~/.config/wd`. Client-side tests set `WD_CLIENT_CONFIG` or `HOME` to a temp location. `test/init-local.test.ts` starts a real coordinator and agent from `wd init-local` files on free ports.
- **Tests on a shared host:** never run broad `pkill` or `tmux kill-server` there. Scope kills to the test's own temp dir or socket.
- **Comments:** only where the why is not obvious.
- **Docs:** state a fact in one file and link to it from the others. Numbers and command lists copied into a second file went stale.

### Mistakes made more than once, and what stops them
When the owner corrects you, fix the mistake and add it here. If it is already here and nothing enforces it, enforce it in the same change: by structure, else a type, else a test. Drop a row once the mistake cannot happen. An exception goes on the offending line with a reason, an expiry date and who approved it.

| Rule | Enforced by |
|---|---|
| Core names no session manager and reads no other app's environment; its code is in `contrib/<app>/` and picks the inbox with `WD_CALLER` | `test/boundary.test.ts` |
| Read what a login shell prints by name (`src/shared/answers.ts`), never by line position | `test/client/install.test.ts` (banners around every answer), `test/agent/env.test.ts` |
| Time used by a command is the watchdog's `elapsedMs`, never `Date.now()` minus its start | type `StartStamp` in `src/shared/types.ts` |
| A listener wakes a session only when the app says its turn is over, counting background tasks and watches | `test/orca.test.ts`, `test/t3.test.ts` |
| Local runs, CI and the release run the same checks | one script: `bun run check` |
| A fact is written in one doc | nothing: judgment |
| No real names in this public repo | nothing: a list of them could not be public either. Read the diff and the commit message before pushing |

## Releasing
On a Mac, with the change committed on `main`: `scripts/release.sh <version> --deploy <coordinator host>`.
1. It sets `version` in `package.json` (what `wd --version` prints and installers download), commits "wd <version>" and pushes to `main`. Without `<version>` it releases the version already there.
2. It runs the checks, builds and signs the macOS binaries and publishes the GitHub release `v<version>` with them. Hosted macOS runners are too scarce to rely on, so this step is local.
3. Publishing starts `.github/workflows/release.yml` on Linux: it adds `wd-linux-{x64,arm64}` and `SHA256SUMS` to the release and commits `Formula/wd.rb` (from `scripts/formula.ts`) to `main`. The script waits for it.
4. With `--deploy`, it runs `wd coord install <host>`, then updates one host (`wd host update`), waits until it reports the new version and runs a haiku smoke thread on this repo (caller `release-smoke`, `--once`), which must answer `ok`; only when that ends well does it do the same with the other hosts that are ok. wd chooses the smoke thread's host, and the script says when it was not one just updated: then check a job there by hand. Draining or reserved hosts are updated without a smoke thread. Hosts not ok are named, with the command to run when they are back. It fails when a version is not there after 2 hours (an agent updates only while no command with a deadline runs, and retries a failed download after 10 min) or a smoke thread reports an error, does not answer or has not ended within 30 min (it is a priority thread, so on a full fleet it takes the first free slot); it then stops, leaves the hosts not reached as they are and prints the way back (`wd host update <host> --back`).

CI (`.github/workflows/ci.yml`) runs `bun run check` on Linux, `scripts/release.sh` on macOS.

## Deploying a change
A released version: `wd coord install <host>`, then `wd host update <host>` for one host, a job there, and then the others (`src/agent/update.ts`). Agents stay on their release until told, so a coordinator must work with agents of the release before. The `wd_*` tools are served by the coordinator (`src/coord/tools.ts`), so open sessions pick them up. An unreleased build is deployed by hand:
1. Build the binaries.
2. Copy them to `~/.local/bin/wd` on each host.
3. Restart:
   - Linux: `systemctl --user restart wd-agent`, plus `wd-coord` on the coordinator host;
   - macOS: `launchctl kickstart -k gui/$(id -u)/wd.agent`.

`wd host install <host|local>` (and `wd coord install` for the coordinator) does the build, copy and restart, and leaves an existing `agent.json` or `coord.json` alone. Hosts and repos are normally registered at runtime (`wd repo add`, `PUT /hosts/<name>`) and kept in the coordinator's database; `coord.json` entries still work and win.

Running turns survive an agent restart.
