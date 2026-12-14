#!/bin/bash
set -euo pipefail
R=/var/www/site/skorokhod
cd "$R/tools"
if [ ! -x "$R/tools/node/bin/node" ]; then
  curl -fsSL https://nodejs.org/dist/v20.18.1/node-v20.18.1-linux-x64.tar.xz -o node.tar.xz
  tar -xf node.tar.xz
  mv node-v20.18.1-linux-x64 node
fi
export PATH="$R/tools/node/bin:$PATH"
node -v
npm -v
cd "$R/app"
npm ci --omit=dev --no-audit --no-fund
echo NODE_READY
