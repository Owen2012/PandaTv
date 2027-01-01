#!/usr/bin/env bash
set -euo pipefail
# 发布Cloudflare
cd web
npx wrangler login
npm run cf:deploy
# 本地
npm run build
npx wrangler dev --ip 0.0.0.0 --port 8787
