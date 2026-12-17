#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
docker build --platform linux/amd64 -t eavesy-computer:ci .
cid=''
cleanup() {
  if [ -n "$cid" ]; then
    docker logs "$cid"
    docker rm -f "$cid" >/dev/null
    cid=''
  fi
}
trap cleanup EXIT
for app in writer calc impress; do
  cid=$(docker run --network none --detach eavesy-computer:ci)
  docker exec "$cid" python3 /opt/smoke.py "$app"
  docker cp "$cid:/tmp/checkpoint" "$RUNNER_TEMP/checkpoint"
  cleanup
  cid=$(docker run --network none --detach eavesy-computer:ci)
  docker cp "$RUNNER_TEMP/checkpoint" "$cid:/tmp/checkpoint"
  docker exec "$cid" python3 /opt/smoke.py "$app"
  cleanup
done
