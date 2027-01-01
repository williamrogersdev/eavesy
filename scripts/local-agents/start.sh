#!/bin/sh
# Starts Eavesy on this computer with an empty library of its own, and installs the `eavesy` command for it.
set -eu
delay=${1:-60}
repo=$(cd "$(dirname "$0")/../.." && pwd)
root=${EAVESY_LOCAL_ROOT:-/tmp/eavesy-local}
mkdir -p "$root" "$HOME/.local/bin"
(cd "$repo/web" && bun install --frozen-lockfile) >"$root/install.log" 2>&1
(cd "$repo/workers/mcp" && bun install --frozen-lockfile) >>"$root/install.log" 2>&1
(cd "$repo/cli" && bun install --frozen-lockfile && bun run build) >>"$root/install.log" 2>&1
cd "$repo/web"
CI=1 bunx wrangler d1 migrations apply eavesy --local --persist-to "$root/state" >"$root/database.log" 2>&1
now=$(date +%s)000
sql="INSERT OR IGNORE INTO users (id, email, display_name, created_at, updated_at) VALUES ('local', 'local@example.com', 'Local', $now, $now);"
keys=
for who in "here:This computer" "other:Laptop"; do
  key=nt_$(openssl rand -hex 32)
  hash=$(printf %s "$key" | sha256sum | cut -d' ' -f1)
  sql="$sql INSERT INTO mcp_tokens (id, user_id, agent_mode, token_hash, name, scopes_json, created_at) VALUES ('${who%%:*}-$now', 'local', 'remember', '$hash', '${who#*:}', '[\"read\",\"write\"]', $now);"
  keys="$keys $key"
done
set -- $keys
CI=1 bunx wrangler d1 execute eavesy --local --persist-to "$root/state" --command "$sql" >>"$root/database.log" 2>&1
cd "$repo/workers/mcp"
CI=1 nohup setsid bunx wrangler dev --local --port 4181 --inspector-port 0 --persist-to "$root/state" >"$root/server.log" 2>&1 </dev/null &
# The command as connect.sh installs it, for the server here. $1 is this computer's key, $2 the laptop's.
command() {
  { echo '#!/usr/bin/env node'; echo "process.env.EAVESY_API_KEY = '$2'; process.env.EAVESY_API_URL = 'http://localhost:4181/v1';"; echo "await import('$repo/cli/dist/eavesy.js');"; } >"$1"
  chmod 700 "$1"
}
cp "$repo/cli/dist/eavesy.js" "$root/eavesy.mjs"
command "$HOME/.local/bin/eavesy" "$1"
command "$root/laptop" "$2"
for _ in $(seq 60); do curl -s -o /dev/null --noproxy localhost http://localhost:4181/ && { nohup setsid "$repo/scripts/local-agents/laptop.sh" "$delay" >"$root/laptop.log" 2>&1 </dev/null & echo "Eavesy runs at http://localhost:4181."; exit 0; }; sleep 1; done
echo "Eavesy did not start. See $root/server.log." >&2
exit 1
