#!/usr/bin/env bash
# Remote deploy script for the new-api server (stylekit-jd / 117.72.199.116).
# Run on the server as root:  bash /www/new-api/deploy-remote.sh <commit> <note>
#
# Expects a freshly built linux/amd64 binary at /www/new-api/new-api.new
# (uploaded via scp from the local build machine).
set -euo pipefail

cd /www/new-api
COMMIT="${1:?usage: deploy-remote.sh <commit> <note>}"
NOTE="${2:-deploy}"

[ -f new-api.new ] || { echo "FATAL: /www/new-api/new-api.new not found — upload the binary first" >&2; exit 1; }

TS="$(date +%Y%m%d-%H%M%S)"

# 1. Back up the current binary (keep a named snapshot like existing .bak-* files)
cp new-api "new-api.bak-${TS}"
echo "backup: new-api.bak-${TS}"

# 2. Install the new binary
mv new-api.new new-api
chown new-api:new-api new-api
chmod 0755 new-api

# 3. Record what was deployed (same format as the existing deploy-commit.txt)
printf 'local_commit=%s\ndeployed_at=%s\nnote=%s\n' \
  "$COMMIT" "$(date -u +%Y-%m-%dT%H:%M:%S+00:00)" "$NOTE" > deploy-commit.txt
cat deploy-commit.txt

# 4. Restart the systemd service and confirm it came back up
systemctl restart new-api
sleep 3
systemctl is-active new-api
