# How wd works

The shared types for everything below are in [`src/shared/types.ts`](../src/shared/types.ts).

## Pieces
| Piece | Code | Runs | Owns |
|---|---|---|---|
| Coordinator | `src/coord/` | one host, `wd coord` | the SQLite database (the only writer), the caller API, the scheduler, reports |
| Agent | `src/agent/` | every host, `wd agent` | repo mirrors, worktrees, turn processes, the event tailer, branch pushes |
| CLI | `src/cli/` | anywhere | a thin client of the caller API, plus the installers: `wd coord install`, `wd host install`, `wd init-local` |
| MCP server | `src/mcp/` | inside a Claude Code session, `wd mcp` | forwards the `wd_*` tools (defined in `src/coord/tools.ts`) and the report channel |
| Plugin | `plugin/` | Claude Code | `.mcp.json`, the hooks and the skill |

Everything is one binary (`src/main.ts`), compiled with `bun build --compile`.

## Threads, turns and epochs
- **Thread:** one Claude session working on one branch (`wd/<id>` unless one is given) in one worktree on one host.
- **Turn:** one `claude -p` process.
  - Turn 1 runs with `--session-id`.
  - Later turns, started by `send`, run with `--resume` on the same host.
- **Epoch:** a number that increases every time a thread is placed or resumed. Every message between agent and coordinator carries it.
  - The coordinator rejects anything with an old epoch.
  - When an agent reconnects, it is told to stop turns whose epoch was replaced.
  - So a host that comes back after being declared lost cannot report or push stale work.

States: `queued → running → idle → done`, with side exits `failed`, `lost`, `stalled` and `cancelled`.
- `idle`: the last turn finished, a report was sent, and the worktree, build output (`target/`) included, is kept for `send`, so a follow-up builds warm. Each thread has its own worktree; the disk floor stops new turns on a full host.
- `done`: the caller released the thread, or its TTL (default 6 h) passed after the last turn.
- Final threads have their worktree removed 24 h after they end.

