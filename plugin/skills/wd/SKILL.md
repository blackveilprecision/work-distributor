---
name: wd
description: Run Claude Code or Codex threads, code reviews and plain commands on other hosts through wd (work distributor). Use when work should run in the background on another host, or when a wd report arrives.
---

# wd: submit and move on

wd queues a thread (repo, ref, prompt), runs it on a host that has room, and pushes a report back to you.

## Submitting
- Call `wd_submit` with `repo` (a registered repo id) and a self-contained `prompt`. The worker sees nothing of this conversation.
- It returns `{id, position}` at once. Then go back to your own work.
- A queued thread is normal: it starts when a host has room. Submit each unit as soon as it is unblocked; never hold work back until a host has room, and don't report host load or queue position to the owner. A `queued` report comes only when the wait cannot clear by itself (disk floor, no host with the label, usage-limit hold, host lost or draining): that one needs acting on.
- Do not poll, loop or wait for a result. There is no waiting tool, and `wd_status` is not needed to get a result. Nor is a shell loop or `wd reports --wait` in this session: reports reach it by the channel or, without the channel, by the hook at the next prompt. `wd reports --wait` is for an external caller that has neither (README, Waiting for reports).
- A check-in on a long turn is fine: about every 20 min while a turn runs longer than expected, one `wd_queue` call; each running thread shows its latest step. Steer with `wd_send` (`now` if it is wasting time) only when that step contradicts the task; otherwise do nothing. Space check-ins out when they find nothing.
- Set `tag` to your own label so you can match reports to tasks. Set `requires` only when a host label is really needed.
- `runner` picks what runs it: `claude` (default), `codex`, `pi`, or `command` (the prompt run with bash, no model: use it for a build or test run; needs `memory`). `verdict: true` (claude, codex) makes a review answer with approve or reject and its findings. Commands and verdicts run once and push nothing; `once` (one turn, no sends, no resume after a lost host) and `noPush` (commits never leave the host) can be set on their own.
- A good prompt pins `ref` to a commit, spells out setup, makes the proof part of the task, and ends with "FINAL message is the report, under N chars: ...". Examples: docs/examples.md in the wd repo.

## Reports
- When a turn ends or a thread reaches a final state, a report arrives by itself as a `<channel source="wd">` event
  (meta: report, thread, state, kind, tag). It carries the result text, branch, head SHA, a note when it was pushed, cost, and the reason for failures.
- The channel exists only in a session started with a channel flag (`--channels plugin:wd@wd`). If it is not active, the same reports are added to your context on your next prompt (hook) or via `wd_inbox`.
- After acting on a channel report or one read through `wd_inbox`, call `wd_ack` with its report id. Reports shown by the hook are already acknowledged. An unacknowledged report is shown again on your next prompt.

## Thread states
- `idle`: a turn finished; the worktree is kept. Continue with `wd_send`, or free it with `wd_release`.
- A `wd_send` to a running Claude thread reaches its turn after the current tool call (state `delivered`); one the turn can no longer take, and any send to a running Codex or pi thread, waits for the turn to end (state `queued`). A thread that runs once (`once`, a command, a verdict) takes no messages (409). With `now: true` it stops that turn (and its background work) and starts at once in the same session: use it when the thread is going the wrong way or waits on something that will never finish.
- `done`, `cancelled`: finished.
- `lost`, `failed`, `stalled`: wd never retries. Read the reason, then decide: `wd_send` goes on in the same session and worktree (kept for its ttl, default 6 h; say what to do differently, such as using less memory after an `oom`; not for a `once` thread or one already released), `wd_submit` starts over, `wd_release` frees it.
- `wd_cancel` stops a thread; wd then frees its worktree when it can (for example not while frozen or with its host unavailable, or if unsaved work keeps it). `wd_release` refuses a queued or running thread (409: cancel it first). Release threads you no longer need; a pushed branch stays.

## Limits
- wd does not open PRs, merge or review. It pushes the work branch to origin; what happens next is yours. Check `pushed` in the JSON report (a reason is not guaranteed): uncommitted changes are never pushed, `noPush`, command and verdict threads push nothing, and a diverged HEAD may land on `<branch>-head`.
