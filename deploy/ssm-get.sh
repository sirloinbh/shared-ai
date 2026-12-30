#!/bin/bash
# Managed file. Edit it in sirloinbh/project-standards templates/deploy/deploy/
# Prints the value of one SecureString parameter from AWS SSM Parameter Store (ADR-0010, ADR-0014).
#   ssm-get.sh <parameter name>     e.g. ssm-get.sh /sirloinbh/shared/anthropic-api-key
# Signs the request with curl's built-in SigV4, so the server needs no AWS CLI. The key pair
# (SECRETS_AWS_*) is this app's own key from /opt/<app>/.env (one IAM user per app, scoped to its own
# SSM path, sirloinbh/shared-security#25 and #39). While an app has no key of its own yet, the shared
# server file /opt/project-standards/.env is the fallback, so a deploy keeps working before the owner
# has put the per-app key on the server. Both halves of the pair are always taken from the same file.
# The pair goes to curl on standard input, never as an argument. The value goes to standard output only,
# for the caller to capture.
# Exit 3: no key pair in either file. Any other failure exits non-zero without printing the value.
set -euo pipefail
cd /opt/shared-ai
name=${1:?usage: ssm-get.sh <parameter name>}
if [[ ! "$name" =~ ^/[A-Za-z0-9/_.-]+$ ]]; then
  echo "invalid parameter name: $name" >&2
  exit 2
fi
shared_env=${STANDARDS_ENV_FILE:-/opt/project-standards/.env}
file_value() {
  [ -r "$1" ] || return 0
  sed -n "s/^$2=//p" "$1" | tail -n 1 | tr -d "\"'\r"
}
# The first file that holds a complete key pair: the app's own, then the shared one.
key_file=""
for f in .env "$shared_env"; do
  if [ -n "$(file_value "$f" SECRETS_AWS_ACCESS_KEY_ID)" ] && [ -n "$(file_value "$f" SECRETS_AWS_SECRET_ACCESS_KEY)" ]; then
    key_file=$f
    break
  fi
done
if [ -z "$key_file" ]; then
  echo "SECRETS_AWS_ACCESS_KEY_ID or SECRETS_AWS_SECRET_ACCESS_KEY is missing in $PWD/.env and $shared_env" >&2
  exit 3
fi
region=$(file_value "$key_file" SECRETS_AWS_REGION)
region=${region:-ap-northeast-2}
id=$(file_value "$key_file" SECRETS_AWS_ACCESS_KEY_ID)
secret=$(file_value "$key_file" SECRETS_AWS_SECRET_ACCESS_KEY)
# The callers hold the lock of all apps, so a stalled connection must end soon (#1811): at most 3 tries of 15 seconds.
response=$(printf 'user = "%s:%s"\n' "$id" "$secret" |
  curl -fsS --connect-timeout 5 -m 15 --retry 2 -K - --aws-sigv4 "aws:amz:$region:ssm" \
    -H 'Content-Type: application/x-amz-json-1.1' \
    -H 'X-Amz-Target: AmazonSSM.GetParameter' \
    --data "{\"Name\":\"$name\",\"WithDecryption\":true}" \
    "https://ssm.$region.amazonaws.com/")
printf '%s' "$response" | python3 -c 'import json, sys; sys.stdout.write(json.load(sys.stdin)["Parameter"]["Value"])'
