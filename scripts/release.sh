#!/usr/bin/env bash
# scripts/release.sh [<version>] [--deploy <coordinator ssh host>]
#
# Publishes the release for package.json's version, run on a Mac: GitHub's hosted macOS runners are too scarce to rely on,
# so the macOS binaries are built and signed here. Publishing the release starts .github/workflows/release.yml, which adds
# the Linux binaries and SHA256SUMS and commits Formula/wd.rb to main; this waits for it.
#   <version>          first sets package.json's version, commits that ("wd <version>") and pushes it to main.
#   --deploy <host>    then runs `wd coord install <host>` and changes the hosts one step at a time: first one host that can
#                      take a job (the coordinator's own when it can) is told to update and must end a one-line smoke
#                      thread without error; then the other hosts that are ok do the same together. Hosts not ok are named
#                      with the command to run when they are back; draining or reserved ones and those without a claude
#                      login are updated without a smoke thread. Smoke threads are priority threads with 30 min, so on a full host they take the first free
#                      slot. It stops at the first failure, with the hosts not reached still on their release, and prints
#                      the way back.
set -euo pipefail
cd "$(dirname "$0")/.."

want="" deploy=""
while [ $# -gt 0 ]; do
  case "$1" in
    --deploy) deploy="${2:?--deploy needs the ssh host of the coordinator}"; shift 2 ;;
    -*) echo "unknown option $1"; exit 1 ;;
    *) want="$1"; shift ;;
  esac
done

[ "$(uname -s)" = Darwin ] || { echo "run this on a Mac (it builds and signs the macOS binaries)"; exit 1; }
# The macOS binaries are built here and the Linux ones by release.yml: both must use the same bun (1.3.14 binaries cut piped stdout at 64 KB).
pin=$(sed -n 's/.*bun-version: //p' .github/workflows/release.yml)
[ "$(bun --version)" = "$pin" ] || { echo "local bun is $(bun --version), release.yml pins $pin: upgrade bun first"; exit 1; }
[ -z "$(git status --porcelain)" ] || { echo "the working tree is not clean: commit the change first"; exit 1; }
[ "$(git rev-parse --abbrev-ref HEAD)" = main ] || { echo "not on main"; exit 1; }
git pull -q --rebase origin main

