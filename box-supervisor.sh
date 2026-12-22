#!/usr/bin/env bash
set -uo pipefail

# Runs every long-lived process of the box — its agents ($BOX_AGENTS), cron, the web server
# and the Cloudflare tunnel — and restarts whichever one exits, leaving the others alone.

logs="$HOME/logs"
mkdir -p "$logs" "$HOME/www"

supervise() {
  local name=$1
  shift
  while :; do
    local rc=0
    "$@" || rc=$?
    echo "$(hostname): $name exited ($rc); restarting in 10s" >&2
    sleep 10
  done
}
export -f supervise

# cloudflared logs the address of every request that fails or is cut short. Share links must
# not end up in a log, so blank their tokens. It reads its own token from TUNNEL_TOKEN.
run_tunnel() (
  set -o pipefail
  cloudflared tunnel --no-autoupdate run 2>&1 | sed -u -E 's#/s/[A-Za-z0-9_-]+#/s/[hidden]#g'
)
export -f run_tunnel

pgs=()
claude_here=0

# Each loop gets its own session, hence its own process group (pgid == $!), so a stop
# signal reaches the service itself and not just the loop around it. A session rather than
# `set -m` job control: background jobs touching the container's TTY would be stopped.
start() {
  local name=$1
  shift
  if [ "$name" = claude ]; then
    # Claude's remote-control UI needs the container terminal.
    claude_here=1
    setsid bash -c 'supervise "$@"' _ "$name" "$@" &
  else
    # Everything else logs to a file, where Claude's redraws cannot paint over it.
    : >>"$logs/$name.log"
    setsid bash -c 'log=$1; shift; supervise "$@" >>"$log" 2>&1' _ "$logs/$name.log" "$name" "$@" &
  fi
  pgs+=("$!")
}

for agent in ${BOX_AGENTS:-}; do
  start "$agent" "$agent-daemon.sh"
done

# cron fires scheduled agent runs. Its crontab lives outside $HOME and is lost when the
# container is recreated, so rebuild the agent-orchestrator block from the specs first.
orchestrator=/opt/box-context/skills/agent-orchestrator/bin/schedule.sh
[ -x "$orchestrator" ] && "$orchestrator" sync >>"$logs/cron.log" 2>&1
start cron cron -f

# Moves reports from ~/www to ~/www/report if an older version left any there, and brings the
# list of reports up to date with the skill.
publisher=/opt/box-context/skills/create-report/scripts/publish.sh
[ -f "$publisher" ] && bash "$publisher" --index >>"$logs/web.log" 2>&1

# The gateway answers on $WEB_PORT: login, share links, and what they allow from the file
# server, which has no login and listens on loopback only. If either is down, nothing is served.
start files caddy run --config /usr/local/lib/box-web/Caddyfile --adapter caddyfile
start web web serve

if [ -n "${TUNNEL_TOKEN:-}" ]; then
  start tunnel run_tunnel
else
  echo "$(hostname): tunnel skipped: no TUNNEL_TOKEN" | tee -a "$logs/tunnel.log" >&2
fi

# Without Claude the terminal is free, so mirror the logs to it for `./box logs`.
if [ "$claude_here" = 0 ]; then
  tail -n 0 -F "$logs"/*.log &
  pgs+=("$!")
fi

trap 'for pg in "${pgs[@]}"; do kill -TERM -- -"$pg" 2>/dev/null || kill -TERM "$pg" 2>/dev/null; done; wait; exit 0' TERM INT

wait
