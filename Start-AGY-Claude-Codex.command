#!/bin/zsh
set -eu
cd -- "$(dirname -- "$0")"
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
if ! command -v node >/dev/null || ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) < 22 ? 1 : 0)'; then
  print -u2 '需要 Node.js 22 或更新版本。安装后请重新打开此脚本。'
  exit 1
fi
exec node src/studio-launcher.mjs --launch "$@"
