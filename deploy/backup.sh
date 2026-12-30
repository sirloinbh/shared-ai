#!/bin/bash
# Managed file. Edit it in sirloinbh/project-standards templates/deploy/deploy/
# Database backups of shared-ai on the Lightsail server (#262).
#   backup.sh dump [label]  pg_dump to /var/backups/ai (14 days), row counts beside it,
#                           and a copy to S3 when the server .env names a bucket. The S3 copy is encrypted
#                           with age (<file>.age) when BACKUP_AGE_RECIPIENT, the owner's PUBLIC key, is set;
#                           the private key stays offline with the owner (#36). Without a recipient the copy
#                           goes unencrypted, with a warning, so backups keep working until the key is set
#                           (exit 3: dumped, but the S3 copy failed)
#   backup.sh verify        restore the newest dump into a throwaway postgres container and
#                           compare its row counts with the ones taken at dump time
# Started daily by shared-ai-backup.timer, weekly by shared-ai-restore-check.timer,
# and by remote-deploy.sh before each deploy (label "predeploy").
set -euo pipefail
# Run as the timer user (ubuntu), never with sudo (#1679). A root run cannot open the lock file ubuntu owns, and the exit handler
# below would still record a failing backup signal that ubuntu cannot replace. Refuse before the handler is armed.
if [ "$(id -u)" = 0 ]; then
  echo "backup.sh must run as the app user (ubuntu), not as root: run 'bash deploy/backup.sh ...' without sudo" >&2
  exit 2
fi
cd /opt/shared-ai
db=ai
dir=/var/backups/$db
# Before install-backup.sh created the server folder, dumps stay in the app folder (ignored by Git).
if [ ! -w "$dir" ]; then dir=$PWD/backups; fi
mkdir -p "$dir"
# The running database container, found by its compose labels. Not through docker compose: a compose.yaml
# may require secrets that deploy/remote-deploy.sh reads from SSM, and this script runs without them (#696).
db_container() {
  docker ps -q --filter label=com.docker.compose.project=shared-ai --filter label=com.docker.compose.service=db | head -n 1
}

env_value() { sed -n "s/^$1=//p" .env 2>/dev/null | tail -n 1 | tr -d "\"'\r"; }
# Keys every app shares (the S3 backup pair) live in one server file outside the apps
# (ADR-0010). A value in the app .env is the fallback.
shared_env=${STANDARDS_ENV_FILE:-/opt/project-standards/.env}
shared_value() {
  local v=""
  if [ -r "$shared_env" ]; then v=$(sed -n "s/^$1=//p" "$shared_env" | tail -n 1 | tr -d "\"'\r"); fi
  if [ -z "$v" ]; then v=$(env_value "$1"); fi
  printf '%s' "$v"
}

# One exit handler: removes the restore-check container and sends the healthchecks.io signal
# (deploy/notify.sh, #284) for the nightly dump and the weekly restore check.
signal_check=""
signal_message=""
restore_container=""
# The unfinished dump file while pg_dump runs; removed on any exit so a failed dump leaves nothing behind (#874).
partial_file=""
# The output of the session that holds the snapshot of a dump (#1784); removed on any exit.
snapshot_file=""
# The encrypted copy waiting for its upload; removed on any exit.
encrypted_file=""
finish() {
  local status=$?
  if [ -n "$partial_file" ]; then rm -f "$partial_file"; fi
  if [ -n "$snapshot_file" ]; then rm -f "$snapshot_file"; fi
  if [ -n "$encrypted_file" ]; then rm -f "$encrypted_file"; fi
  if [ -n "$restore_container" ]; then docker rm -f "$restore_container" > /dev/null 2>&1 || true; fi
  if [ -n "$signal_check" ] && [ -f deploy/notify.sh ]; then
    if [ "$status" -eq 0 ]; then
      bash deploy/notify.sh ping "$signal_check" ok "$signal_message" || true
    else
      bash deploy/notify.sh ping "$signal_check" fail "exit $status: $signal_message" || true
    fi
  fi
  exit "$status"
}
trap finish EXIT