## Placement
The scheduler ticks every `tickMs` (default 5 s). It considers queued threads with priority threads first, then oldest first. A host qualifies when all of these hold:
- its state is `ok`;
- it has every label the thread `requires` (a host's own name counts as a label, so `requires: ["gpu-box"]` pins a thread to gpu-box);
- the repo's `doctor` command passed on it. The coordinator asks the agent to run the doctor when the host first appears, again after 24 h, and after 10 min if it failed. The doctor runs with the same PATH as the turns (see Running a turn);
- if it sets `maxThreads` (an optional cap; there is none by default), its running turns are fewer;
- its free disk is at least `floors.diskFreePct` (default 15%);
- its available memory, minus reservations, covers the memory estimate plus `floors.memReserveMb` (default 2048);
- its cores cover the thread's CPU request beside the requests of the turns there, paused ones included (see Estimate);
- CPU (see Overload below): on a Linux host, no turn of its is paused, its CPU pressure over the last 10 s is under `floors.pressureStart` (default 40%) or its cores were under 90% busy over the last heartbeat, and a heartbeat has arrived since its last start. A host that reports no pressure (macOS) instead needs its 1-minute load average at most `floors.loadPerCore` (default 1.5) times its cores;
- it is not held for an earlier thread (see Holds below).

CPU works as Kubernetes requests and limits do. Each turn requests cores, and a host takes a turn only while the requests there fit in its cores, so a host fills up to its cores and no further, however idle it looks a moment after a start. Pressure and load then guard against requests set too low. Follow-ups wait for the CPU like new threads do, and a hold ignores it, since the requests and the load end with the running turns. On Linux each turn is a systemd unit of its own, with a hard limit of twice its request (`CPUQuota=`) and a share in proportion to it (`CPUWeight=`): under contention turns split the CPU by what they requested, whatever their thread counts, and idle cores stay usable by any turn up to its limit.

The thread goes to the qualifying host where it would run fastest: the host's single-core speed times its idle share (1 minus the 1-minute load average over its cores, at least 0.05), divided by one more than the turns already running there, so threads placed together spread out before their builds reach the load average. Speed is a benchmark each agent runs when it starts and every 10 minutes after (sorting and a JSON round trip, best of three 200 ms runs); `cpuScore` is the best result so far, kept in `<dataDir>/speed` across restarts, because a busy host benchmarks slow and a host never gets faster. Among hosts within 5% of the best, the one with the most memory left over wins. More rules:
- **Estimate:** memory, per repo and size (`small`, the default, and `heavy` keep separate histories, so a read-only review is not sized like the builds of the same repo): the p90 of each turn's peak over the last 20 turns of that repo's threads of that size, never less than 2048 MB. A `heavy` thread is estimated at least 8192 MB until 5 heavy turns of its repo are measured; after that its own history decides, so a repo whose builds peak at 4 GB does not wait for 10 GB of room. Light turns of a repo cannot shrink a heavy thread's estimate, or the memory cap that comes from it, because they are in the small history.
- **CPU request, quota and weight:** per repo and size like memory, over the last 20 turns, in half cores (at least 0.5, at most the host's cores). The request, what a host reserves, is the median of each turn's average use (its CPU time over its run time). An agent turn mostly waits on the model and builds in short bursts, so a request sized for the bursts would leave hosts idle; the p90 did, reserving 8.5 cores for heavy turns whose median use was 5.5. Until 5 turns of the repo and size are measured the request is 1 core for `small` and 4 for `heavy`. The quota (systemd `CPUQuota=`) is twice the request the turn starts with, at most the host's cores, so one turn's build cannot take a whole host: a heavy turn requesting 5.5 cores gets 11 of 16, where a quota from the p90 of its busiest intervals had grown to all 16. Unmeasured turns get twice the default too (2 cores for `small`, 8 for `heavy`). The weight (systemd `CPUWeight=`) is the request times 100 (at least 2, above the pause weight of 1; at most 10000), so busy turns share contended CPU by request. A running turn counts the request it started with (the turn's `est_cpu`, kept like its memory estimate `est_mb`), so a request that rises while turns run does not make a host look full of turns that use less; a turn started before 0.4.59, which has none, counts its repo's request as it is now. Bursts that land together are what pressure pausing is for. macOS has no quota or weight; the request still counts there.
- **Memory cap:** twice the memory estimate, and for a `heavy` thread at least twice its 8192 MB hint, so a build that peaks well above the repo's p90 is not killed; at most 90% of the host's memory. An out-of-memory kill raises the estimate. The cap is per turn: it stops one runaway command before it takes the host's memory from the other threads, so a turn can be killed while the host still has plenty free. The failure reason names the cap, the estimate and the step that was running.
- **Reservations:** every running turn on a host counts the part of its memory estimate it is not using (its estimate minus its peak so far) against that host, however long it has run. The probe only shows what turns use now; a build that peaks later must not find its memory given to another thread.
- **Holds:** backfill as in Slurm, without run times. The first queued thread (in placement order) that fits nowhere holds the host where it would fit once that host's running turns end (their peaks come back), the one with the most room then. A later thread starts on a held host only if it fits there now and the holder would still fit once the running turns end with that thread's estimate taken too (and a thread slot left when the host has `maxThreads`); otherwise it waits until the holding thread has started there or elsewhere. On every other host small work flows past it as before. So a heavy thread waits only for running turns to end, never for a stream of smaller ones. A thread no host could fit even when empty holds nothing. Only one thread holds at a time, and follow-ups (which must run on their thread's host) ignore holds.
- **Overload:** Linux reports CPU pressure (`/proc/pressure/cpu`, "some"): the share of time at least one task waited for a CPU. Unlike the load average it does not grow with a build's thread count, only with real contention. It also counts tasks throttled at their unit's quota, so a host 17-29% idle read 65-81%: pressure is overload, for pausing, resuming and starts, only while the host's cores were 90% busy or more over the last heartbeat (`cpuBusyPct`; an agent that does not report it counts as busy). Each heartbeat carries both, and the coordinator answers with the turns to pause or resume. While the last minute's pressure is at `floors.pressurePause` (default 80%) or more on a busy host, it pauses running turns, lowest priority first, then the one that used the most CPU since its last heartbeat, until what the turns left use fits in the host's cores (at least one turn per decision). Once the last 10 s are under `floors.pressureStart` or the host is not busy, it resumes one whose request fits beside what the running turns use: the highest priority, then the one paused longest. At most one such decision per host every `floors.pacingSec` (default 60 s), so each shows in the pressure before the next; a paused turn stays paused until the pressure is low. Turns using up to twice their request can keep it high for good (two running turns on 12 cores used 11.5 and kept four paused), so once a turn on a host has been paused 10 min (`PAUSE_HOLD_MS`), the coordinator holds the host: it lowers every turn's quota there to its request (`systemctl --user set-property --runtime <unit> CPUQuota=`), paused turns and a turn started then included, since a paused turn's least weight still lets it use idle cores up to its quota (paused turns at 2x used 8.3 and 3.1 cores). The hold lasts until no turn there has been seen paused for 10 min, then every turn gets its start quota back; releasing it as soon as the long-paused turn resumed brought the pauses straight back. The time a turn was last seen paused during a hold is kept in the `meta` table (`held:<host>`), so a coordinator restart keeps it. Each heartbeat reports every unit's quota (`CPUQuotaPerSecUSec`) and the reply lists the turns to change (with their epochs) until it matches; macOS has no quota, so nothing changes there. The last running turn on a host is never paused. A pause sets the turn's unit to the least CPU weight (`systemctl --user set-property --runtime <unit> CPUWeight=1`), and resuming sets it back to the turn's own weight (100 for a turn started by a coordinator before 0.4.66): a paused turn gets only the CPU the others leave. It is not frozen, because a frozen turn can hold what other turns wait for: kache builds each crate once and the other turns that need it wait, up to 30 minutes, for that build. The reply lists the turns to pause or resume (with their epochs) until the agent reports them so. A paused turn is not a stall, and resuming it restarts its stall clock; its runtime limit keeps counting. Paused turns resume before anything new starts on the host. `wd queue` and `wd hosts` show each host's requested cores, the share of its CPU that was busy over the last heartbeat (`cpu=`), its load and paused turns (pressure is in `wd hosts --json`), and each running turn's CPU (cores used between its last two heartbeats), memory peak and whether it is paused.
- **Messages to a running turn** (`wd send` without `now`) are delivered into it: the coordinator posts each one to the agent (`Deliver`, with the epoch and the turn), which appends it to the turn's input, and claude reads it after its current tool call, in the same turn and session. The send answers `{"queued":n,"state":"delivered"}`. Each message has a uuid made from its id, so a resend is added once; it stays in the `sends` table until a `result` lists that uuid. A message the turn never read (refused because the input is closed, under 10% of the runtime is left, the runner is pi or the agent is older, or the turn ended or was stopped before claude got to it) stays there and becomes a follow-up (`"state":"queued"`). So a message sent as a turn ends reaches claude once, in that turn or the next. A message sent while the agent cannot be reached is offered again on later ticks.
- **Follow-ups** go through the same checks on their thread's host, and wait there for room. Messages sent to a thread that is still queued join its first turn, after the prompt. A send with `now` (`wd send --now`) to a running thread stops its turn as `cancel` would (new epoch, the agent stops the unit and its background work, nothing of that turn is pushed or reported), but the thread goes `idle` instead of ending, so the follow-up starts on the next tick and resumes the session in the same worktree. Its commits go out when the follow-up's turn ends. The message tells the session its previous turn was stopped.
- **One plan per tick:** each tick plans every start before it launches any: follow-ups first, then the queue in placement order, each planned start counted against its host (memory, CPU request, thread count, last start) before the next thread is checked. A start that fails keeps its room until the next tick.

A thread's priority can change in place until it ends (`POST /threads/<id>/priority`, `wd priority`), keeping the follow-ups queued for its first turn; cancelling it would drop them. On a running thread it decides which turn an overloaded host pauses last. A thread that fits nowhere stays queued, and later threads can still be placed past it on hosts it does not hold. `GET /queue` (`wd queue`) makes the same plan without starting anything and says, for each queued thread and each pending follow-up, why it has not started, so a thread that would start only if the one ahead of it did not says so (`memory 2952 MB free, needs 2048+2048`): each host's first failing check (the usage-limit hold among them) (`lacks label gpu`, `held for <thread>`, `doctor failed: bun: not found`, `memory 3000 MB free, needs 2048+2048`, …), and which host a thread holds (`holds worker-1`). `GET /hosts` lists each host's failing doctors (`doctorFailed`), and `GET /hosts?repo=<id>` (`wd hosts --repo`) adds `why`: the same check for a new thread of that repo on each host, `null` when it would start there. `null` means it starts on the next tick.

A host can carry several Claude subscription accounts: one `<name>.token` file each (from `claude setup-token`) in the agent's `accountsDir`, by default `accounts/` beside `agent.json`. `wd host install` copies the installing machine's `~/.config/wd/accounts/*.token` into the host's default `accounts/` (mode 600, replacing its copies; never to the installing machine itself). The agent lists their names, never the tokens, in its heartbeat (`wd hosts` shows them), and such a host needs no login of its own. A session-billed claude turn on it gets an account picked by the coordinator: the thread's last account while that one is free (so a follow-up keeps its prompt cache), else the free account used least recently, so new threads spread over the accounts. The agent puts `CLAUDE_CODE_OAUTH_TOKEN=$(cat <token file>)` in the run file, so the token is read when the turn starts and never written into it. pi turns, api-billed turns and hosts without tokens use the host's own login as before.

When an agent reports a `rate_limit_event` with status `rejected` and no overage allowed (an account with usage credits keeps working past its limit, reported as `overageStatus: allowed`), the turn's account (or, for a turn on the host's own login, every host login) starts nothing new until the reset time. Its threads go on under another free account; a host whose every account is held says `usage-limit hold: x until …, y until …` in `wd queue`. The hold is reported to the affected callers. A limit reset early (by the account owner) is not visible to wd: `DELETE /hold` (`wd hold --clear`) ends every hold, and `wd hold` shows them.

## Running a turn (agent)
1. Fetch or clone the mirror at `~/.wd/repos/<owner>__<repo>.git`, then create or reuse the worktree at `~/.wd/wt/<thread>`.
2. Builds run in the worktree, with the host's own tool config: a compiler cache (kache, sccache) is set up there, in `~/.cargo/config.toml` for cargo, not by wd. wd has no per-language settings.
3. Write `~/.wd/turns/<thread>-<epoch>-<turn>/run.sh`. It runs `claude` under `env -i` with this fixed environment:
   - HOME, USER, LOGNAME, `SHELL=/bin/bash`;
   - PATH: `path` from `agent.json`, or else the PATH an interactive login shell of the host user prints (`$SHELL -lic`, bash or zsh), read once when the agent starts, followed by the service's own. Tools that add themselves only in `~/.bashrc` or `~/.zshrc` (bun, nvm) are found this way;
   - a per-thread `TMPDIR` inside the worktree;
   - `WD_THREAD`, `WD_KEY`, and `WD_DEADLINE`: when the runtime cap stops the turn, in epoch seconds. The headless note tells the session to finish, push and report before it. The note also sets the report's shape for an orchestrator: the outcome and where it is first, then what changed and how it was verified, then what is left or blocked, with no preamble, narration or suggested next actions, over any output-style rules the user's own settings load. The note itself stays the same on every turn, because a system prompt that changed would lose the session's prompt cache;
   - `DISABLE_AUTOUPDATER=1`;
   - `CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0`, `BASH_MAX_TIMEOUT_MS` and `BASH_DEFAULT_TIMEOUT_MS` (both the turn's runtime; see below).
   - `CLAUDE_CODE_AUTO_COMPACT_WINDOW=200000`: the session compacts at 200k tokens instead of near the 1M window, since every call re-reads the whole context. The envFile may set another value.
   - `CLAUDE_CODE_SUBAGENT_MODEL=sonnet`: subagents and workflow `agent()` calls that name no model run on Sonnet, not on the thread's model (often Opus, to orchestrate). An explicit model still wins; the envFile may set another value.

   It never passes `GH_TOKEN`, `GITHUB_TOKEN` or `SSH_AUTH_SOCK`.
   A turn gets no `INVOCATION_ID` either (`env -i` leaves it out), and neither does any process the agent itself starts (`run` in `src/agent/config.ts`: the claude and pi probes, git, the PATH read): inside a systemd service it makes a rootless podman put a container it starts into the caller's cgroup, so the container would die with the agent service or the turn's unit.

   ```
   tail -f in.jsonl | claude -p --input-format stream-json --output-format stream-json --verbose (--session-id|--resume) <id>
     --setting-sources user --strict-mcp-config
     --settings '{"crossSessionInbound":"refuse",...,"ultracode":true}' --dangerously-skip-permissions --append-system-prompt <headless note> [--model m] [--effort e]
   ```

   The prompt is the first line of `in.jsonl`, a stream-json user message. claude reads that file as it grows, so a message the agent appends while it runs reaches the turn after its current tool call (`POST /deliver`). After each `result` it waits for more input; the agent ends the run by stopping the `tail` (pi turns read `prompt.txt` instead).
4. Start it:
   - **Linux:** as `systemd-run --user --unit wd-<thread>-<epoch>-<turn>` with `MemoryMax`, `RuntimeMaxSec`, `CPUQuota` and `CPUWeight`. CPU comes from the unit and memory from its cgroup, sampled every second, less its file cache (`memory.current` minus `active_file` and `inactive_file`: a build's cache reaches gigabytes, but the kernel drops it on demand and `MemAvailable` already counts it free; systemd's `MemoryPeak` would count it), plus what the turn started outside it: processes whose working directory is in the turn's worktree, and their descendants (an `hc run` terminal is started by the hc server, outside the unit). Those are measured every 5 s but not moved into the unit, so the unit's end does not kill work the thread left running on purpose, and the memory cap does not cover them.
   - **macOS:** in its own process group, with a wall-clock limit. The turn is that group and every descendant of it, since Claude Code runs each Bash command in a process group of its own; CPU and memory are sampled from all of them, and stopping the turn kills all of them. A process whose parent exits is reparented to launchd and drops out (a compiler cache's daemon, for one).

   Turns outlive agent restarts.
5. Tail `out.jsonl` from a saved byte offset. Lines can be any length; each is cut to 8000 characters after it is read, except a `result` line, which goes whole. Batches go to the coordinator, and the offset only moves forward to what the coordinator committed, so every event is stored once, with the time its batch arrived, until 3 days after the thread ends (the database uses incremental auto-vacuum, so the file shrinks). `GET /threads/:id/steps` and the `activity` in `GET /queue` summarise them: a tool call by its main input (`Bash: bun test`), text on one line, a result as `↳ ...`, a Workflow run's or background task's progress as `▸ <phase>: <summary>` (repeats collapsed) and its end as `↳ task completed: ...`. A turn stopped by the runtime cap fails with its last six steps in the reason, since a turn waiting on a workflow often has no final text. The agent closes claude's input once nothing but neutral lines (`tool_progress`, `command_lifecycle`, other `system` lines) has followed a `result` for two tail periods (2 s), no background task is open (a `task_started` without its `task_notification`), and every message in `in.jsonl` is listed in some result's `user_message_uuids` (a CLI whose results list none is closed without that check). claude then exits and the turn ends. A message delivered after the close is refused, so it becomes a follow-up. If claude is still up 30 s after the close, or 5 min after a result whatever its input (`doneQuietSec`), the agent stops it and the turn ends as a normal exit with that result, rather than as a stall 15 min later with its answer lost.
6. When the turn exits:
   - read the `result` line (`is_error`, result text, cumulative cost);
   - commit anything left uncommitted ("wd: uncommitted work at end of turn"), except untracked directories that hold a `CACHEDIR.TAG` (cargo's `target/` has one; wd has no per-language settings, so this is how it recognises build caches, and it does not walk them) and untracked files over 50 MB (GitHub refuses 100 MB) (a push of them is refused). Tracked changes and every other new file are committed. The turn report's `reason` names the paths left out. The commit is authored by the git identity the worktree has configured, like the worker's own commits (`wd <wd@localhost>` only when none is set);
   - if HEAD is ahead of its base, push it to the thread's branch, fast-forward only, using the token in `gitTokenFile`, even when the worker committed on a branch of its own. A push never rewinds or rewrites the branch: when origin's branch is ahead of HEAD (a commit pushed from elsewhere), nothing is pushed; when HEAD has diverged from it, or is on another branch and lacks commits the thread's branch has, HEAD goes to `<branch>-head` instead. Either way the turn end reports it as not pushed, with the reason. While a turn runs, this push also happens every 10 min, and heartbeats name the commit it last pushed;
   - send the turn end. It is retried until the coordinator accepts it.

The `/start` request returns at once; cloning and launching happen in the background. A launch failure becomes a `launch-failed` turn end.

## Reports and delivery
A report is a stored row for the submitting caller. One is written:
- when a turn ends: kind `turn`, with the thread now `idle`;
- when a thread reaches a final state: kind `final`;
- for events the caller should know about mid-thread: the host fell asleep, the usage limit is holding starts, or the thread is resuming after a host restart.

A report holds:
- state and host;
- `isError`;
- the final message, cut at 4000 characters, and `truncated` when it was cut (`GET /threads/:id?full=1` has all of it);
- branch, head SHA and whether it was pushed;
- the turn's cost and wall time;
- for failures, the reason.

A queued thread is wd working: it starts when a host has room. A thread still queued 15 min after it was submitted gets one `turn` report (state `queued`) only when no host can clear its wait by itself: the reason is `queued <n> min: ` and what `wd queue` says about it, such as a host under the disk floor (a deploy once sat 6 h behind it unseen), no host with the required label, a usage-limit hold, a host lost, draining or failing its doctor. While some host it could run on is only busy (thread slots full, memory, CPU requests, pressure or load, a paused turn, a hold for an earlier thread, a doctor not run yet), there is no report, even when other hosts are out for good: the busy host takes it when its turns end. A wait that later stops being one of those is reported then. On a host under the disk floor that is also full, `wd queue` names the disk, since that will not clear.

Reports stay until acknowledged. `GET /queue` lists in `silentCallers` (`wd queue`: "callers not reading reports") each caller whose oldest unacknowledged report is over 30 min old, with the count, `oldestUnackedReportSec` and whether a report stream or webhook is there for it now. `wd submit`'s warning only covers the moment of submitting. There are four ways to get them:
- **Webhook:** `PUT /callers/<name> {"webhook": url}`. Reports are POSTed with retries and backoff, and acknowledged on a 2xx.
- **SSE:** `GET /reports/stream?caller=` sends the unacknowledged backlog, then new reports as they come.
- **Polling or the CLI:** `GET /reports?caller=` or `wd reports --pending`. The caller acknowledges with `POST /reports/<id>/ack` or `wd ack`.
- **Plugin:**
  - `wd mcp` holds the SSE stream open and turns each report into a `notifications/claude/channel` event, with meta `{report, thread, state, kind, tag}`. Pushing never acknowledges, because Claude Code silently drops channel events when the session was started without a channel flag (`--channels plugin:wd@wd` where managed settings allow wd, else `--dangerously-load-development-channels plugin:wd@wd`). The agent calls `wd_ack` once it has acted on the report.
  - The tools are not in `wd mcp`, which lives as long as its session: it lists them with `GET /mcp/tools` and runs them with `POST /mcp/call` `{name, arguments, caller}`, which maps each tool onto a caller route. When the report stream reconnects (after a coordinator restart) it lists them again and, if they changed, sends `notifications/tools/list_changed`. So a new coordinator changes the tools of every open session; only a change to `wd mcp` itself needs the session restarted.
  - The plugin's `SessionStart` and `UserPromptSubmit` hooks add any unacknowledged reports to the context and acknowledge them, so a report that missed the channel arrives with the next prompt.

## Failure handling
| What happens | Result |
|---|---|
| Launch error (clone failed, `claude` missing, bad args) | `failed` with the error; never retried. Only the mirror's fetch, on a network error (a TLS cut, DNS, a timeout), is tried once more after 5 s inside the same launch |
| No heartbeat for `lostAfterSec` (default 120 s) from a Linux host, counted from the coordinator's own start at the earliest (its downtime is not the host's silence) | host `lost`; its threads `lost`; their turns are stopped when the host returns |
| No heartbeat from a macOS host | host `asleep`, with a non-final report; its threads become `lost` after `asleepLostSec` (default 6 h) |
| No events and no CPU use for `stallMin` (default 20 min) | turn stopped; thread `stalled`. A long build with no output still uses CPU, so it is not a stall, and neither is a paused turn. Under 0.05 cores is not use (a session idling on a hung command takes about 0.01), and `tool_progress` lines are not events (claude sends one every 30 s while any command runs, hung or not). A foreground Bash call that sets a `timeout` holds the stall off until its deadline (the time its `tool_use` arrived plus the timeout, at most `runtimeMaxSec`); its `tool_result` ends that. A command waiting on work outside the turn's cgroup (a docker container) shows neither events nor CPU, and a hung one is stopped `stallMin` after its deadline. A call without a `timeout` does not hold it off, though claude lets it run for the whole runtime (`turnEnv`'s default): a wait on a lock file nobody made held two turns and their unread messages for 90 min that way. The appended note tells the session to set a timeout on such a command. A hung command that spins the CPU is not a stall: only `RuntimeMaxSec` ends it. Messages delivered to a turn that ends without reading them are counted in the final report's reason, so the caller can send them again. The report carries the cost and text of the turn's last `result` (a session that answered, then waited on a background task) and the commit its last periodic push sent |
| Out-of-memory kill or `RuntimeMaxSec` reached | `failed` with the cause |
| The turn ended but a process it left (a cache daemon) outlived the unit's 10 s stop | the turn's own exit code counts: systemd's `timeout` Result there is the stop, not `RuntimeMaxSec` |
| Turn process vanished without exiting (host restart) | resumed once on the same host with "You were interrupted by a host restart"; a second time in a row gives `lost` |
| Agent restart | nothing: turns keep running and the tailer picks them up |
| Coordinator restart | nothing: agents buffer and resend events and turn ends; CLI and tool calls retry a refused connection for 20 seconds; the report stream reconnects |

## Cleanup
- **Release:** `release`, an expired TTL, or a final thread 24 h old makes the agent remove the worktree and its tmp dir. The branch on origin stays. A `release` writes no report: the caller asked for it. A TTL expiry does write a `final` one.
- **Orphan sweep:** at start and every 6 h, each agent asks the coordinator which threads are still live. It then removes worktrees and turn dirs that belong to no live thread, are more than 24 h old and have no running process. If the coordinator can't be reached, the sweep does nothing.

## Host checks
Every heartbeat (15 s) carries the agent's probe:
- OS, cores, total and available memory, free disk (below `diskMinPct`, default 5%, the host is refused);
- `claude --version`;
- a headless login check (and pi's, when configured), cached for an hour; a failing one is rechecked after 2, 4, 8 … minutes, at most hourly. On a host with account tokens it runs with the first account's token, the credential its session-billed claude turns use, so such a host needs no login of its own; its error then starts `account <name>:`. A failing check refuses only a host without accounts; `wd hosts` shows it as `login: …` either way. A usage-limit answer counts as a working login (the usage-limit hold covers it), so a limited subscription is neither probed again soon nor refused for api-billed turns. Each is a real model call of up to 120 s, so a heartbeat waits for one at most 5 s and otherwise carries the last result while the check finishes in the background: a slow check under load must not silence the host, or the coordinator declares it lost. `GET /probe` (doctor, install) waits for the real result;
- on Linux, lingering and cgroup v2.

A host with any problem is `refused`, and the reason is shown in `wd hosts`.

## API
All routes take `authorization: Bearer <token>`.
- **Caller routes** use `callerToken`:
  - `POST /threads`, `GET /threads?caller=`, `GET /threads/:id` (`?full=1`: `lastMessage` uncut, and `messages`, every turn's whole text);
  - `POST /threads/:id/send|cancel|release`;
  - `GET /reports?caller=&after=`, `GET /reports/stream?caller=`, `POST /reports/:id/ack`;
  - `PUT /callers/:name`;
  - `GET /hosts`: the state of every known host (config and registered), with its failing doctors; `?repo=<id>` adds `why` per host;
  - `GET /queue`: across all callers, the queued threads in placement order (with the start of each prompt) and pending follow-ups (with their text), each with why it waits; idle threads with their last message; and every host with its running threads, each one's latest step (`activity`), and for every repo why a new thread of it could not start there (`repos`, `null` when it could) (`QueueView` in `types.ts`);
  - `GET /threads/:id/steps?n=&turn=&after=`: a turn's recent steps, summarised from its stored events (`Steps`); pass the returned `next` as `after` for only newer ones (`wd tail`);
    A `task_progress` or `task_notification` line over 8000 characters arrives cut; its `description`, `summary` and `status` are read from the cut text, so a long Workflow line still shows a step.
  - `GET /repos`, `PUT /repos/:id`, `DELETE /repos/:id`: repos registered at runtime (see below). The id may contain `/`; the CLI URL-encodes it (`acme%2Fshop`);
  - `PUT /hosts/:name`, `DELETE /hosts/:name` (`wd host rm <host>`): hosts registered at runtime (see below);
  - `PUT /hosts/:name/drain`, `DELETE /hosts/:name/drain` (`wd host drain <host> [--undo]`): a drained host starts no new turn, follow-ups included, and keeps its running ones, so it can be rebooted once `wd hosts` shows `run=0`. The flag is kept in the database until undone.
- **Agent routes** use the host's token:
  - `POST /agent/heartbeat`, `POST /agent/events`, `POST /agent/turn-end`;
  - `GET /agent/threads?host=`.
- **Routes on the agent** (port 7781) use the host token: `POST /start|stop|release|doctor|deliver`, `GET /probe`.
- **`GET /healthz`** on the coordinator needs no token.

### Registering hosts and repos
Hosts and repos can be listed in `coord.json` or registered through the caller API; the coordinator keeps the registered ones in its database. The scheduler and the agent authentication read the merged set on every use, so a registration works at once, with no restart. When an id is in both, `coord.json` wins.
- `PUT /repos/:id` with `{url, defaultRef?, doctor?, requires?}` replaces the repo and returns it with `source` (`db`, or `config` when `coord.json` has the id, in which case nothing changes). `defaultRef` is `main` by default. Changing a repo clears its stored doctor results. `DELETE` removes it (409 for a `coord.json` repo). A thread already queued or idle for a removed repo fails with "no longer configured".
- `PUT /hosts/:name` with `{url}` (the agent's `http://host:7781`) generates a host token and returns `{name, url, token, source}`. A second `PUT` keeps the token and updates the url, but does not return the token; `{rotate: true}` replaces it and returns the new one. A token is only ever returned when it was just created or rotated. For a `coord.json` host it returns `{name, url, source: "config"}` (no token) and changes nothing. The caller token is an admin credential: it can register, rotate and repoint hosts. `DELETE` removes the registration and the host's state (409 for a `coord.json` host, or while a turn runs on it).
- `wd repo add|ls|rm` and `wd host install` use these routes.

## Installing
- `wd coord install <ssh-host|local>` and `wd host install <ssh-host|local>` (`src/cli/install.ts`) run on the machine you build from, through a `Target` that runs a shell command either over ssh or locally, copies a file, and builds the binary (`bun build --compile` for the target's OS and arch, from the source checkout). Tests replace the `Target`.
- Both install `~/.local/bin/wd`, write the config unless it exists, and install and start a service: `wd-coord`/`wd-agent` systemd user units on Linux (with lingering), `wd.coord`/`wd.agent` LaunchAgents in the `gui/<uid>` domain on macOS.
- `coord install` writes `coord.json` with a random `callerToken` and `listen` on the machine's Tailscale IPv4 (else `127.0.0.1`), port 7780, waits for `/healthz`, and writes the local `client.json` (`url` and `token`, no `caller`: a fixed one would share one inbox across all sessions) unless it exists, in which case it warns if that file or `WD_CLIENT_CONFIG` names a different coordinator.
- `host install` checks what it can refuse (loopback coordinator url, no Tailscale address and no `--agent-url` on a remote host, no client config) before it registers anything, then registers the host with `PUT /hosts/<name>` (with `rotate`, so it gets a token) using the client config (`--coord-url` and `--host-token` skip that), picks the `claude` path and PATH from the host's login shell (bash or zsh, plus `/opt/homebrew/bin`, `/usr/local/bin` and `~/.local/bin` when they exist), writes `~/.config/wd/git-token` from `gh auth token` when the host has no `--git-token-file` and gh is logged in, writes `agent.json` (listen on the Tailscale IPv4, else loopback for `local`), writes `~/.config/wd/client.json` on a remote host that has none (the coordinator url and caller token, no `caller`), and then waits for the host to be `ok`.
- `wd init-local <dir>` writes `coord.json` (with the host `local` listed in it), `agent.json` and `client.json` for a one-machine instance on `127.0.0.1`, and prints how to run `wd coord --config` and `wd agent --config` (backgrounded with `nohup`, or in two terminals).

## Configuration
**Coordinator:** `~/.config/wd/coord.json`, the path in `WD_CONFIG`, or `wd coord --config <file>`. Only `callerToken` is required.

| Key | Default | Meaning |
|---|---|---|
| `listen` | `127.0.0.1:7780` | address to bind |
| `db` | `~/.local/share/wd/wd.sqlite` | database file |
| `callerToken` | required | token for submitters |
| `hosts.<name>` | | `{url, token, labels?, maxThreads?}`; labels and `maxThreads` normally come from the agent. Optional: hosts can be registered through the API |
| `repos.<owner/name>` | | `{url, defaultRef, doctor?, requires?}`. Optional: repos can be registered through the API |
| `floors` | `{diskFreePct: 15, memReserveMb: 2048, loadPerCore: 1.5, pressureStart: 40, pressurePause: 80, pacingSec: 60}` | placement floors and overload control |
| `tickMs`, `lostAfterSec`, `asleepLostSec`, `stallMin`, `runtimeMaxSec` | 5000, 120, 21600, 20, 14400 | timings |

**Agent:** `~/.config/wd/agent.json`, the path in `WD_AGENT_CONFIG`, or `wd agent --config <file>`.

| Key | Default | Meaning |
|---|---|---|
| `name`, `coordUrl`, `token` | required | must match the coordinator's `hosts` entry |
| `listen` | `0.0.0.0:7781` | `host install` binds it to the host's Tailscale address |
| `claude` | `claude` | path to the CLI |
| `labels` | `[]` | labels threads can require, besides the host's name |
| `maxThreads` | none | optional cap on concurrent turns; without it memory decides |
| `dataDir` | `~/.wd` | mirrors, worktrees, turns |
| `gitTokenFile` | | GitHub token used for pushes |
| `envFile` | | KEY=value lines added to every turn's environment; `*_API_KEY` entries only for threads with `--billing api` (see below); keep it mode 600 |
| `pi` | | the pi coding agent, for threads submitted with `--runner pi` |
| `piProbe.model` | | model for the pi readiness check, e.g. `deepseek/deepseek-flash` (pi reads its own `~/.pi/agent/auth.json`, so no key goes in the turn environment) |

A thread submitted with `--runner pi` (CLI or MCP) runs as `pi -p --mode json --approve --no-mcp --session-id <id>` with the same worktree, prompt-file and env-file plumbing as a claude thread; its model is pi's `provider/id[:thinking]` form (e.g. `deepseek/deepseek-flash` or `anthropic/claude-sonnet-5-5:high`). The outcome of a pi turn is its last `turn_end` event (final message, usage, stop reason). A host serves a pi thread only when its pi probe passes, and a claude thread only when the claude login works — the host itself is refused only when neither runner is ready.

Background work outlives the reply: `claude -p` waits for background Bash, background agents and Workflow runs, and gives the session a new turn for each result. The turn ends when nothing runs in the background any more, and its last result is the turn's outcome. `claude -p` waits only 10 idle minutes for agents and workflows by default, so wd sets `CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0`: the turn's `RuntimeMaxSec` is the only limit. `BASH_MAX_TIMEOUT_MS` and `BASH_DEFAULT_TIMEOUT_MS` are both the turn's runtime, so a command may run as long as the turn whether or not it sets a timeout (but one without a timeout that sits with no CPU for `stallMin` is stopped as stalled, see the failure table above). The default applies to background commands too: at 30 min it killed a gate run started in the background without one. The appended note tells the session this, so it doesn't poll. Every claude thread runs with the `ultracode` setting on, so it may split its work into a Workflow (agents per part, a model per stage) without its prompt asking for one; the note asks it to size the workflow to the task and to the deadline, and to name every agent's model rather than rely on the default. A model without ultracode (Haiku) ignores the setting. A Workflow run is a background task (`task_started` with `task_type` `local_workflow`, then `task_notification`), so the input stays open while it runs, and its `task_progress` lines count as activity for the stall rule.

A thread's `effort` (`low` to `max`, optional) becomes claude's `--effort` or pi's `--thinking`; without one, the host's own settings for the model apply. The model and effort hold for the whole thread: how a task is split up inside it (subagents, a workflow) is the session's choice, which the caller's prompt may steer (size, per-stage models).

Billing is `session` by default: the runner's stored subscription login pays. For claude every `*_API_KEY` from the envFile is dropped from the turn environment (so the stored OAuth credential pays), and the login check runs the same way, so it checks the subscription itself; for pi on an `anthropic/*` model no `--api-key` is passed (pi's own auth store pays). `--billing api` bills a thread to the envFile's keys instead: they join the turn environment, and a pi `anthropic/*` model gets `--api-key` from `ANTHROPIC_API_KEY`. The coordinator always sends the setting, because agents before 0.4.11 read a missing one as `api`. A thread's billing can change in place (`POST /threads/<id>/billing` with `{billing}`, `wd billing <id> api|session`); a running turn keeps the billing it started with, and the next turn takes the new one. The usage-limit hold only ever blocks session-billed starts: an api-billed thread never arms it and never waits on it.
| `path` | the login shell's PATH | PATH for doctors and turns |
| `autoUpdate` | true | update to the coordinator's release (see below) |
| `diskMinPct` | 5 | below this % free disk the host is refused |

**Agent updates:** each heartbeat reply carries the coordinator's version. An agent on an older release downloads that release's binary for its platform from GitHub (`WD_RELEASES` overrides the base URL), checks it prints the version, renames it over its own binary and exits; systemd or launchd starts the new one, and running turns carry on. It waits while a worktree is being prepared, and a failed download is retried 10 minutes later. Agents run from source, and agents with `"autoUpdate": false`, never update. So deploying a release is `wd coord install`; the hosts follow within a heartbeat.

**Client:** `~/.config/wd/client.json` `{url, token, caller}` (or the file named by `WD_CLIENT_CONFIG`), or `WD_URL`, `WD_TOKEN` and `WD_CALLER`, which win over the file. With no caller set, it is `<hostname>:<name>`, where the name is `CLAUDE_PROJECT_DIR`'s last part, else the cwd's. The plugin's SessionStart hook (`wd reports --hook --event SessionStart`) writes `export WD_CALLER=<that caller>` to `CLAUDE_ENV_FILE`, so the session's Bash commands keep the session's inbox after a `cd`. `POST /threads` answers `listening: false` when no report stream or webhook is there for the caller, and `wd submit` then warns on stderr that the reports will sit unread. The installers do not write a `caller`.
