# wd · Work Distributor

Run coding agents and shell commands across your own Linux and macOS machines. Submit a job once and let **wd** find a host with room, run it in a fresh Git worktree, and deliver the result to your inbox.

[Install](#install) · [Try it locally](#try-it-on-one-machine) · [Connect machines](docs/guide.md#setup) · [CLI reference](docs/guide.md#cli) · [Examples](docs/examples.md)

```sh
# On a configured queue, run a test suite and review a commit on the same revision.
wd submit acme/shop "bun install && bun test" --runner command --ref "$SHA"
wd submit acme/shop "Review this commit against its parent." --runner codex --verdict --ref "$SHA"
wd queue
```

Let WD choose the worker and [learn memory use](docs/guide.md#choosing-command-memory). Keep the command stable and put the revision in `--ref`. Use a portable checkout with verified inputs. Request an existing capability only when essential.

Use a registered repository and set `SHA` to the full commit hash. Each job gets its own report. Neither of these jobs pushes a branch.

| What you want | Runner | What comes back |
| --- | --- | --- |
| Fix a bug and ask for follow-up changes | Claude Code (default), Codex or pi | A reply and a work branch you can inspect |
| Review a specific commit | Claude Code or Codex with `--verdict` | An approve or reject verdict with the commit and findings |
| Build, test or run a script | Bash with `--runner command` | Exit status and the end of the output |

> [!IMPORTANT]
> Workers run as the host user. A Git worktree separates checkouts but provides no security sandbox. Use trusted callers and repositories, and keep WD on a private network. [Worker permissions](docs/guide.md#what-a-worker-session-gets)

## Install

With Homebrew on macOS or Linux, run

```sh
brew tap blackveilprecision/wd https://github.com/blackveilprecision/work-distributor
brew install blackveilprecision/wd/wd
```

Or download the [latest release](https://github.com/blackveilprecision/work-distributor/releases/latest) for Linux or macOS (arm64 or x64). Make the binary executable and put it on your `PATH` as `wd`.

<details>
<summary>Build from source with Bun 1.3 or newer</summary>

```sh
git clone https://github.com/blackveilprecision/work-distributor
cd work-distributor
bun install && bun run build
export PATH="$PWD/dist:$PATH"
```

From a checkout, the installers build binaries for the target machines. An installed WD copies itself to matching platforms and uses the same release for other platforms.

</details>

## Try it on one machine

Run a command against a temporary local Git repo. This trial uses Git, Python 3 and WD on macOS or [Linux with systemd](docs/guide.md#requirements). It needs no GitHub account, model login or installed WD service.

On Linux, [host checks](docs/how-it-works.md#host-checks) require cgroup v2 and a systemd user session with lingering enabled. Check for `/sys/fs/cgroup/cgroup.controllers` and run `loginctl show-user "$USER" -p Linger`. If it says `Linger=no`, `loginctl enable-linger` enables it beyond this trial. Use `loginctl disable-linger` afterward only if you changed it and no other service needs it.

**1. Start a private queue.** Use a fresh shell for the trial. The coordinator and agent listen on loopback ports 17780 and 17781. The Python step disables model login probes only in the trial.

```sh
D=$(mktemp -d)
unset WD_URL WD_TOKEN
export WD_CLIENT_CONFIG="$D/client.json"
wd init-local "$D"
python3 - "$D/agent.json" <<'PY'
import json, pathlib, sys
path = pathlib.Path(sys.argv[1])
config = json.loads(path.read_text())
config.update(claude="/usr/bin/false", codex="/usr/bin/false")
path.write_text(json.dumps(config))
PY
wd coord --config "$D/coord.json" >"$D/coord.log" 2>&1 &
coord_pid=$!
wd agent --config "$D/agent.json" >"$D/agent.log" 2>&1 &
agent_pid=$!
```

**2. Give the queue a repo.** After a few seconds, run `wd hosts` and look for `local` with status `ok`. Claude and Codex will be unavailable by design. If the host fails to register, check `$D/coord.log` and `$D/agent.log` for errors such as occupied ports.

```sh
git init -q -b main "$D/demo"
git -C "$D/demo" -c user.name=Demo -c user.email=demo@example.org -c commit.gpgSign=false commit -q --allow-empty -m "First commit"
wd repo add trial/demo --url "file://$D/demo"
wd submit trial/demo 'git log -1 --format=%s' --runner command
wd reports --wait
```

**3. Read the result.** Look for `"state":"done"` and `First commit` in the report. Run `wd ack <report-id>` with the report’s numeric ID after reading it. If the job stays queued, `wd queue` explains why. See [placement and resource limits](docs/how-it-works.md#placement).

**4. Stop the trial.** Once the job finishes, run the following in the same shell. The printed directory contains the repo, logs, queue database and trial tokens. Delete that directory when finished and close the trial shell.

```sh
kill "$agent_pid" "$coord_pid"
wait "$agent_pid" "$coord_pid"
echo "$D"
```

Ready for a coding task? Try a [Claude session with a local branch push](docs/guide.md#try-it-on-one-machine) or [install WD across machines](docs/guide.md#setup).

## How it works

```mermaid
flowchart LR
    caller["CLI · plugin · service"] -->|submit| coord["Coordinator · SQLite"]
    coord -->|dispatch| linux["Linux agent"]
    coord -->|dispatch| mac["macOS agent"]
    linux & mac -->|results| coord
    coord -->|report| caller
```

- **Placement.** The coordinator checks runner availability, required labels, repo checks and capacity. Use `wd hosts --repo acme/shop` to see which hosts qualify.
- **Follow-ups.** WD calls a job a *thread*. For an interactive coding thread, `wd send <id> "Add a regression test"` continues in the same worktree. `wd release <id>` removes the worktree and leaves the pushed branch in place.
- **Delivery.** Use `wd reports --wait` for the next pending report, the [Claude Code plugin](docs/guide.md#from-a-claude-code-session-plugin) for session notifications, or a [webhook](docs/guide.md#from-a-service) for a service. Reports stay pending until acknowledged.

You decide what to retry, open as a pull request or merge. See [scheduling and failure handling](docs/guide.md#how-it-works) and the [protocol and configuration reference](docs/how-it-works.md).

## More ways to use WD

- [Worked examples](docs/examples.md) pair CLI commands with plugin calls.
- [Orca listener](contrib/orca/README.md) and [T3 listener](contrib/t3/README.md) wake an idle session when its reports arrive.
- [WD Monitor](contrib/orca/wd-monitor/README.md) shows wd in Orca: what runs, what waits and why, and what needs you.
- [Herdr panel](contrib/herdr/README.md) shows the live queue and host activity.

[Contributing](CONTRIBUTING.md) · [Development rules](AGENTS.md) · [MIT license](LICENSE)
