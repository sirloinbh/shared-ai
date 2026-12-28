#!/bin/bash
# Managed file. Edit it in sirloinbh/project-standards templates/deploy/deploy/
# Daily one-line server report for shared-ai (#285), sent as the body of the healthchecks.io
# "report" signal (deploy/notify.sh). It records what ADR-0009 asked to measure on the shared
# server: memory, disk, this project's container memory and the deployed commit.
#   report.sh          build the line and send it (fail signal over the thresholds)
#   report.sh line     only print the line
#   report.sh queries  only print the slowest queries
#   report.sh vitals   only print the real-use Web Vitals (75th percentile)
#   report.sh usage    only print the new feedback count and the usage counts
# Errors (ADR-0021): lines with "level":"error" in the api logs since the last send (.report-last-sent,
# UTC ISO time; 24 hours when the file is missing), plus the lines remote-deploy.sh saved before it
# replaced the container (.errors-before-deploy.log, emptied after a send). remote-deploy.sh saves with
# the same start time, so a container that ran across a report is not counted twice (#644).
# The line gets errors=<N> and, when N > 0, up to 5 "<requestId> <status> <path>" entries, never a message. The report leaves the
# server, so a path segment that looks like a token or an id (20 or more characters with a digit or a capital) is sent as [redacted].
# Sign-ins (#1089): a service that logs "event":"sign_in" lines (shared-auth) also gets signins=<N> refused=<M>
# from the same window and saved file; repos without such lines get no sign-in field.
# Slowest queries (#1343): the sent report also lists the top 5 statements by total time from pg_stat_statements of the
# app database (read-only) when the extension is on, and adds nothing when it is off. report.sh queries prints them, or says
# pg_stat_statements is not enabled. How to enable it per app: docs/runbooks/slow-queries.md in project-standards.
# Web Vitals (#1344): an app with features.vitals has a web_vitals table; the sent report adds the 75th percentile of LCP, INP and CLS
# over the last 7 days, and nothing when the table is missing or empty. report.sh vitals prints them or says there are none.
# Feedback and usage (#1328): an app with features.feedback has feedback and usage_counts tables; the sent report adds the number of feedback
# messages from the last 24 hours and the usage counts of yesterday and today (Seoul), top 10 actions, and nothing when the tables are
# missing or empty. The count never includes the messages themselves. report.sh usage prints them or says there are none.
# Thresholds (server .env, optional): REPORT_MEMORY_PERCENT (default 85), REPORT_DISK_PERCENT (default 90),
# REPORT_ERROR_LIMIT (default 0: any error fails the day).
set -euo pipefail
cd /opt/shared-ai

env_value() { sed -n "s/^$1=//p" .env 2>/dev/null | tail -n 1 | tr -d "\"'\r"; }

memory_percent() { free -m | awk '/^Mem:/ { printf "%d", ($2 - $7) * 100 / $2 }'; }
disk_percent() { df -P / | awk 'NR == 2 { sub("%", "", $5); print $5 }'; }

# Containers are found by their compose labels, not through docker compose: a service's compose.yaml
# requires secrets that deploy/remote-deploy.sh reads from SSM, and this script runs without them (#967).
project_ids() { docker ps "$@" -q --filter label=com.docker.compose.project=shared-ai 2> /dev/null || true; }

# "name 123MiB, name 45MiB" for the containers of this compose project.
containers() {
  local ids
  ids=$(project_ids)
  if [ -z "$ids" ]; then
    echo "no containers"
    return
  fi
  # Split quotes keep the Go template away from the central template renderer.
  local stats_format='{''{.Name}} {''{.MemUsage}}'
  # shellcheck disable=SC2086
  docker stats --no-stream --format "$stats_format" $ids | awk '{ printf "%s%s %s", (NR > 1 ? ", " : ""), $1, $2 }'
}

# Top 5 statements by total time, one per line; nothing when the database container, the extension or any statement is missing.
top_sql="SELECT round(total_exec_time)::bigint || ' ms total, ' || calls || ' calls, ' || round(mean_exec_time::numeric, 1) || ' ms avg: ' || left(regexp_replace(query, '[[:space:]]+', ' ', 'g'), 120) FROM pg_stat_statements WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database()) AND position('pg_stat_statements' in query) = 0 ORDER BY total_exec_time DESC LIMIT 5"
top_queries() {
  local dbc
  dbc=$(project_ids --filter label=com.docker.compose.service=db | head -n 1)
  [ -n "$dbc" ] || return 0
  docker exec "$dbc" sh -c 'psql -At -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$0"' "$top_sql" 2> /dev/null || true
}

