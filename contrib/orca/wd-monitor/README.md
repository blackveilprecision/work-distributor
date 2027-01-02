# WD Monitor for Orca

An Orca plugin that shows what wd is doing. It only reads: it cannot cancel, release or drain anything.

- **Status bar:** what runs, what is queued and which account is held. It is coloured when something needs you. Click it for the panel.
- **Panel:** each host with its memory and the threads running on it, waiting work with the reason, accounts, and idle worktrees per host. Every row opens for more, by click or keyboard. What is normal is left out, and a problem shows once, where it is: a lost host comes first in the list, and only what belongs to no host or thread has a section above it.
  - A thread shows how long it has run, its project, its latest step, and its memory: used now / reserved for it in all. It shows a state only when it is quiet, paused or out of contact. Its runner, cap, peak and steps are in the detail.
  - A host's memory bar has four parts: used (by anything), reserved for running threads but not used yet (the `+` under the bar), kept free (a safety margin, which is wd's floor, and room for a command to grow), and left to place. They are the coordinator's own numbers from `GET /queue`. One it does not send shows as unknown. The detail splits kept free in two and adds cores, disk, and what wd's own threads use and have reserved in all, used or not; a low disk also shows on the host.
  - A host that does not answer shows when it was last seen, and is one line when nothing runs there.
  - Waiting work shows one reason; the reason of each host is in the detail.
- **Desktop notifications**, once per problem:
  - a host is lost outside its schedule;
  - no Claude account is usable;
  - a host is low on disk;
  - a running thread has had no new step for a while;
  - no host can take a queued thread, five minutes after it was submitted.

## Install

The memory kept free, left to place and kept per thread need a coordinator newer than 0.4.92; with an older one they show as unknown.

It needs Orca 1.4.248 or later and a working `wd` client on the same machine: it reads the coordinator's address and token from `~/.config/wd/client.json`.

```sh
orca plugin install contrib/orca/wd-monitor
```

After a new wd release, `orca plugin update local.wd-monitor` copies the folder again.

Orca shows the access the plugin asks for before it runs. The limits for a quiet thread and a low disk, and a switch for notifications, are in the plugin's settings.

When the coordinator cannot be reached, the status bar and the panel say so, but there is no notification.

## Change it

`src/model.ts` decides what is shown and what is an alert; its tests are in `test/wd-monitor.test.ts` at the root of this repo.

```sh
orca plugin validate contrib/orca/wd-monitor
bun test test/wd-monitor.test.ts
```
