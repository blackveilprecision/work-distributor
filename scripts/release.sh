#!/usr/bin/env bash
# scripts/release.sh [<version>] [--deploy <coordinator ssh host>]
#
# Publishes the release for package.json's version, run on a Mac: GitHub's hosted macOS runners are too scarce to rely on,
# so the macOS binaries are built and signed here. Publishing the release starts .github/workflows/release.yml, which adds
# the Linux binaries and SHA256SUMS and commits Formula/wd.rb to main; this waits for it.
#   <version>          first sets package.json's version, commits that ("wd <version>") and pushes it to main.
#   --deploy <host>    then runs `wd coord install <host>` and waits until every host that is ok runs the new agent
#                      (agents update themselves to the coordinator's version). Hosts not ok are listed, not waited for.
#                      Then a one-line smoke thread pinned to each of those hosts that can take it (not draining, not
#                      reserved for another caller; those are named and skipped) must end without error within 30 min
#                      (it is a priority thread, so on a full host it takes the first free slot; still queued then fails).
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
# The installer never prints the coordinator's token, but keep any line naming one out of the log all the same.
"$wd" coord install "$deploy" 2>&1 | grep -vi token || true
echo "waiting for the agents to update to $v"
# 15 min: an agent retries a failed download after 10 (src/agent/update.ts), plus time to download and restart.
for _ in $(seq 90); do
  left=$("$wd" hosts --json | bun -e '
    const v = process.argv[1], hs = JSON.parse(await Bun.stdin.text());
    const old = hs.filter((h) => h.state === "ok" && h.agentVersion !== v).map((h) => `${h.name}=${h.agentVersion}`);
    const away = hs.filter((h) => h.state !== "ok").map((h) => `${h.name} (${h.state})`);
    console.log(old.length ? old.join(" ") : `done${away.length ? `; not waited for: ${away.join(", ")}` : ""}`);' "$v")
  case "$left" in done*) echo "every host that is ok runs $v${left#done}"; break ;; esac
  sleep 10
done
case "$left" in done*) ;; *) echo "agents still not on $v after 15 minutes: $left"; exit 1 ;; esac

# Smoke: a haiku turn pinned to each ok host (a host's name is a label) on wd's own repo, in an inbox of its own.
# A draining or reserved host would leave its smoke thread queued until the deadline, so it is skipped and named.
smoke=(--caller release-smoke)
"$wd" repo ls "${smoke[@]}" | grep -q '^blackveilprecision/work-distributor' || "$wd" repo add blackveilprecision/work-distributor --doctor "git --version" "${smoke[@]}"
ids=()
for h in $("$wd" hosts --json | bun -e 'for (const h of JSON.parse(await Bun.stdin.text())) if (h.state === "ok") {
    const skip = h.draining ? "draining" : h.reservedFor ? `reserved for ${h.reservedFor}` : "";
    if (skip) console.error(`smoke: skipping ${h.name} (${skip})`); else console.log(h.name);
  }'); do
  ids+=("$h=$("$wd" submit blackveilprecision/work-distributor "Reply with exactly: ok" --require "$h" --model haiku --priority --ttl 0 --tag "smoke v$v" "${smoke[@]}" | bun -e 'console.log(JSON.parse(await Bun.stdin.text()).id)')")
done
[ ${#ids[@]} -gt 0 ] || { echo "smoke: no host can take a smoke thread"; exit 1; }
echo "smoke threads: ${ids[*]}"
# A thread that ends with an error, or has not ended by the deadline, fails the release. 30 min gives a priority thread
# on a host full of real work time to take the first free slot; one still queued then is named with the queue's reason.
out=$(bun -e '
  const [wd, ...want] = process.argv.slice(1), c = ["--caller", "release-smoke"];
  const verdict = async (last) => {
    const rs = await Bun.$`${wd} reports ${c}`.json(), res = [];
    for (const [h, id] of want.map((x) => x.split("="))) {
      const r = rs.findLast((r) => r.thread === id && (r.kind === "final" || r.state === "idle"));
      if (r) { res.push(r.isError || !["idle", "done"].includes(r.state) ? `${h} FAILED (${r.state}: ${r.reason ?? r.message ?? ""})` : `${h} ok`); continue; }
      if (!last) return null;
      const t = await Bun.$`${wd} status ${id} ${c}`.json(), q = await Bun.$`${wd} queue --json ${c}`.json();
      res.push(t.state === "queued" ? `${h} FAILED (not run in 30 min: ${q.queued.find((e) => e.id === id)?.waiting ?? "queued"})` : `${h} FAILED (${t.state} after 30 min)`);
    }
    return res.join(", ");
  };
  for (let i = 0; i < 180; i++) { const v = await verdict(i === 179); if (v) { console.log(v); break; } await Bun.sleep(10_000); }' "$wd" "${ids[@]}")
# Acknowledge and free the smoke threads whatever happened, so they leave no unread inbox and no worktree.
for x in "${ids[@]}"; do "$wd" release "${x#*=}" "${smoke[@]}" >/dev/null 2>&1 || "$wd" cancel "${x#*=}" "${smoke[@]}" >/dev/null 2>&1 || true; done
"$wd" reports "${smoke[@]}" | bun -e 'console.log(JSON.parse(await Bun.stdin.text()).map((r) => r.id).join(" "))' | xargs "$wd" ack "${smoke[@]}" 2>/dev/null || true
case "$out" in
  "") echo "smoke: no verdict"; exit 1 ;;
  *FAILED*) echo "smoke: $out"; exit 1 ;;
  *) echo "smoke: $out" ;;
esac
