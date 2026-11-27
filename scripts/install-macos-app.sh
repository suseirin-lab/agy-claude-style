#!/bin/zsh
set -eu

project_dir=${0:A:h:h}
app_name='AGY Claude Studio'
applications_dir="$HOME/Applications"
app="$applications_dir/$app_name.app"
launcher="$project_dir/src/studio-launcher.mjs"
stop_script="$project_dir/Stop-Original-AGY-Claude-Style.command"

[[ -r "$launcher" && -r "$stop_script" ]] || {
  print -u2 '找不到项目启动脚本或原版停用脚本。'
  exit 1
}

icon='/Applications/AGY Claude Style.app/Contents/Resources/AppIcon.icns'
if [[ ! -f "$icon" ]]; then
  icons=(/Applications/Antigravity.app/Contents/Resources/*.icns(N))
  if (( ${#icons} == 0 )); then
    print -u2 '找不到可复用的 App 图标。'
    exit 1
  fi
  icon=${icons[1]}
fi

node_fallback=$(whence -p node || true)
mkdir -p -- "$applications_dir"
staging=$(mktemp -d "$applications_dir/.agy-claude-studio.XXXXXXXX")
trap 'if [[ -d "$staging/previous.app" && ! -e "$app" ]]; then mv "$staging/previous.app" "$app" || exit 1; fi; rm -rf -- "$staging"' EXIT
bundle="$staging/$app_name.app"
mkdir -p -- "$bundle/Contents/"{MacOS,Resources}
cp -- "$icon" "$bundle/Contents/Resources/AppIcon.icns"

cat > "$bundle/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key>
  <string>AGY Claude Studio</string>
  <key>CFBundleDisplayName</key>
  <string>AGY Claude Studio</string>
  <key>CFBundleIdentifier</key>
  <string>local.agy.claude-codex-studio</string>
  <key>CFBundleExecutable</key>
  <string>AGY Claude Studio</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0.0</string>
  <key>LSUIElement</key>
  <true/>
</dict>
</plist>
PLIST

entry="$bundle/Contents/MacOS/$app_name"
{
  print -r -- '#!/bin/zsh'
  cat <<'ENTRY'
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:$HOME/.local/bin:$HOME/.volta/bin:$HOME/.fnm/current/bin:$HOME/.local/share/fnm/current/bin"
set -eu
ENTRY
  printf 'project_dir=%q\nnode_fallback=%q\n' "$project_dir" "$node_fallback"
  cat <<'ENTRY'

support_dir="$HOME/Library/Application Support/agy-claude-codex-studio"
log_dir="$HOME/Library/Logs"
pid_file="$support_dir/launcher.pid"
log="$log_dir/agy-claude-codex-studio.log"
mkdir -p -- "$support_dir" "$log_dir"
exec >> "$log" 2>&1

# Serialize the PID check and launch when multiple opens arrive together.
zmodload zsh/system
: >> "$support_dir/launcher.lock"
zsystem flock -t 10 "$support_dir/launcher.lock"

has_cdp() {
  local port version
  local port_file="$HOME/Library/Application Support/Antigravity/DevToolsActivePort"
  if version=$(/usr/bin/curl -sf --max-time 1 http://127.0.0.1:9222/json/version) &&
     [[ "$version" == *Antigravity/* ]]; then
    return 0
  fi

  [[ -r "$port_file" ]] || return 1
  IFS= read -r port < "$port_file" || [[ -n "$port" ]] || return 1
  [[ "$port" == <1-65535> ]] || return 1
  version=$(/usr/bin/curl -sf --max-time 1 "http://127.0.0.1:$port/json/version") &&
    [[ "$version" == *Antigravity/* ]]
}

if has_cdp; then
  /usr/bin/open -a '/Applications/Antigravity.app'
else
  if /usr/bin/pgrep -x Antigravity >/dev/null 2>&1; then
    /usr/bin/osascript -e 'tell application "Antigravity" to quit' || true
    for attempt in {1..20}; do
      /usr/bin/pgrep -x Antigravity >/dev/null 2>&1 || break
      /bin/sleep 0.25
    done
  fi
  /usr/bin/open -a '/Applications/Antigravity.app' --args --remote-debugging-address=127.0.0.1 --remote-debugging-port=9222
fi

if [[ -r "$pid_file" ]]; then
  pid=$(<"$pid_file")
  if [[ "$pid" == <1-> ]] && kill -0 "$pid" 2>/dev/null &&
     [[ "$(/bin/ps -ww -p "$pid" -o command=)" == *studio-launcher.mjs* ]]; then
    exit
  fi
fi

node_bin=''
for candidate in ${^path}/node \
  "$HOME"/.nvm/versions/node/*/bin/node(NOn) \
  "$HOME"/.local/share/fnm/node-versions/*/installation/bin/node(NOn) \
  "$HOME"/Library/Application\ Support/fnm/node-versions/*/installation/bin/node(NOn) \
  "$HOME"/.fnm/node-versions/*/installation/bin/node(NOn) \
  "$HOME"/.volta/tools/image/node/*/bin/node(NOn) \
  "$node_fallback"; do
  if [[ -x "$candidate" ]] &&
     "$candidate" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)'; then
    node_bin="$candidate"
    break
  fi
done
if [[ -z "$node_bin" ]]; then
  print -u2 '需要 Node.js 22 或更新版本。'
  exit 1
fi

cd -- "$project_dir"
/bin/zsh "$project_dir/Stop-Original-AGY-Claude-Style.command" >/dev/null 2>&1 || true
/usr/bin/nohup "$node_bin" "$project_dir/src/studio-launcher.mjs" --launch </dev/null &
pid=$!
# Keep the lock until a second open can recognize the new process.
for attempt in {1..20}; do
  if [[ "$(/bin/ps -ww -p "$pid" -o command=)" == *studio-launcher.mjs* ]]; then
    print -r -- "$pid" > "$pid_file"
    exit
  fi
  kill -0 "$pid" 2>/dev/null || exit 1
  /bin/sleep 0.05
done
print -r -- "$pid" > "$pid_file"
ENTRY
} > "$entry"
chmod +x "$entry"

/usr/bin/codesign --force --deep --sign - "$bundle"
if [[ -e "$app" ]]; then
  mv -- "$app" "$staging/previous.app"
fi
mv -- "$bundle" "$app"
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$app"
print -r -- "已安装 $app"
