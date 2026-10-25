#!/usr/bin/env bash
# Ships server/sync to the VPS, rebuilds the container and wires nginx + TLS.
# Usage: server/sync/deploy/deploy.sh   (VPS Neki, SSH alias "vps-neki" = 169.58.51.112, path /opt/athena-sync)
# Server-only settings live in /opt/athena-sync/.env (see .env.example). Data lives in ./data there.
set -euo pipefail
HOST="${DEPLOY_HOST:-vps-neki}"
DIR="${DEPLOY_DIR:-/opt/athena-sync}"
DOMAIN="${DEPLOY_DOMAIN:-athena.kondogardenal.shop}"
cd "$(dirname "$0")/.."

rsync -az --delete --exclude data --exclude .env --exclude node_modules ./ "$HOST:$DIR/"

ssh "$HOST" bash -s -- "$DIR" "$DOMAIN" <<'REMOTE'
set -euo pipefail
DIR="$1"; DOMAIN="$2"
cd "$DIR"
mkdir -p data && chown 1000:1000 data && chmod 700 data
docker compose build --quiet
docker compose up -d
docker image prune -f >/dev/null

SITE="/etc/nginx/sites-available/$DOMAIN"
if [ ! -f "$SITE" ]; then
  cp "deploy/$DOMAIN.conf" "$SITE"
  ln -sf "$SITE" "/etc/nginx/sites-enabled/$DOMAIN"
  nginx -t
  systemctl reload nginx
fi

# Vhosts from before the relay: add its WebSocket location in front of every `location /`, once.
if ! grep -q "location /relay" "$SITE"; then
  cp "$SITE" "$SITE.bak-relay"
  python3 - "$SITE" <<'PY'
import sys
path = sys.argv[1]
text = open(path).read()
block = '''    location /relay {
        proxy_pass http://127.0.0.1:3050;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 1h;
        proxy_send_timeout 1h;
    }

    location / {'''
open(path, 'w').write(text.replace('    location / {', block))
PY
  if nginx -t; then systemctl reload nginx; else cp "$SITE.bak-relay" "$SITE"; echo "nginx rejected the relay block; restored"; fi
fi

# TLS only once the domain points here; certbot edits the vhost in place.
if ! grep -q "listen 443" "$SITE"; then
  if [ "$(getent ahostsv4 "$DOMAIN" | awk 'NR==1{print $1}')" = "$(curl -s -4 https://ifconfig.me)" ]; then
    certbot --nginx -d "$DOMAIN" --non-interactive --agree-tos --redirect --register-unsafely-without-email
  else
    echo "TLS skipped: $DOMAIN does not resolve to this server yet."
  fi
fi

for i in $(seq 1 20); do
  curl -fsS http://127.0.0.1:3050/health >/dev/null && break
  sleep 1
done
curl -fsS http://127.0.0.1:3050/health && echo
REMOTE
