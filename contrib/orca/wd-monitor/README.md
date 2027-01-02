# WD Monitor for Orca

An Orca plugin that shows what wd is doing. It only reads: it cannot cancel, release or drain anything.

- **Status bar:** what runs, what is queued and which account is held. It is coloured when something needs you. Click it for the panel.
- **Panel:** what needs attention, each host with its memory and the threads running on it, waiting work with the reason, accounts, and idle worktrees per host.
  - A thread shows its state, how long it has run, its latest step, and the memory it uses now, what wd keeps for it in all (used or not) and its cap. Click it for more.
  - A host's memory bar has four parts: used (by anything), reserved for running threads but not used yet, kept free (wd's floor and the room for a command to grow), and left to place. They are the coordinator's own numbers from `GET /queue`. One it does not send shows as unknown.
  - A host that does not answer shows the age of its last reading.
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
