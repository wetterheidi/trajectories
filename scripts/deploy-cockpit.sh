#!/usr/bin/env bash
#
# Deployt trajectories zusätzlich nach https://cockpit.wetterheidi.de/trajectories/
#
# Eigener Build mit base=/trajectories/, weil vite-plugin-cesium mit einer
# relativen Basis ("./") nicht zuverlässig arbeitet. Wie in deploy-vps.sh
# wird das verschachtelte dist/trajectories/cesium nach dist/cesium gezogen.
# Ziel auf dem Server: /apps/trajectories-cockpit (getrennt von
# /apps/trajectories, das weiterhin trajectories.wetterheidi.de bedient).
#
# Der nginx-Eintrag liegt im cockpit-Vhost (location /trajectories/).
#
# Aufruf: npm run deploy:cockpit

set -euo pipefail

SERVER="root@178.104.206.136"
REMOTE_DIR="/apps/trajectories-cockpit"
BASE="/trajectories/"
PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd)"

echo "==> Baue Web-Build (base=${BASE}) ..."
cd "$PROJECT_DIR"
npx vite build --base="$BASE"

if [[ -d dist/trajectories/cesium ]]; then
  rm -rf dist/cesium
  mv dist/trajectories/cesium dist/cesium
  rm -rf dist/trajectories
fi

echo "==> Synchronisiere dist/ nach $SERVER:$REMOTE_DIR ..."
ssh "$SERVER" "mkdir -p '$REMOTE_DIR'"
rsync -avz --delete --exclude=.DS_Store "$PROJECT_DIR/dist/" "$SERVER:$REMOTE_DIR/"

echo "==> Fertig: https://cockpit.wetterheidi.de/trajectories/"
