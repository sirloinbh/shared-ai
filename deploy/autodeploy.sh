#!/bin/bash
# Managed file. Edit it in sirloinbh/project-standards templates/deploy/deploy/
# Pull-based continuous deployment, run every 2 minutes by shared-ai-autodeploy.timer.
# Deploys origin/main only after every workflow run of the repository for that commit passed.
# The firewall stays closed to GitHub: the server polls the public repository and API.
#   autodeploy.sh            check and deploy if needed
#   autodeploy.sh ci-state   print pass|fail|pending for workflow-runs JSON on stdin (tests)
set -euo pipefail
repo=sirloinbh/shared-ai
app=/opt/shared-ai

# pass: every workflow run completed with success/skipped/neutral; fail: any other result;
# pending: none reported yet or still running.
# Runs GitHub starts on its own (event "dynamic": Dependabot updates, CodeQL default setup)
# do not count: a Dependabot update failing for lack of a fixed version, or CodeQL failing to
# download its CLI, says nothing about the commit, and those runs cannot be re-run (#417).
ci_state() {
  python3 -c '
import json, sys
runs = [r for r in json.load(sys.stdin).get("workflow_runs", []) if r.get("event") != "dynamic"]
if not runs or any(r["status"] != "completed" for r in runs):
    print("pending")
elif all(r["conclusion"] in ("success", "skipped", "neutral") for r in runs):
    print("pass")
else:
    print("fail")
'
}
# GitHub deployment record (#1087): after a successful deploy, a deployment (environment production, ref = the deployed commit)
# and a success status, so the compliance report can show the real deploy time. The fine-grained token (Deployments: write) is
# read from SSM /sirloinbh/shared/github-ops-token with deploy/ssm-get.sh (ADR-0014); it goes to curl on standard input, never as
# an argument, and is never printed. A missing token, an SSM error or a GitHub error only skips the record: the deploy has
# already succeeded and stays succeeded.
deploy_record() {
  local full=$1 token resp id
  [ -f deploy/ssm-get.sh ] || return 0
  token=$(bash deploy/ssm-get.sh /sirloinbh/shared/github-ops-token 2> /dev/null) || return 0
  [ -n "$token" ] || return 0
  gh_post() { printf 'header = "Authorization: Bearer %s"\n' "$token" | curl -fsS -m 15 -K - -X POST -H 'Accept: application/vnd.github+json' -H 'X-GitHub-Api-Version: 2022-11-28' -H 'Content-Type: application/json' --data "$2" "https://api.github.com/repos/$repo/$1" 2> /dev/null; }
  resp=$(gh_post deployments "{\"ref\":\"$full\",\"environment\":\"production\",\"auto_merge\":false,\"required_contexts\":[],\"description\":\"autodeploy\"}") || { echo "could not create the GitHub deployment record for ${full:0:12}"; return 0; }
  id=$(printf '%s' "$resp" | grep -o '"id": *[0-9]*' | head -n 1 | grep -o '[0-9]*$')
  [ -n "$id" ] || { echo "the GitHub deployment record for ${full:0:12} has no id"; return 0; }
  gh_post "deployments/$id/statuses" '{"state":"success","environment":"production"}' > /dev/null || { echo "could not mark the GitHub deployment $id as success"; return 0; }
  echo "GitHub deployment record written for ${full:0:12}"
}
if [ "${1:-}" = ci-state ]; then
  ci_state
  exit 0
fi

cd "$app"
# The journal line for each run. The timer fires every 2 minutes, so a line is written when the decision changes and at
# most once an hour while it stays the same: "waiting for CI", "up to date" and "busy" are then visible without filling
# the journal (#808). .autodeploy-log holds "<epoch seconds> <last line>".
say() {
  local now last_at last_msg
  now=$(date +%s)
  last_at=$(cut -d' ' -f1 .autodeploy-log 2> /dev/null || true)
  last_msg=$(cut -d' ' -f2- .autodeploy-log 2> /dev/null || true)
  case "$last_at" in '' | *[!0-9]*) last_at=0 ;; esac
  if [ "$last_msg" != "$1" ] || [ $((now - last_at)) -ge 3600 ]; then
    echo "$1"
    echo "$now $1" > .autodeploy-log
  fi
}
# healthchecks.io signal on every run that decides something (#284). A run that only finds the
# lock busy sends nothing; the check's grace time covers it.
signal() { if [ -f deploy/notify.sh ]; then bash deploy/notify.sh ping deploy "$@" || true; fi; }
# One lock for every app on the server (ADR-0009): builds share 2 GB of memory, so only
# one app builds or deploys at a time. A busy lock is waited for up to 100 seconds, inside the 2-minute
# timer period, so a run does not give up while a build ahead of it is about to finish (#899): with several
# apps merged at once, a deploy that only polled once per run lost the lock again and again and waited far
# longer than the queue ahead of it. If the lock is still busy, the next run tries again. AUTODEPLOY_LOCK_WAIT
# (seconds) shortens the wait for tests.
# The holder file names the app that took the lock last, so the busy line says who is deploying; it is
# removed when that run ends, and a manual deploy (remote-deploy.sh) does not write it.
lock=/run/lock/apps-deploy.lock
holder=/run/lock/apps-deploy.holder
exec 9> "$lock"
if ! flock -w "${AUTODEPLOY_LOCK_WAIT:-100}" 9; then
  say "another deploy holds the lock ($(cat "$holder" 2> /dev/null || echo unknown)); trying again on the next run"
  exit 0
