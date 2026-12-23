#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
if [ ! -f .env ]; then echo "Create .env with chmod 600 before deploying" >&2; exit 1; fi
# Deploy the checked-out revision; no implicit pull or destructive volume changes.
docker compose config --quiet
docker compose up -d --build --wait gateway
echo "Gateway process started. Check device readiness:"
docker compose exec -T gateway node -e 'fetch("http://127.0.0.1:3000/ready").then(async r=>{console.log(await r.text());process.exit(r.ok?0:1)}).catch(()=>process.exit(1))'