# 75th percentile per metric over 7 days, one per line (LCP and INP in ms, CLS as a score); nothing without the table or samples.
vitals_sql="SELECT name || ' p75 ' || round(percentile_cont(0.75) WITHIN GROUP (ORDER BY value)::numeric, CASE WHEN name = 'CLS' THEN 3 ELSE 0 END) || CASE WHEN name = 'CLS' THEN '' ELSE ' ms' END || ' (' || count(*) || ' samples)' FROM web_vitals WHERE created_at > now() - interval '7 days' GROUP BY name ORDER BY name"
web_vitals() {
  local dbc
  dbc=$(project_ids --filter label=com.docker.compose.service=db | head -n 1)
  [ -n "$dbc" ] || return 0
  docker exec "$dbc" sh -c 'psql -At -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$0"' "$vitals_sql" 2> /dev/null || true
}

# Feedback and usage counts (#1328), each as one line; nothing without the tables or rows. Only numbers and action names leave the database.
feedback_sql="SELECT count(*) FROM feedback WHERE created_at > now() - interval '24 hours'"
usage_sql="SELECT string_agg(action || ' ' || n, ', ' ORDER BY n DESC, action) FROM (SELECT action, sum(count) AS n FROM usage_counts WHERE day >= (now() AT TIME ZONE 'Asia/Seoul')::date - 1 GROUP BY action ORDER BY n DESC, action LIMIT 10) t"
# Active users per day (#1328, ACTIVE_USERS_SQL): only counts of hashed rows; nothing without the table.
active_sql="SELECT string_agg(day || ' ' || n, ', ' ORDER BY day) FROM (SELECT day, count(*) AS n FROM usage_users WHERE day >= (now() AT TIME ZONE 'Asia/Seoul')::date - 1 GROUP BY day) t"
db_text() {
  local dbc
  dbc=$(project_ids --filter label=com.docker.compose.service=db | head -n 1)
  [ -n "$dbc" ] || return 0
  docker exec "$dbc" sh -c 'psql -At -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$0"' "$1" 2> /dev/null || true
}
feedback_usage() {
  local new used active
  new=$(db_text "$feedback_sql" | tr -d '[:space:]')
  case "$new" in '' | 0 | *[!0-9]*) ;; *) echo "feedback (24h): $new new" ;; esac
  used=$(db_text "$usage_sql")
  if [ -n "$used" ]; then echo "usage (2 days): $used"; fi
  active=$(db_text "$active_sql")
  if [ -n "$active" ]; then echo "active users (2 days): $active"; fi
}

# Start of the error window: the time of the last successful send, else 24 hours back.
since=24h
if [ -f .report-last-sent ]; then
  last_sent=$(tr -d '\r\n' < .report-last-sent 2> /dev/null || true)
  case "$last_sent" in [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z) since=$last_sent ;; esac
fi
started=$(date -u +%Y-%m-%dT%H:%M:%SZ)