fi
echo "shared-ai" > "$holder" 2> /dev/null || true
trap 'rm -f "$holder"' EXIT

# FETCH_HEAD is the tip that was just fetched, whether or not the origin/main tracking ref was updated.
git fetch --quiet origin main
full=$(git rev-parse FETCH_HEAD)
sha=${full:0:12}
if [ "$sha" = "$(cat .deployed 2>/dev/null || true)" ]; then
  say "up to date at $sha"
  signal ok "up to date at $sha"
  exit 0
fi
# A commit that failed because its CI was red is looked at again every run: a green re-run of the same commit (a flaky
# job, #925) or a newer commit clears the mark by itself. .autodeploy-ci-failed names the commit whose CI failed; a failed
# deploy and a rollback write only .autodeploy-failed, which stays until a new commit arrives (the same commit would fail again).
ci_retry=
if [ "$sha" = "$(cat .autodeploy-failed 2>/dev/null || true)" ]; then
  if [ "$sha" != "$(cat .autodeploy-ci-failed 2>/dev/null || true)" ]; then
    say "$sha failed before; waiting for a new commit on main"
    signal fail "$sha failed before; waiting for a new commit on main"
    exit 0
  fi
  ci_retry=1
fi

# A failed call (rate limit of the unauthenticated API, network) must not end the run silently: say so, signal, and try again
# on the next run (#871). The state is empty when curl failed, because ci_state then reads nothing.
# The unauthenticated API allows 60 calls an hour per server IP and every app waits for CI on the same IP, so the runs answer is
# fetched with its ETag (#1704): .autodeploy-runs holds "<commit> <etag>" on the first line and the answer after it. While the
# commit is the same, If-None-Match makes GitHub answer 304, which does not count against the limit, and the stored answer is used.
runs_cache=.autodeploy-runs
cached_etag=
if [ "$(head -n 1 "$runs_cache" 2> /dev/null | cut -d' ' -f1)" = "$full" ]; then
  cached_etag=$(head -n 1 "$runs_cache" | cut -d' ' -f2-)
fi
etag_args=()
[ -z "$cached_etag" ] || etag_args=(-H "If-None-Match: $cached_etag")
# The 13 timers share one server IP, so a burst of merges used up the 60 unauthenticated calls an hour and every poll got 403 (#1751).
# The ops token (the same SSM value as the deployment record, ADR-0014) raises the limit to 5000: it goes to curl on standard input,
# never as an argument, and is never printed. Without a token, or when SSM fails, the call is unauthenticated as before.
# A token that GitHub rejects (401 or 403: expired, revoked, or without access) must not stop every deploy (#1809): the call is made
# once more without it, and the journal and the signal name the token, so it is replaced before the 60 calls an hour run out.
ops_token=$(bash deploy/ssm-get.sh /sirloinbh/shared/github-ops-token 2> /dev/null) || ops_token=
resp_headers=$(mktemp)
state=
read_runs() {
  { if [ -n "$ops_token" ]; then printf 'header = "Authorization: Bearer %s"\n' "$ops_token"; else :; fi; } | curl -fsS -m 30 -K - -D "$resp_headers" -H 'Accept: application/vnd.github+json' ${etag_args[@]+"${etag_args[@]}"} \
    "https://api.github.com/repos/$repo/actions/runs?head_sha=$full&per_page=100"
}
token_note=
got_runs=1
runs=$(read_runs) || got_runs=
if [ -z "$got_runs" ] && [ -n "$ops_token" ]; then
  rejected=$(sed -nE 's/^HTTP\/[0-9.]+ (401|403).*/\1/p' "$resp_headers" | tail -n 1)
  if [ -n "$rejected" ]; then
    token_note=" (ops token rejected (HTTP $rejected): replace /sirloinbh/shared/github-ops-token)"
    ops_token=
    got_runs=1
    runs=$(read_runs) || got_runs=
  fi