# "schema.table|rows" for every table, sorted. Exact counts, so it is only run on small app DBs.
COUNT_SQL="select table_schema || '.' || table_name || '|' ||
  (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I.%I', table_schema, table_name), false, true, '')))[1]::text
  from information_schema.tables
  where table_schema not in ('pg_catalog', 'information_schema') and table_type = 'BASE TABLE'
  order by 1"
# Audit log retention (#553, docs/audit-log.md): rows older than 365 days (AUDIT_RETENTION_DAYS in
# backend/src/standard/audit.ts), once they are in tonight's dump. Nothing happens before the app has the table.
PRUNE_SQL="do \$\$ begin
  if to_regclass('public.audit_log') is not null then
    delete from audit_log where at < now() - make_interval(days => 365);
  end if;
end \$\$"

# Uploads one file with SigV4 signing built into curl, so the server needs no AWS CLI.
# The key pair goes to curl on standard input and never appears in the process list or the log.
upload() {
  local file=$1 bucket region id secret recipient name
  bucket=$(shared_value BACKUP_S3_BUCKET)
  if [ -z "$bucket" ]; then
    echo "S3 upload skipped: BACKUP_S3_BUCKET is not set in $shared_env or .env"
    return 0
  fi
  region=$(shared_value BACKUP_S3_REGION)
  region=${region:-ap-northeast-2}
  id=$(shared_value BACKUP_AWS_ACCESS_KEY_ID)
  secret=$(shared_value BACKUP_AWS_SECRET_ACCESS_KEY)
  if [ -z "$id" ] || [ -z "$secret" ]; then
    echo "S3 upload failed: BACKUP_AWS_ACCESS_KEY_ID or BACKUP_AWS_SECRET_ACCESS_KEY is missing in $shared_env and .env" >&2
    return 1
  fi
  # Encrypt with age before the file leaves the server (#36, threat C4): a leaked bucket or read key then exposes
  # nothing. Only the public key is here. A recipient that is set but cannot be used never falls back to a
  # plain upload: the copy fails (exit 3) and the local dump stays.
  recipient=$(shared_value BACKUP_AGE_RECIPIENT)
  name=$(basename "$file")
  if [ -n "$recipient" ]; then
    if [[ ! "$recipient" =~ ^age1[a-z0-9]+$ ]]; then
      echo "S3 upload failed: BACKUP_AGE_RECIPIENT is not an age public key (it starts with age1)" >&2
      return 1
    fi
    if ! command -v age > /dev/null; then
      echo "S3 upload failed: BACKUP_AGE_RECIPIENT is set but age is not installed (sudo apt-get install -y age)" >&2
      return 1
    fi
    encrypted_file=$dir/.upload-$name.age
    # `set -e` is off here too (see the upload below), so check age itself: it can fail after writing part of its
    # output (a full disk), and that part must never be uploaded as a good backup (#1764).
    if ! age -r "$recipient" -o "$encrypted_file" "$file"; then
      echo "S3 upload failed: age could not encrypt $name; nothing was uploaded for it" >&2
      rm -f "$encrypted_file"
      encrypted_file=""
      return 1
    fi
    file=$encrypted_file
    name=$name.age
  else
    echo "warning: BACKUP_AGE_RECIPIENT is not set; $name goes to S3 UNENCRYPTED (generate an age key pair and set the public key, docs/runbooks/backup-restore.md)" >&2
  fi
  # A bucket with Object Lock refuses a PUT without Content-MD5 or an x-amz-checksum header (400 InvalidRequest, #1754), so the
  # MD5 of the file goes along; a bucket without Object Lock accepts it too. `upload` runs inside `if !`, where `set -e` is off,
  # so the result of the pipeline is checked here: a refused upload must fail the copy (exit 3), never print "uploaded".
  # A dump may take long to upload, so there is no total limit; a transfer under 1 KB/s for 60 seconds is given up (#1811).
  md5=$(openssl dgst -md5 -binary "$file" | base64)
  if ! printf 'user = "%s:%s"\n' "$id" "$secret" |
    curl -fsS --connect-timeout 10 --speed-limit 1024 --speed-time 60 --retry 2 -K - --aws-sigv4 "aws:amz:$region:s3" \
      -H 'x-amz-content-sha256: UNSIGNED-PAYLOAD' -H "Content-MD5: $md5" \
      --upload-file "$file" "https://$bucket.s3.$region.amazonaws.com/shared-ai/$name" > /dev/null; then
    echo "S3 upload failed: $name was refused by s3://$bucket" >&2
    if [ -n "$encrypted_file" ]; then rm -f "$encrypted_file"; encrypted_file=""; fi
    return 1
  fi
  if [ -n "$encrypted_file" ]; then rm -f "$encrypted_file"; encrypted_file=""; fi
  echo "uploaded shared-ai/$name to s3://$bucket"
}

# A psql session that keeps one snapshot open, so pg_dump and the row counts see the same rows (#1784): a job that writes
# during the dump does not make the restore check fail. The session reads fd 6 and writes to $snapshot_file. snapshot_id
# stays empty when it cannot start; the dump is then taken without it and gets no row counts.
snapshot_id=""
snapshot_pid=""
open_snapshot() {
  local id=""
  exec 6> >(exec docker exec -i "$1" sh -c 'exec psql -qAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' > "$snapshot_file" 8>&-)
  snapshot_pid=$!
  # The session is idle while pg_dump runs, so an idle timeout must not end it. A subshell writes: if the session is gone,
  # the broken pipe ends only the subshell.
  (printf '%s;\n' 'set idle_in_transaction_session_timeout = 0' 'begin isolation level repeatable read, read only' 'select pg_export_snapshot()' >&6) 2> /dev/null || true
  for _ in $(seq 1 150); do
    if IFS= read -r id 2> /dev/null < "$snapshot_file" || ! kill -0 "$snapshot_pid" 2> /dev/null; then break; fi
    sleep 0.2
  done
  if [[ "$id" =~ ^[0-9A-F]+-[0-9A-F]+-[0-9]+$ ]]; then snapshot_id=$id; fi
}
# Runs COUNT_SQL in that session, ends it and prints the counts. Fails when the session or the query failed.
count_snapshot() {
  if [ -n "$snapshot_id" ]; then (printf '%s;\n' "$COUNT_SQL" >&6) 2> /dev/null || true; fi
  exec 6>&-
  if ! wait "$snapshot_pid" || [ -z "$snapshot_id" ]; then return 1; fi
  tail -n +2 "$snapshot_file"
}

dump() {
  local label=${1:-} name file dbc
  # One dump at a time across the apps on the server, so they do not compete for memory.
  exec 8> /run/lock/apps-backup.lock
  flock -w 900 8 || { echo "another backup is running" >&2; exit 4; }
  dbc=$(db_container)
  if [ -z "$dbc" ]; then echo "the shared-ai database is not running" >&2; exit 1; fi
  name=$db-$(date +%F-%H%M%S)${label:+-$label}
  file=$dir/$name.sql.gz
  # --no-owner keeps the dump restorable into a database whose user has another name.
  partial_file=$file.part
  snapshot_file=$dir/$name.snapshot.part
  open_snapshot "$dbc"
  docker exec "$dbc" sh -c 'pg_dump --no-owner --no-privileges ${0:+--snapshot="$0"} -U "$POSTGRES_USER" -d "$POSTGRES_DB"' "$snapshot_id" | gzip > "$file.part"
  mv "$file.part" "$file"
  partial_file=""
  # Row counts are for the weekly restore check only: a failure here must not fail the dump
  # (or block a deploy). Without the file, the next restore check reports it.
  if ! count_snapshot > "$dir/$name.counts"; then
    echo "row counts failed; $file has no .counts for the restore check" >&2
    rm -f "$dir/$name.counts"
  fi
  rm -f "$snapshot_file"
  snapshot_file=""
  # Also a .part file older than a day, left by a killed script (the exit handler cannot run then).
  find "$dir" -maxdepth 1 \( \( -name "$db-*.sql.gz" -o -name "$db-*.counts" \) -mtime +14 -o -name "$db-*.part" -mtime +0 \) -delete
  # Only the nightly dump prunes; a failed prune is retried the next night and does not fail the backup.
  if [ -z "$label" ] && ! docker exec "$dbc" sh -c 'psql -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$0"' "$PRUNE_SQL"; then
    echo "audit_log retention delete failed" >&2
  fi
  echo "dumped $file ($(du -h "$file" | cut -f1))"
  signal_message="$(basename "$file") $(du -h "$file" | cut -f1)"
  # The upload needs little memory, so the next app may start its dump now instead of waiting for the network (#1811).
  exec 8>&-
  # Exit 3: the local dump is fine but the S3 copy failed. The timer shows it as failed;
  # a deploy goes on (remote-deploy.sh accepts 3).
  if ! { upload "$file" && { [ ! -f "$dir/$name.counts" ] || upload "$dir/$name.counts"; }; }; then
    echo "S3 copy failed; the local dump $file is kept" >&2
    exit 3
  fi
}

verify() {
  local latest counts image container
  latest=$(ls -1t "$dir"/"$db"-*.sql.gz 2>/dev/null | head -n 1 || true)
  if [ -z "$latest" ]; then echo "no dump in $dir" >&2; exit 1; fi
  counts=${latest%.sql.gz}.counts
  # The same postgres image as the running database. Split quotes keep the Go template away
  # from the central template renderer.
  image_format='{''{.Config.Image}}'
  image=$(docker inspect --format "$image_format" "$(db_container)")
  container=$db-restore-check
  docker rm -f "$container" > /dev/null 2>&1 || true
  restore_container=$container
  docker run -d --rm --name "$container" -e POSTGRES_PASSWORD=restore-check -e POSTGRES_DB=restore_check "$image" > /dev/null
  for _ in $(seq 1 60); do
    if docker exec "$container" pg_isready -q -h 127.0.0.1 -U postgres -d restore_check 2> /dev/null; then break; fi
    sleep 2
  done
  gunzip -c "$latest" | docker exec -i "$container" psql -q -v ON_ERROR_STOP=1 -U postgres -d restore_check > /dev/null
  docker exec "$container" psql -At -v ON_ERROR_STOP=1 -U postgres -d restore_check -c "$COUNT_SQL" > "$dir/.restore-check.counts"
  if [ ! -f "$counts" ]; then
    echo "restored $(basename "$latest"); no row counts saved with it to compare" >&2
    exit 1
  fi
  if ! diff -u "$counts" "$dir/.restore-check.counts"; then
    echo "restore check failed: row counts of $(basename "$latest") differ" >&2
    exit 1
  fi
  echo "restore check passed: $(basename "$latest"), $(wc -l < "$counts" | tr -d ' ') tables"
  signal_message="$(basename "$latest"), $(wc -l < "$counts" | tr -d ' ') tables"
}

case "${1:-}" in
  dump)
    # Pre-deploy dumps (with a label) are not the nightly backup and send no signal.
    if [ -z "${2:-}" ]; then signal_check=backup; fi
    dump "${2:-}"
    ;;
  verify)
    signal_check=restore
    verify
    ;;
  *)
    echo "usage: backup.sh dump [label] | verify" >&2
    exit 2
    ;;
esac