api_lines() {
  local id
  # -a: a crashed api container still has its logs. oneoff=False: not a leftover `docker compose run` (migrations).
  # 2>&1: stdout and stderr, both kept by the log driver.
  id=$(project_ids -a --filter label=com.docker.compose.service=api --filter label=com.docker.compose.oneoff=False | head -n 1)
  { cat .errors-before-deploy.log 2> /dev/null || true; if [ -n "$id" ]; then docker logs --since "$since" --until "$started" "$id" 2>&1 || true; fi; }
}
# "<requestId> <status> <path>" for the first 5 request IDs; "-" for a field a line does not have.
# An unexpected 500 writes two error lines with one ID (the handler and the request line): both
# count, but the ID is listed once, with the status and path from the request line.
error_entries() {
  awk '
    function redact(v,   part, count, j, out) {
      count = split(v, part, "/")
      for (j = 1; j <= count; j++) { if (length(part[j]) >= 20 && part[j] ~ /[0-9A-Z]/) part[j] = "[redacted]"; out = out (j > 1 ? "/" : "") part[j] }
      return out
    }
    function field(re, skip,   v) { if (match($0, re)) { v = substr($0, RSTART + skip, RLENGTH - skip); sub(/"$/, "", v); return v } return "-" }
    { id = field("\"requestId\":\"[A-Za-z0-9_.-]*\"", 13); st = field("\"status\":[0-9]+", 9); p = field("\"path\":\"[^\"]*\"", 8)
      if (id == "-") id = "no-id"
      if (!(id in seen)) { if (n >= 5) next; order[++n] = id; seen[id] = 1; status[id] = st; path[id] = p }
      else if (status[id] == "-") { status[id] = st; path[id] = p } }
    END { for (i = 1; i <= n; i++) printf "%s%s %s %s", (i > 1 ? ", " : ""), order[i], status[order[i]], redact(path[order[i]]) }
  ' <<< "$1"
}
error_count() { if [ -z "$1" ]; then echo 0; else printf '%s\n' "$1" | awk 'END { print NR }'; fi; }
# " signins=<N> refused=<M>" from the sign-in lines, or nothing when there are none.
signin_text() {
  [ -n "$1" ] || return 0
  awk '/"outcome":"success"/ { s++ } /"outcome":"refused_/ { r++ } END { printf " signins=%d refused=%d", s, r }' <<< "$1"
}

line() {
  local failed="" errors_text=" errors=$error_total"
  if [ -f .autodeploy-failed ]; then failed=" autodeploy-failed=$(cat .autodeploy-failed)"; fi
  if [ "$error_total" -gt 0 ]; then errors_text="$errors_text [$(error_entries "$error_source")]"; fi
  printf 'memory=%s%% disk=%s%% deployed=%s%s%s%s containers: %s\n' "$(memory_percent)" "$(disk_percent)" "$(cat .deployed 2>/dev/null || echo none)" "$failed" "$errors_text" "$(signin_text "$signin_source")" "$(containers)"
}

# The api lines go to a temporary file once (a day of logs can be megabytes), then each count reads it.
lines_file=$(mktemp)
trap 'rm -f "$lines_file"' EXIT
api_lines > "$lines_file"
error_source=$(grep -F '"level":"error"' "$lines_file" || true)
signin_source=$(grep -F '"event":"sign_in"' "$lines_file" || true)
error_total=$(error_count "$error_source")

case "${1:-}" in
  line) line ;;
  "")
    text=$(line)
    queries=$(top_queries)
    nl='
'
    if [ -n "$queries" ]; then text="$text${nl}top queries by total time:${nl}$queries"; fi
    vitals=$(web_vitals)
    if [ -n "$vitals" ]; then text="$text${nl}web vitals (7 days):${nl}$vitals"; fi
    usage=$(feedback_usage)
    if [ -n "$usage" ]; then text="$text${nl}$usage"; fi
    echo "$text"
    memory_limit=$(env_value REPORT_MEMORY_PERCENT)
    disk_limit=$(env_value REPORT_DISK_PERCENT)
    # A value like 90% would make [ -gt ] fail and silently turn the alert off: use the default instead.
    case "$memory_limit" in '' | *[!0-9]*) memory_limit=85 ;; esac
    case "$disk_limit" in '' | *[!0-9]*) disk_limit=90 ;; esac
    error_limit=$(env_value REPORT_ERROR_LIMIT)
    case "$error_limit" in '' | *[!0-9]*) error_limit=0 ;; esac
    status=ok
    if [ "$(memory_percent)" -gt "$memory_limit" ] || [ "$(disk_percent)" -gt "$disk_limit" ]; then status=fail; fi
    if [ "$error_total" -gt "$error_limit" ]; then status=fail; fi
    # The saved lines are counted once; the running container keeps its own logs. The next report
    # starts its window where this one started, so no line is counted twice or skipped.
    if bash deploy/notify.sh ping report "$status" "$text"; then
      if [ -f .errors-before-deploy.log ]; then : > .errors-before-deploy.log || true; fi
      printf '%s\n' "$started" > .report-last-sent || true
    fi
    ;;
  queries)
    queries=$(top_queries)
    if [ -n "$queries" ]; then echo "$queries"; else echo "pg_stat_statements not enabled (or no statements recorded yet)"; fi
    ;;
  vitals)
    vitals=$(web_vitals)
    if [ -n "$vitals" ]; then echo "$vitals"; else echo "no web vitals recorded (features.vitals is off, or no samples in 7 days)"; fi
    ;;
  usage)
    usage=$(feedback_usage)
    if [ -n "$usage" ]; then echo "$usage"; else echo "no feedback or usage recorded (features.feedback is off, or nothing in the last 2 days)"; fi
    ;;
  *)
    echo "usage: report.sh [line|queries|vitals|usage]" >&2
    exit 2
    ;;
esac