fi
if [ -n "$got_runs" ]; then
  if [ -z "$runs" ] && [ -n "$cached_etag" ] && grep -qi '^HTTP/[0-9.]* 304' "$resp_headers"; then
    runs=$(tail -n +2 "$runs_cache")
  else
    new_etag=$(grep -i '^etag:' "$resp_headers" | head -n 1 | cut -d' ' -f2- | tr -d '\r' || true)
    if [ -n "$runs" ] && [ -n "$new_etag" ]; then { echo "$full $new_etag"; echo "$runs"; } > "$runs_cache"; fi
  fi
  state=$(printf '%s' "$runs" | ci_state 2> /dev/null) || state=
fi
rm -f "$resp_headers"
if [ -z "$state" ]; then
  say "could not read the CI state of $sha from GitHub$token_note; trying again on the next run"
  signal fail "could not read the CI state of $sha from GitHub$token_note"
  exit 0
fi
case "$state" in
  pending)
    # A commit whose CI never starts or never ends must not look healthy forever (#1777): .autodeploy-pending holds
    # "<commit> <epoch seconds when it was first seen waiting>", and after AUTODEPLOY_PENDING_LIMIT seconds the signal is a fail.
    now=$(date +%s)
    pending_since=$(sed -n "s/^$full //p" .autodeploy-pending 2> /dev/null | head -n 1 || true)
    case "$pending_since" in
      '' | *[!0-9]*)
        pending_since=$now
        echo "$full $now" > .autodeploy-pending
        ;;
    esac
    if [ $((now - pending_since)) -ge "${AUTODEPLOY_PENDING_LIMIT:-3600}" ]; then
      reason="no finished CI for $sha after $(((now - pending_since) / 60)) minutes: a run is missing or stuck, so it is not deployed"
      # The minutes change on every run, so the journal line leaves them out.
      say "no finished CI for $sha for too long: a run is missing or stuck (deployed: $(cat .deployed 2> /dev/null || echo none))$token_note"
      signal fail "$reason. Check the Actions runs of this commit; start one with: gh workflow run ci.yml --ref main$token_note"
      exit 0
    fi
    say "waiting for CI of $sha (deployed: $(cat .deployed 2> /dev/null || echo none))$token_note"
    signal ok "waiting for CI of $sha$token_note"
    exit 0
    ;;
  fail)
    if [ -n "$ci_retry" ]; then
      say "CI of $sha is still red; waiting for a green re-run or a new commit on main"
    else
      echo "CI failed for $sha; not deploying"
    fi
    echo "$sha" > .autodeploy-failed
    echo "$sha" > .autodeploy-ci-failed
    signal fail "CI failed for $sha$token_note"
    exit 0
    ;;
esac
rm -f .autodeploy-pending
[ -z "$token_note" ] || echo "deploying $sha$token_note"
if [ -n "$ci_retry" ]; then
  echo "CI of $sha is green now; deploying"
  rm -f .autodeploy-failed .autodeploy-ci-failed
fi

# Run the deploy script of the new commit (git replaces files, the running bash keeps
# the old inode, so checking out under a running script is safe).
git checkout --quiet --detach "$full"
#
# The output of the deploy is kept in .last-deploy.log (overwritten by each run), and a failed deploy sends its last lines
# with the fail signal, so the reason is visible without a shell (#872). Values that look like a token, secret, password or
# key are masked first; the deploy scripts do not print them, this is a second guard.
# Exit code 75 means that the deploy failed before it changed a container, for example on a git, registry or SSM error. The same
# commit is then tried again on the next runs, AUTODEPLOY_TRIES times in all, before it is marked as failed (#1825).
# .autodeploy-tries holds "<commit> <failed tries>".
code=0
APPS_DEPLOY_LOCKED=1 bash deploy/remote-deploy.sh deploy "$full" 2>&1 | tee .last-deploy.log || code=$?
tries=$(sed -n "s/^$full //p" .autodeploy-tries 2> /dev/null | head -n 1 || true)
case "$tries" in '' | *[!0-9]*) tries=0 ;; esac
tries=$((tries + 1))
limit=${AUTODEPLOY_TRIES:-3}
if [ "$code" -eq 75 ] && [ "$tries" -lt "$limit" ]; then
  echo "$full $tries" > .autodeploy-tries
  echo "deploy of $sha failed before it changed a container (try $tries of $limit); trying again on the next run"
  signal ok "deploy of $sha failed before it changed a container (try $tries of $limit); trying again"
  exit 0
fi
rm -f .autodeploy-tries
if [ "$code" -eq 0 ]; then
  rm -f .autodeploy-failed
  signal ok "deployed $sha$token_note"
  deploy_record "$full" || true
else
  echo "$sha" > .autodeploy-failed
  reason=$(tail -n 20 .last-deploy.log 2> /dev/null | sed -E 's/((TOKEN|SECRET|PASSWORD|KEY)[A-Za-z0-9_]*=)[^[:space:]]+/\1***/g' || true)
  signal fail "deploy of $sha failed. Last lines of the deploy output:
$reason"
  exit 1
fi
