# WD guide

[README](../README.md) · [Setup](#setup) · [Local trial](#try-it-on-one-machine) · [CLI](#cli) · [Runners](#codex-commands-and-reviews) · [Reports](#waiting-for-reports) · [Plugin](#from-a-claude-code-session-plugin) · [Webhooks](#from-a-service)

## Requirements

> [!WARNING]
> Workers run as the host user. Use trusted repositories and callers on a private network. See [worker permissions](#what-a-worker-session-gets).

- On every host that runs threads:
  - `git`;
  - the `claude` CLI, which the installer needs. For Claude threads it must be logged in and work headless (`claude -p "ok"` must succeed in a clean environment);
  - for Codex threads, the `codex` CLI, logged in (`codex login status` must succeed);
  - a GitHub login for pushes: `gh auth login` there (the installer copies its token), or pass `--git-token-file`.
- For a host or coordinator other than the machine you are on: key-based `ssh <host>` that works without a prompt, and `scp`.
- Linux hosts need systemd, cgroup v2 and user lingering (the installer enables lingering). WSL2 works as a Linux host for the coordinator or an agent once systemd is on (`[boot]` `systemd=true` in `/etc/wsl.conf`, then `wsl --shutdown`) and the other machines can reach it: run Tailscale inside WSL, or use WSL's mirrored networking. A Windows machine that sleeps takes WSL with it, so it suits the coordinator or an agent only if it stays awake. macOS hosts run wd as a LaunchAgent in the logged-in user's session, which is what gives `claude` access to its keychain login, so someone must be logged in there.
- The machines must reach each other, for example over Tailscale. wd uses bearer tokens but no TLS, so keep it on a private network. With Tailscale running, the installers pick each machine's tailnet address by themselves.

## Setup
Run these in order, with `wd` [installed](../README.md#install). `<ssh-host>` is anything `ssh` accepts; the word `local` means this machine and needs no ssh.

```sh
# 1. Install the coordinator on one always-on machine.
wd coord install <ssh-host|local> [--listen <ip>:7780]

# 2. Register the repos threads may run on.
wd repo add acme/shop --doctor "bun --version"

# 3. Install an agent on every machine that should run threads (this one included, with `local`).
wd host install <ssh-host|local> [--label gpu]...
wd hosts                    # each host should say ok (and its wd version), or give the reason it was refused
wd hosts --repo acme/shop   # per host: eligible, or why its threads would not go there (a failing doctor, no room, ...)

# 4. Optional. Install the plugin for the Claude Code sessions that will submit work. It runs `wd mcp`, so `wd` must be on PATH in
#    those sessions (brew's, or ~/.local/bin, where the `local` installs above put it).
#    See "From a Claude Code session" for which channel flag to use.
claude plugin marketplace add blackveilprecision/work-distributor   # or the path of a checkout
claude plugin install wd@wd
claude --channels plugin:wd@wd                               # with the managed settings below
claude --dangerously-load-development-channels plugin:wd@wd  # without them
```

What the commands do:
- **`wd coord install`** builds the binary for that machine and copies it to `~/.local/bin/wd`. If there is no `~/.config/wd/coord.json` there, it writes one with a random `callerToken`, listening on the machine's Tailscale address (or `127.0.0.1` without Tailscale) on port 7780. It installs and starts a systemd user unit `wd-coord` (Linux) or the LaunchAgent `wd.coord` (macOS). Finally it writes this machine's `~/.config/wd/client.json` (`url`, `token`) so that the other `wd` commands work. It leaves out `caller` on purpose: a fixed one would give every Claude Code session on the machine, in every project, the same inbox. It never overwrites an existing `client.json`; it prints the values instead, and warns when the file (or `WD_CLIENT_CONFIG`) points at a different coordinator, because `wd host install` registers hosts with whatever coordinator the client config names.
- **`wd repo add <owner/name>`** registers a repo with the coordinator. The URL defaults to `https://github.com/<owner/name>.git`; use `--url` for anything else, `--ref` for the default branch (`main`), `--doctor <cmd>` for a command a host must pass in the repo before it gets its threads, `--require <label>` for host labels every thread needs. `wd repo ls` and `wd repo rm <owner/name>` list and remove. Repos can also be listed in `coord.json`; those win over registered ones.
- **`wd host install`** registers the host with the coordinator (which creates its token), builds and copies the binary, writes `~/.config/wd/agent.json` on the host, and installs and starts the `wd-agent` systemd user unit or the `wd.agent` LaunchAgent. It finds `claude` on the host's login PATH (`--claude <path>` overrides). When the host has `gh` logged in, it writes the token to `~/.config/wd/git-token` there (mode 600) for pushes and says so; `--git-token-file` uses a file you already have instead. It then waits up to a minute for the host to report `ok`. `--name` sets the host name (default: the ssh host, or this machine's hostname for `local`), and `--agent-url` the URL the coordinator reaches the agent at (default `http://<tailscale ip>:7781`; a remote host without Tailscale needs `--agent-url`, because its ssh name may not resolve from the coordinator). It probes the host with the host's own login shell (bash or zsh), so Homebrew and `~/.local/bin` tools are found. On a remote host without a `~/.config/wd/client.json` it writes one with this machine's coordinator url and token (no `caller`), so sessions there can submit and read reports. Registering creates a new token for the host; the coordinator never returns an existing token.

**Several Claude accounts.** Run `claude setup-token` once per subscription and save each token as `~/.config/wd/accounts/<name>.token` (mode 600) on the machine you install from; `wd host install` copies them to the host, replacing its copies. Session-billed threads are then spread over those accounts. When one reaches its usage limit, only that account is held and its threads go on under another one; wd waits only when every account on a host is held. An account with usage credits (extra usage) keeps running past its limit and is not held. `wd hosts` lists each host's accounts and any not ok there (`held until`, `unhealthy`: the login check, which uses the first account, fails; `absent`: another host has it, this one has no token; `disabled`: you renamed it `<name>.token.disabled`, which wd never undoes). An account going absent or unhealthy is reported once to callers with work that could go there. A turn stopped on a usage limit says so, and which account a `wd send` would continue on and when. A host with tokens needs no `claude` login of its own.

Both installers can be run again at any time to upgrade the binary and restart the service. For an agent `wd host update <host>` is enough: it installs the coordinator's release there, and `--back` returns to the one before. No agent changes its release by itself. Open Claude Code sessions get the new `wd_*` tools from the coordinator without restarting. They leave an existing `coord.json` or `agent.json` alone (delete the `agent.json` to register the host again). The commands that read the coordinator's address use `~/.config/wd/client.json`, or `WD_URL`, `WD_TOKEN` and `WD_CALLER`, or the file named by `WD_CLIENT_CONFIG`.

### Submitting from another machine
Copy the `client.json` that `wd coord install` wrote (its `url` must be reachable from there) to `~/.config/wd/client.json`. Reports go to the inbox used at submission. By default WD uses `<hostname>:<project directory>`. A `caller` in the file sets a shared default. `wd submit` warns if nothing is listening.

**Session managers.** Set `WD_CALLER` in a session's shell to give it its own inbox. An explicit `--caller` still wins. A listener for that inbox can then wake the session: see [Orca](../contrib/orca/README.md) and [T3](../contrib/t3/README.md).

The caller token is an admin credential: whoever holds it can submit and cancel threads, register and rotate hosts and repos, and point a registered host at another URL. Copy it only to machines you trust.

### Without the installers
`wd coord` runs the coordinator and `wd agent` an agent from the files `~/.config/wd/coord.json` and `~/.config/wd/agent.json` (or `--config <file>`). The keys are in [docs/how-it-works.md](how-it-works.md#configuration). Hosts and repos can be registered with the API (`PUT /hosts/<name>`, `PUT /repos/<id>`) or listed in `coord.json`.

## Try it on one machine
For a command-only trial, follow the [quickstart](../README.md#try-it-on-one-machine). This version exercises an actual Claude session and branch push. Everything runs on this machine at `127.0.0.1` with its own data directory. It does not touch `~/.config/wd` or `~/.wd` and needs no ssh, no Tailscale and no installed service. It runs the real `claude` and can incur charges, so it needs a logged-in one. Set `D` to any empty directory; `--port-base N` uses ports N and N+1 (default 17780, 17781).

```sh
D=$(mktemp -d)
bun install && bun run build && export PATH="$PWD/dist:$PATH"   # from a checkout; skip with an installed wd
wd init-local $D                          # writes coord.json, agent.json and client.json there, and prints these commands
unset WD_URL WD_TOKEN
export WD_CLIENT_CONFIG=$D/client.json    # now, before any other wd command: without it wd talks to ~/.config/wd, a real install if you have one
nohup wd coord --config $D/coord.json >$D/coord.log 2>&1 & echo $! >$D/coord.pid
nohup wd agent --config $D/agent.json >$D/agent.log 2>&1 & echo $! >$D/agent.pid
wd hosts                                  # "local" says ok after a few seconds

# A repo to work on: any git repo with at least one commit (an empty repo fails: no ref to branch from).
git init -q --bare -b main $D/origin.git
git clone -q $D/origin.git $D/seed && (cd $D/seed && git commit -q --allow-empty -m seed && git push -q origin HEAD:main)
wd repo add trial/hello --url file://$D/origin.git
wd submit trial/hello "Create hello.txt containing hi, commit it, reply done." --model haiku --tag try
wd ls                                     # the thread goes queued, running, idle (about 5 s)
wd reports                                # the report: state "idle", isError false, pushed true
git -C $D/origin.git branch               # the work branch wd/<id> is there
```
Use a shell where you do not later run the real installers, or `unset WD_CLIENT_CONFIG` first: `wd coord install` and `wd host install` also read it. In two terminals, run the two `wd coord`/`wd agent` lines without the `nohup` and the redirects.

- **The repo id** (`trial/hello`) is only a name: `wd repo add` and `wd submit` must use the same one. Without `--url` it means `https://github.com/<id>.git`.
- **Success:** `wd reports` prints JSON. A finished turn is a report with `"state":"idle"`, `"isError":false` and `"pushed":true`; `message` is claude's final text, cut at 16,000 characters, with `"truncated":true` when it was cut (`wd status <id> --full` prints the whole text). `wd reports` lists the reports not yet acknowledged; `wd ack <report id>` clears one and prints nothing. `wd status <id>` and `wd release <id>` print JSON as well.
- **Follow-ups:** `wd send <id> "..."` to a running thread delivers the message into the running turn, which reads it after its current tool call and carries on in the same turn; it prints `{"queued":1,"state":"delivered"}`. A message the turn cannot take any more (it is ending, or a Codex or pi turn) prints `"state":"queued"` and becomes a follow-up turn, as does a send to an idle thread; every message queued before the next turn starts goes into it, oldest first. A message to a thread that is still queued joins its first turn. `wd send --now <id> "..."` stops a running turn (background work included) and starts the follow-up at once in the same session; the stopped turn writes no report. The turn starts on the next scheduler tick (a few seconds), and until then the thread still says `idle`. So do not poll for `idle`: wait for a new report (`wd reports --wait`), or for `turns` in `wd status` to go up.
- **Queued and not starting:** a thread stays `queued` when the host is under a placement floor: less than 20 GB free disk (or 5% of the disk, if larger), or less than the memory estimate plus 2048 MB available (and [room for a running command to grow](how-it-works.md#memory-sizing)), the CPU requests of its turns already filling its cores, CPU pressure of 40% or more on Linux (a 1-minute load above 1.5 times its cores on macOS), a turn paused there for overload, or while the host is held for an earlier thread. `wd queue` says which. That is normal: the thread starts when room frees, so don't hold work back for it. Only a wait no host can clear by itself (disk floor, no host with the label, a usage-limit hold, hosts lost, draining, in an off-window or reserved for another caller) sends the caller a report after 15 min. `--max-load` is a wait that clears by itself. `wd hosts` shows `requested=` (cores requested by running turns / cores), `cpu=` (% busy), `load=`, `paused=`, `mem=` (used/total) and `disk=` (GB and % free); CPU pressure is in `wd hosts --json`. On a busy machine lower them in `$D/coord.json`, for example `"floors": {"diskFreeGb": 10, "diskFreePct": 2, "memReserveMb": 512, "loadPerCore": 3}`, and restart the coordinator.
- **Stopping:** `kill $(cat $D/coord.pid $D/agent.pid)`; the agent can take a few seconds to exit. Running turns are not stopped by this.
- **Starting over:** delete `$D`. Claude Code also keeps its own session files for the worker's worktrees outside it, in `~/.claude/projects/` (directories whose name contains the `$D` path) and in its temp directory.
- Pushing to GitHub needs a token: add `"gitTokenFile": "/path/to/token"` to `agent.json`. A `file://` repo needs none.
- The agent name is `local`. Its `claude` is the first one found on PATH. `init-local` never rewrites an initialised directory.

## Usage
For worked examples from real sessions (handing off a fix, reviews, follow-ups, stuck threads), see [docs/examples.md](examples.md).

### CLI
`wd --help` lists the commands, and `wd <command> --help` (or `wd help <command>`) explains one with each of its options.

```sh
wd submit acme/shop "Fix the failing date test in src/date.ts and commit the fix." --model sonnet --tag date-fix
wd submit acme/shop "Redesign the order sync." --model opus --effort high   # --effort low|medium|high|xhigh|max;
                            # default: the host's settings for the model. pi threads get it as --thinking
wd submit acme/shop "Port the parser." --max-load 8
                            # start only on a host whose load= is at most 8; wd queue says "worker-a: load 12 > 8"
wd submit acme/shop "Review the diff." --once        # one turn and no more: no sends, never resumed; it survives 10 minutes without its host
wd submit acme/shop "Check the build." --no-push     # nothing it commits leaves its host, also not at release (kept there on refs/wd/left/<id>/)
wd ls                       # this caller's threads
wd status <id> [--full]     # --full: every turn's whole message (reports cut them at 16,000 chars); load: the host's load over the latest turn; pausedSec, pauses: its overload pauses
wd send <id> "Also add a regression test."   # or `wd send <id> -` to read it from stdin
wd reports --pending        # unacknowledged reports
wd reports --wait           # block until there is one, print it, exit 0
wd ack <report id>
wd release <id>             # remove the worktree; the branch stays pushed; no report (you asked for it)
wd cancel <id>
wd revive <id>              # a failed, stalled or lost thread whose worktree is still there: idle again (a send does this too)
wd priority <id> [--off]    # move a queued thread ahead (or back) without losing its queued follow-ups; a running one is paused last on an overloaded host
wd billing <id> api|session # switch who pays for a thread's next turns
wd hosts [--repo <owner/name>]   # --repo: per host, why a thread of that repo would not start there
wd host drain <host> [--undo]    # start no new turn there (before a reboot); wait for run=0. Ends after two hours unless run again
wd freeze --allow <id,...>       # hold everything: only these threads start turns; no ttl, stall stop or release; ends after two hours unless run again, or with --undo
wd host reserve <host> --caller <caller> [--undo]   # start only that caller's threads there; ends after two hours unless run again
wd host update <host> [--back]   # put the host on the coordinator's release, or back on the one before
wd pause <owner/name> [--note <text>] [--undo]   # start no turn of one project; has no end, so every status names it first
wd host schedule <host> --off 21:00-07:00 [--tz Europe/Berlin] [--margin 60] [--undo]
                                 # a daily off-window: no new turn inside it, nor within --margin minutes before it
wd host rm <host>                # unregister a drained host, then stop its wd-agent service (wd.agent on macOS)
wd queue [--json]           # every caller: queued threads and why they wait, pending follow-ups, idle threads,
                            # what runs on each host and the last thing each running thread did,
                            # and callers with reports unacknowledged for over 30 min
wd usage [--since 'YYYY-MM-DD HH:MM'] [--json]   # since then (default midnight): when queued work waited with no or fewer
                            # turns running, and why (account hold, host state, floors, no ready work, unknown), totals per reason
wd hold [--clear]           # usage-limit holds (per account) from Claude's reset time; --clear ends them after an early reset
wd tail <id> [-n 20] [--turn n] [-f]   # a turn's recent steps: tool calls, text, results; -f follows until it ends
wd repo add <owner/name> [--url u] [--ref r] [--doctor cmd] [--require label]...
wd repo ls
wd repo rm <owner/name>
```
Every command takes `--caller <name>` in place of `WD_CALLER`.

### Codex, commands and reviews
`--runner` picks what runs a thread: `claude` (default), `pi`, `codex` (Codex CLI, on its own login) or `command` (the prompt run with bash, no model). A thread only goes to a host that has its runner; `wd hosts` shows the Codex version, or why Codex is not ready. A host whose Claude login fails still takes Codex and command threads. Neither of these needs a recipe in the repo:

```sh
# a Codex review of one commit (its full hash), answered as data
wd submit acme/shop "Review this commit against its parent." --runner codex --verdict --ref <sha>
# a full check, no model
wd submit acme/shop "bun install && bunx tsc --noEmit && bun test" --runner command --max-time 2h
```
- **`--verdict`** (claude, codex): the answer is `{verdict: "approve"|"reject", commit, findings: [{file, case, decision}]}`, shown in the report and in `wd status`. `commit` must be the commit the job started from, and a reject needs a finding; otherwise the job fails with `no valid verdict: …`. A rejecting job is still `done`.
- **`--runner command`** uses [automatic sizing](#choosing-command-memory) by default. `--max-time` is its longest time (default the coordinator's `runtimeMaxSec`), and being quiet does not stop it. On fleets that permit size hints, `--size heavy` starts it with up to 8 cores instead of 2, until five such commands of the repo are measured. Exit 0 is `done`, anything else `failed` with `exit N`. `wd tail` follows its output; the report carries the end of it, and of a failed one the host keeps the whole of it in `~/.wd/turns/<thread>-<epoch>-<turn>/out.jsonl` until its worktree is released (`wd release`, or the ttl).
- **`wd extend <id> --max-time 3h`** requests three hours **total from launch** for a running Linux command. Repeating the same total is safe. Allow several heartbeats and check `wd status <id>`. Only `runtime.maxSec` is confirmed. `runtime.elapsedMs` shows time used at the latest live heartbeat, measured by the watchdog clock. While `runtime.pending` is true, the earlier limit may still stop the command. Wait for confirmation before asking for more. Requires a new agent and a command launched with its watchdog. The largest extension total is 168h. macOS and older turns keep their original limits. Commands and their extensions carry on through an [agent update](how-it-works.md#configuration).
- Both run once and push nothing.

### Let WD choose the host

Omit `--require` unless the job needs an existing capability such as `gpu`. Never name a worker or add a label to steer placement. Use a pinned source revision and generate synthetic fixtures in the job's temporary directory or keep them in the repository. Avoid copying test files to a worker before submission. For private inputs, keep the approved staging and confinement rules. A temporary directory alone provides no isolation.

```sh
wd submit acme/shop - --ref "$SHA" --runner command --once --no-push <<'JOB'
set -eu
./generate-test-data --seed 42 > "$TMPDIR/example"
./run-checks "$TMPDIR/example"
JOB
```

Constrained submissions report `placement.job` and `placement.repository` separately. `matchingHosts` counts registered hosts matching all labels in the last heartbeat or configuration. This includes offline hosts. Use `wd queue` to see current availability. A single matching host can be correct for specialized hardware.

### Choosing command memory

Leave memory flags out. WD uses the first successful peak plus 25% headroom, with a 512 MiB minimum; before that, what the repository's other commands use (`memorySource` `repo`). It recognizes common revision and scratch directory changes in the same repository and size. Keep scripts stable and pass the revision separately.

```sh
wd submit acme/shop "make check" --runner command --ref "$SHA" --once --no-push
wd queue
wd reports --wait
```

Read the result before acknowledging it with `wd ack REPORT_ID`. A cold estimate has no matching measurements. Check the recipe and prior successful runs before resubmitting anything. On an automatic-only fleet, omit all memory flags (including `--size` and `--hold-memory`) and host names. Administrators can match a changed recipe to verified examples. Other fleets also support optional `auto:NAME` profiles.

Group names start with a letter or digit and accept up to 64 ASCII letters, digits, dots, underscores or hyphens. Keep unrelated builds separate. Check `memoryMb`, `memorySource` and `memorySamples` on submission. Queued estimates update as measurements arrive. WD can trim the extra margin at placement. Remove numeric `--memory` arguments from existing scripts before upgrading. See [memory sizing](how-it-works.md#memory-sizing) for cold starts, headroom and OOM handling.

On Linux fleets that allow memory flags, `--memory-burst 1G` lets an automatically sized command use up to 1 GiB above its estimate, in place of the usual cold-build cap, when unclaimed capacity remains. WD may grant less or none. Check the running request and cap with `wd queue`.

Automatic-only fleets reject fixed caps even for operators. Elsewhere, use a fixed cap only on explicit request. An [authorized operator](how-it-works.md#memory-sizing) can submit a command with `--memory-override` and `--memory-reason` using a separate client configuration. Omit both `--memory` and `--memory-burst` for that submission. Ordinary clients and MCP cannot override memory.

### Waiting for reports
`wd reports --wait` blocks until the caller has an unacknowledged report, prints the pending reports as JSON and exits 0. It does not acknowledge them, so a watcher that is killed and started again loses nothing; `wd ack` them once handled. It retries while the coordinator is unreachable and exits 1 on a bad token. A program that wakes on its children's exits can run it as one, for example with herdr's `hc`, whose children do not inherit the caller's environment:
```sh
hc run --bg --name wdwatch -- wd reports --wait --caller "$WD_CALLER"
hc wait --children any      # returns when a report arrives
```

### From a Claude Code session (plugin)
The plugin gives a session these tools:
- `wd_submit`, `wd_send`, `wd_cancel`, `wd_release`, `wd_priority`;
- `wd_status`, `wd_hosts`, `wd_queue` (why queued work waits, and the usage-limit holds);
- `wd_inbox`, `wd_ack`.

It also brings a short skill. Reports reach the session in two ways:
- **Channel:** pushed into the session as `<channel source="wd">` events, which wake an idle session.
- **Hook backup:** on the next prompt, any report that wasn't acknowledged is added to the context.

Step 4 of Setup installs it and starts a session with it.
- Channels are a Claude Code research preview. With managed settings (`/Library/Application Support/ClaudeCode/managed-settings.json` on macOS, `/etc/claude-code/managed-settings.json` on Linux) that set `"channelsEnabled": true` and list wd in `"allowedChannelPlugins": [{"plugin": "wd", "marketplace": "wd"}]`, start sessions with `claude --channels plugin:wd@wd`. Otherwise `--dangerously-load-development-channels plugin:wd@wd` still works, but asks for confirmation on every start.
- Without the flag, the tools and the hook still work; reports just arrive on your next prompt instead of waking the session.
- Headless `claude -p` sessions can't receive channel events.
- The plugin runs `wd mcp`, so `wd` must be on PATH. Otherwise, set the plugin's `WD_BIN` option with `claude plugin configure wd@wd`.

### From a service
Register a webhook for your caller:
```sh
curl -X PUT -H "authorization: Bearer $WD_TOKEN" -d '{"webhook":"http://..."}' $WD_URL/callers/orch:shop
```
Reports are then POSTed to it and acknowledged when it returns a 2xx. You can also read `GET /reports?caller=…` or the SSE stream at `/reports/stream?caller=…`.

## What a worker session gets
- Its own worktree on branch `wd/<thread>`, created from the requested ref.
- `--dangerously-skip-permissions`, with only user settings and no MCP servers.
- A fixed environment with no GitHub tokens.

wd pushes the thread's branch; the worker doesn't. The worker runs as the host user, so git and `gh` use that user's own GitHub login where the host has one (host setup, not wd). Send work that needs GitHub (tags, releases, `gh` calls) to hosts with a label for it (`requires`); the worker checks `gh auth status` and reports a failure. This is not a sandbox.

## How it works
- **Coordinator (`wd coord`):** one process holding the queue in SQLite.
  - Every few seconds it places queued threads. Each thread goes to the host it would run fastest on (each host's measured single-core speed and idle cores, shared with the turns already there), among hosts that have every label the thread requires (each host's name is one of its labels, so `requires: ["gpu-box"]` pins a thread), pass the repo's doctor check, and have room for the thread's memory estimate, which comes from the peak memory of the repo's recent turns. CPU works like Kubernetes requests: each turn requests cores (measured from the repo's recent turns), and a host takes new turns only while the requests there fit in its cores. On Linux, CPU pressure (the share of time tasks wait for a CPU) is the safety net: at 40% nothing new starts there, and at 80% running turns are paused, lowest priority first. macOS reports no pressure, so there a 1-minute load above 1.5 times the cores stops new starts instead. The first eligible blocked thread can [reserve a host](how-it-works.md#placement) across scheduler ticks.
  - It stores reports until they are acknowledged.
- **Agent (`wd agent`):** one per host.
  - It keeps a mirror of each repo and creates a worktree per thread.
  - It runs each turn as a headless process of the thread's runner (`claude -p`, `codex exec`, `pi -p`, or `bash` for a command), contained in a systemd user unit with memory and time limits on Linux, or in its own process tree on macOS.
  - It streams the turn's events to the coordinator, pushes the branch (fast-forward only), and heartbeats its free memory, disk and running turns.
- **Turns:**
  - A thread is one Claude, Codex or pi session. Its first turn runs the prompt; `send` adds follow-up turns that resume the same session on the same host.
  - After each turn the thread is `idle` with its worktree kept, until it is released.
  - A command, a `--verdict` review or a `--once` thread has one turn and takes no follow-ups.
- **Failures are reported and never retried:**
  - a turn with no output and no CPU for 20 min (`stalled`);
  - a launch error or an out-of-memory kill (`failed`).
  - The one exception is a turn killed by a host restart or a host that stops heartbeating: it is resumed once on the same host when the host is back. Follow-ups wait for their host too; a host removed with `wd host rm` ends them `lost`.
  - Retrying anything else is the submitter's decision. Once a turn has run, the worktree is kept for the thread's `ttl`, so a `send` can go on where the turn stopped.

The full protocol, the placement rules and the config reference are in [docs/how-it-works.md](how-it-works.md).
