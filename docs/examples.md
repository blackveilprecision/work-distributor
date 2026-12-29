# Working with wd: examples

These come from real sessions that used wd to build, review and deploy a web app. Names, IDs and project details are fictional. The
repo here is `acme/catalog`. The hosts have the labels `linux` and `deploy` (only the deploy host has the production
credentials).

Most of the time you don't call wd yourself. You ask your Claude Code session (with the plugin) to farm work out, and it
uses the `wd_*` tools as shown below. Each example shows the tool call first, then the same thing on the CLI.

## The loop

1. **Submit** a thread with a self-contained prompt, then carry on with other work.
2. A **report** arrives when the turn ends. The session reads it and acts on it.
3. Then one of these:
   - **send** a follow-up to the same thread: same session, same worktree;
   - **release** the thread once you're done with it (the branch stays pushed);
   - when it ended `failed`, `lost` or `stalled`, **send** to go on in its worktree (kept for its `ttl`), or **submit again**
     to start over. wd never retries by itself.
4. **Ack** each report once it's handled.

In those sessions, about 130 submits led to 90 follow-ups and 120 releases. Sending a follow-up to an idle thread is
normal, and so is releasing every thread you finish with.

## 1. Hand off a small fix

```json
wd_submit {
  "repo": "acme/catalog", "ref": "aabb0001", "model": "sonnet", "effort": "medium",
  "size": "small", "requires": ["linux"], "tag": "receipt-realpath",
  "prompt": "Small test fix for acme/catalog, from main aabb0001.\n\nSetup: `bun install --frozen-lockfile`.\n\nThe bug: ..."
}
```

The whole prompt:

```text
Small test fix for acme/catalog, from main aabb0001.

Setup: `bun install --frozen-lockfile`.

The bug: `src/server/receipt.test.ts`, test "prints the file's inode", fails when TMPDIR goes through a symlink.
/proc/self/fd reports the resolved path, so the regex at line 35 (built from `file`) doesn't match.

Fix it at the root, in the test: resolve `root` with `realpathSync`. Don't loosen the assertions. If the report itself
should print the resolved path, say so, and fix whichever side is wrong.

Prove it:
1. Run the test with TMPDIR reached through a symlink you make. It must fail before the fix and pass after.
2. Remove the link and directory you made, and only those.
3. Run `bun run check` on the final head, and time it.

Commit (stage the file by name), push, and open a PR against main.

FINAL message is the report, under 1200 chars: the PR number, the head, the before/after runs and the check result
with its time.
```

What makes it work:
- **`ref` is a commit**, not `main`, so the worker starts from exactly what you looked at.
- **Setup** is spelled out, because the worktree is fresh.
- **The proof is part of the task:** fails before, passes after, plus the project's check.
- **The final message is the report:** give it a size limit and say what goes in it. That text comes back to you as
  the report's `message`.
- The worker sees nothing of your conversation. Everything it needs is in the prompt or in files at `ref`.

The thread pushes to `wd/<thread id>` (or `--branch`). Whether it opens a PR is up to the prompt: wd itself only pushes.

CLI, with the prompt in a file:

```sh
wd submit acme/catalog - --ref aabb0001 --model sonnet --effort medium --require linux --tag receipt-realpath < prompt.md
```

## 2. An independent review

Reviews are read-only threads, pinned to the head under review:

```json
wd_submit {
  "repo": "acme/catalog", "ref": "aabb0002", "model": "opus", "effort": "high",
  "requires": ["linux"], "tag": "review-202",
  "prompt": "Independent code review of PR #44 ... Review the diff aabb0003..aabb0002. Read only; do not commit, push or comment on the PR. ..."
}
```

The prompt names:
- what to read first: CLAUDE.md, the design doc's sections, the files involved;
- the intended behaviour, in three bullets;
- what to look for, including "whether the tests would catch a regression (mutate the code and revert)";
- which checks to run, and that the report should give the head they ran on;
- the report's shape: "FINAL message is the report, under 2500 chars: findings ranked blocking, should-fix and nit,
  each with file:line, a failure scenario and a fix; what you ran and the results; what you did not check."

For a big diff (60 files), submit two reviews on the same ref with different tags (`catalog-review-a`, `catalog-review-b`).
Each prompt says which half of the files is its own and that "a second reviewer covers the other half".

## 3. A report arrives: follow up on the same thread

A builder thread (`aabb0004`) finished its turn and is `idle`, with its worktree kept. Meanwhile the review came back.
The session passes the findings on with `wd_send`:

```json
wd_send {
  "thread": "aabb0004",
  "text": "The review of #43 (on aabb0005) found nothing blocking: 3 should-fix and 4 nits. Fix them all, then merge origin/main (now aabb0001) with a normal merge commit. No rebase, no force-push.\n\nShould-fix:\n1. ..."
}
```

```sh
wd send aabb0004 "The review of #43 found nothing blocking ..."
```

Other follow-ups from the same sessions:
- "main is now aabb0006 (#40 merged). Merge origin/main into wd/aabb0004 with a normal merge commit, then push.
  Re-run the check on the new head and time it."
- "I read the fix diff and it's good; no re-review needed. One step left before merge: ..."

A follow-up resumes the same session, so the worker still has its earlier context. Don't repeat the first prompt; say
what changed and what to do now. If you send while a turn is running, the turn reads the message after its current tool call and carries on with it; if the turn is already ending, the message becomes a follow-up turn. To redirect a thread that is going the wrong way, or one waiting on a hung command, send with `"now": true` (`wd send --now`): wd stops the turn and starts the follow-up at once in the same session.

Then ack the report: `wd_ack {"id": <id>}`, or `wd ack <id>`.

## 4. When a thread stops to ask

A deploy thread stopped because the list of services it would ship didn't match the one in its prompt. Its report
says so, and the thread is `idle`. Answer it the same way:

```json
wd_send {
  "thread": "aabb0007",
  "text": "You were right to stop. My expected list was wrong: catalog triggers on `services/inventory/**` by design, so inventory + catalog is the correct list.\n\nProceed:\n1. Check out origin/main aabb0001.\n2. Confirm the dry run lists exactly inventory and catalog.\n3. ..."
}
```

Prompts that ask the worker to stop and report when something doesn't match, instead of guessing, make this possible.

## 5. Urgent work on one particular host

A deploy has to run on the host that holds the production credentials, ahead of everything else:

```json
wd_submit {
  "repo": "acme/catalog", "ref": "aabb0008", "model": "sonnet", "effort": "high",
  "requires": ["deploy"], "priority": true, "tag": "deploy-45",
  "prompt": "Deploy PR #45 ..., then prove the live catalog still works. Main is aabb0008. The last deployed commit is aabb0006. ..."
}
```

- `requires` limits it to hosts with that label (`wd hosts` lists the labels). Use it for work that needs the host's own GitHub login (tags, releases, `gh` calls) too: workers have no GitHub token in their environment, but git and `gh` use the host user's login where there is one.
- `priority` places it before threads without it. To raise a thread that's already queued, use
  `wd_priority {"thread": "...", "priority": true}`.

## 6. Something is stuck

A thread has sat queued for hours with no turn. Find out why before changing anything:

```sh
wd queue      # each queued thread and why it waits: no host with the label, host full, usage-limit hold
wd hosts      # each host's state, load, memory, running count and labels
wd status <id>
```

If it can't be placed as asked (for example, the only host with its label stays busy), cancel it and submit again with
other options:

```sh
wd cancel aabb0009
wd submit acme/catalog - --ref ... --require linux --tag catalog-builder < prompt.md
```

To see what a running turn is doing without interrupting it: `wd tail <id>`.

## 7. Clean up

Release every thread you're done with:

```json
wd_release {"thread": "aabb000a"}
```

```sh
wd release aabb000a
```

This removes the worktree; the pushed branch stays. Idle, failed, stalled and lost threads also lose it by themselves after `ttl` hours (default 6).
Releasing writes no report.

## Running many threads from one session

A session that runs many threads at once (an "orchestrator") worked best with these habits:
- **Never poll.** Submit, then end the turn or do other work. Reports wake the session (with the channel) or show up on
  the next prompt. A loop over `wd status` or `wd reports --wait` inside a plugin session only burns context; without the channel the hook shows them at the next prompt, and `wd reports --wait` is for an external caller that has neither (README, Waiting for reports).
- **Check in on long turns, rarely.** wd reports dead, lost and stalled threads itself; it cannot tell busy from
  busy on the wrong thing. About every 20 min while a turn runs longer than expected, look once at `wd queue` (each
  running thread's latest step) and steer with `wd send` (`--now` if it is wasting time) only when that contradicts
  the task. Space check-ins out when they find nothing.
- **Keep a status file**: for each thread, its id, tag, host, branch and what it waits on, rewritten after every
  report. The session's context fills up; the file doesn't.
- **Split work into independent units**, each with its own base ref, the files it owns, a done-when and a check
  command. Land a shared interface first, then fan out the units that depend on it.
- **Review in a separate thread.** A fresh session reading the diff catches what the builder talked itself into.
- **The caller owns merging.** wd pushes branches. PRs, merges and deciding whether a failed thread runs again stay with
  the session that submitted it.