if [ -n "$want" ]; then
  [[ "$want" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "version must look like 1.2.3, not $want"; exit 1; }
  bun -e 'const f = Bun.file("package.json"), j = await f.json(); j.version = process.argv[1]; await Bun.write(f, JSON.stringify(j, null, 2) + "\n")' "$want"
  git commit -q -m "wd $want" package.json
  git push -q origin main
fi

v=$(bun -e 'console.log((await Bun.file("package.json").json()).version)')
git fetch -q origin main
[ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] || { echo "HEAD is not origin/main: push or pull first"; exit 1; }
if gh release view "v$v" >/dev/null 2>&1; then echo "v$v is already released: bump version in package.json"; exit 1; fi

bun install --frozen-lockfile
bunx tsc --noEmit
bun test

rm -rf dist/release && mkdir -p dist/release
for t in darwin-arm64 darwin-x64; do bun build --compile --target=bun-$t src/main.ts --outfile dist/release/wd-$t; done
# shortcut: bun (1.3.14 and 1.4.5) --compile leaves a 60 MB .<hash>.bun-build in the cwd per build; drop this once bun stops.
rm -f .*.bun-build
# Apple silicon runs only signed binaries; an ad-hoc signature is enough for brew and curl downloads.
codesign --force --sign - dist/release/wd-darwin-arm64 dist/release/wd-darwin-x64
wd="dist/release/wd-darwin-$( [ "$(uname -m)" = arm64 ] && echo arm64 || echo x64)"
[ "$("$wd" --version)" = "$v" ]

# The binaries are built from the working tree: refuse to publish them if it changed while the checks and builds ran.
[ -z "$(git status --porcelain)" ] && [ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] || { echo "the tree changed during the release: not publishing"; exit 1; }
gh release create "v$v" dist/release/wd-darwin-arm64 dist/release/wd-darwin-x64 --target "$(git rev-parse HEAD)" --title "wd $v" --generate-notes
echo "released v$v with the macOS binaries; waiting for the release workflow to add the Linux ones"

run=""
for _ in $(seq 60); do
  run=$(gh run list -w release.yml -L 10 --json databaseId,headBranch -q ".[] | select(.headBranch == \"v$v\") | .databaseId" | head -1)
  [ -n "$run" ] && break
  sleep 5
done
[ -n "$run" ] || { echo "the release workflow for v$v did not start"; exit 1; }
# Polled rather than `gh run watch`, which exits non-zero when the connection drops and so reads as a failed run.
until s=$(gh run view "$run" --json status,conclusion -q '.status + " " + .conclusion' 2>/dev/null) && [ "${s%% *}" = completed ]; do sleep 15; done
[ "$s" = "completed success" ] || { echo "the release workflow ended $s: gh run view $run --log-failed"; exit 1; }
echo "v$v has its Linux binaries and formula"

[ -n "$deploy" ] || exit 0
back() {
  echo "$1"
  echo "way back, per host: $wd host update <host> --back; one whose agent does not start: ssh <host> 'mv ~/.local/bin/wd.prev ~/.local/bin/wd', then restart wd-agent there. An agent that was before 0.4.88 kept no wd.prev when it updated: put that release's binary there from GitHub. The coordinator's host has one wd for both services: going back there takes the coordinator along (restart wd-coord)"
  exit 1
}

# The installer says where the coordinator's token is: keep any line naming one out of the log.
"$wd" coord install "$deploy" 2>&1 | sed '/[Tt][Oo][Kk][Ee][Nn]/d' || back "wd coord install failed: no agent was told to update"

# Tells the hosts named to update and waits until each reports $v.
update() {
  local h left="" want=" $* "
  for h in "$@"; do "$wd" host update "$h" || back "$h could not be told to update"; done
  # 15 min: an agent retries a failed download after 10 (src/agent/update.ts), plus time to download and restart.
  for _ in $(seq 90); do
    left=$("$wd" hosts --json | bun -e 'const [v, names] = process.argv.slice(1);
      console.log(JSON.parse(await Bun.stdin.text()).filter((h) => names.includes(` ${h.name} `) && !(h.state === "ok" && h.agentVersion === v)).map((h) => `${h.name}=${h.agentVersion} (${h.state})`).join(" "));' "$v" "$want") || left="wd hosts failed"
    [ -n "$left" ] || { echo "on $v:$want"; return 0; }
    sleep 10
  done
  back "not on $v after 15 minutes: $left"
}

# A haiku turn pinned to each host named (a host's name is a label) on wd's own repo, in an inbox of its own.
smoke=(--caller release-smoke)
smoke_submit() {
  if [ -n "${WD_SMOKE_CONFIG:-}" ]; then
    (unset WD_TOKEN WD_URL; WD_CLIENT_CONFIG="$WD_SMOKE_CONFIG" "$wd" submit "$@")
  else
    "$wd" submit "$@"
  fi
}
smoke() {
  local h x out ids=()
  for h in "$@"; do
    x=$(smoke_submit blackveilprecision/work-distributor "Reply with exactly: ok" --require "$h" --model haiku --once --priority --ttl 0 --tag "smoke v$v" "${smoke[@]}" | bun -e 'console.log(JSON.parse(await Bun.stdin.text()).id)') || { [ ${#ids[@]} -eq 0 ] || for h in "${ids[@]}"; do "$wd" cancel "${h#*=}" "${smoke[@]}" >/dev/null 2>&1 || true; done; back "a smoke thread could not be submitted"; }
    ids+=("$h=$x")
  done
  echo "smoke threads: ${ids[*]}"
  # A thread with an error in any report, one that did not answer ok, or one not ended by the deadline fails the release. 30 min gives a priority thread
  # on a host full of real work time to take the first free slot; one still queued then is named with the queue's reason.
  out=$(bun -e '
    const [wd, ...want] = process.argv.slice(1), c = ["--caller", "release-smoke"];
    const verdict = async (last) => {
      const rs = await Bun.$`${wd} reports ${c}`.json(), res = [];
      for (const [h, id] of want.map((x) => x.split("="))) {
        const mine = rs.filter((r) => r.thread === id), bad = mine.find((r) => r.isError || !["queued", "running", "idle", "done"].includes(r.state));
        if (bad) { res.push(`${h} FAILED (${bad.state}: ${bad.reason ?? bad.message ?? ""})`); continue; }
        if (mine.some((r) => r.kind === "final" || r.state === "idle")) { res.push(mine.some((r) => r.host === h && /\bok\b/i.test(r.message ?? "")) ? `${h} ok` : `${h} FAILED (no ok from the expected host)`); continue; }
        if (!last) return null;
        const t = await Bun.$`${wd} status ${id} ${c}`.json(), q = await Bun.$`${wd} queue --json ${c}`.json();
        res.push(t.state === "queued" ? `${h} FAILED (not run in 30 min: ${q.queued.find((e) => e.id === id)?.waiting ?? "queued"})` : `${h} FAILED (${t.state} after 30 min)`);
      }
      return res.join(", ");
    };
    for (let i = 0; i < 180; i++) { const v = await verdict(i === 179).catch((e) => (i === 179 ? `FAILED (no reports: ${e.message})` : null)); if (v) { console.log(v); break; } await Bun.sleep(10_000); }' "$wd" "${ids[@]}") || out=""
  # Acknowledge and free the smoke threads whatever happened, so they leave no unread inbox and no worktree.
  for x in "${ids[@]}"; do "$wd" release "${x#*=}" "${smoke[@]}" >/dev/null 2>&1 || "$wd" cancel "${x#*=}" "${smoke[@]}" >/dev/null 2>&1 || true; done
  "$wd" reports "${smoke[@]}" | bun -e 'console.log(JSON.parse(await Bun.stdin.text()).map((r) => r.id).join(" "))' | xargs "$wd" ack "${smoke[@]}" 2>/dev/null || true
  case "$out" in
    "") back "smoke: no verdict" ;;
    *FAILED*) back "smoke: $out" ;;
    *) echo "smoke: $out" ;;
  esac
}

"$wd" repo ls "${smoke[@]}" | grep -q '^blackveilprecision/work-distributor' || "$wd" repo add blackveilprecision/work-distributor --doctor "git --version" "${smoke[@]}" || back "the coordinator does not take commands"
first="" rest=() quiet=()
while read -r kind h; do
  case "$kind" in first) first=$h ;; rest) rest+=("$h") ;; quiet) quiet+=("$h") ;; esac
done < <("$wd" hosts --json | bun -e '
  const own = process.argv[1].split("@").pop(), hs = JSON.parse(await Bun.stdin.text());
  const up = hs.filter((h) => h.state === "ok"), takes = up.filter((h) => !h.draining && !h.reservedFor && (!h.loginError || h.accounts?.length));
  const first = takes.find((h) => h.name === own) ?? takes[0];
  for (const h of hs) if (h.state !== "ok") console.error(`${h.name} is ${h.state}: run wd host update ${h.name} when it is back`);
  for (const h of up) console.log(h === first ? "first" : takes.includes(h) ? "rest" : "quiet", h.name);' "$deploy")
[ -n "$first" ] || back "no host can take a smoke thread: no agent was updated"
update "$first"; smoke "$first"
if [ ${#rest[@]} -gt 0 ]; then update "${rest[@]}"; smoke "${rest[@]}"; fi
if [ ${#quiet[@]} -gt 0 ]; then update "${quiet[@]}"; echo "no smoke thread on (draining, reserved or without a claude login): ${quiet[*]}"; fi
