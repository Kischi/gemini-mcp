#!/usr/bin/env bash
# Removes the v1 setup (Caddy + sslip.io + secret token in the URL).
# Keeps: your Gemini API key (.env) and all generated files (Docker volume gemini-data).
set -euo pipefail
cd "$(dirname "$0")"

say() { printf '\n\033[1;34m==> %s\033[0m\n' "$*"; }
SUDO=""; [ "$(id -u)" -ne 0 ] && SUDO="sudo"
DOCKER="docker"; docker info >/dev/null 2>&1 || DOCKER="$SUDO docker"
PROJECT="gemini-mcp-vps"

say "Stopping and removing the old containers (app + Caddy)"
ids="$($DOCKER ps -aq --filter "label=com.docker.compose.project=$PROJECT")"
if [ -n "$ids" ]; then $DOCKER rm -f $ids >/dev/null && echo "removed: $(echo $ids | wc -w) container(s)"; else echo "none running"; fi

say "Removing Caddy's volumes (old TLS certificates)"
for v in "${PROJECT}_caddy-data" "${PROJECT}_caddy-config"; do
  $DOCKER volume rm "$v" >/dev/null 2>&1 && echo "removed $v" || echo "$v not found"
done

say "Removing old files"
rm -f Caddyfile && echo "Caddyfile removed"

if [ -f .env ]; then
  say "Cleaning .env (keeping GEMINI_API_KEY)"
  cp .env ".env.bak.$(date +%Y%m%d%H%M%S)"
  sed -i '/^MCP_TOKEN=/d' .env && echo "MCP_TOKEN removed (the old connector URL no longer works)"
  if grep -q '^DOMAIN=.*sslip\.io' .env; then sed -i '/^DOMAIN=/d' .env && echo "sslip.io DOMAIN removed"; fi
  chmod 600 .env
fi

if command -v ufw >/dev/null 2>&1 && $SUDO ufw status | grep -q "Status: active"; then
  if $SUDO ufw status | grep -Eq '^(80|443)/tcp'; then
    say "Firewall"
    echo "ufw still allows ports 80/443. With Cloudflare Tunnel they aren't needed for this app."
    read -rp "Close 80/443 in ufw? Only say yes if nothing else on this server uses them. [y/N] " a
    if [[ "${a,,}" == y* ]]; then
      $SUDO ufw delete allow 80/tcp || true
      $SUDO ufw delete allow 443/tcp || true
    fi
  fi
fi

cat <<'EOF'

Done. Kept: Gemini API key, generated files (volume gemini-mcp-vps_gemini-data).

Still to do by hand:
  • claude.ai → Settings → Connectors: remove the old "…sslip.io/mcp/<token>" connector
  • VPS provider firewall: close ports 80/443 if you opened them only for this
  • Then run ./install.sh
EOF
