#!/bin/zsh
set -u
app='/Applications/AGY Claude Style.app/Contents/MacOS'
support="$HOME/Library/Application Support/agy-claude-style"

original_process() {
  case "$1" in
    "$app/AGY Claude Style"|"$app/agy-claude-style-watcher"|"$support/agy-claude-style-watcher")
      return 0 ;;
  esac
  return 1
}

typeset -a stopped
while read -r pid command_path; do
  if original_process "$command_path"; then
    current=$(/bin/ps -ww -p "$pid" -o comm= 2>/dev/null) || continue
    if original_process "$current" && kill -TERM "$pid" 2>/dev/null; then
      stopped+=("$pid")
    fi
  fi
done < <(/bin/ps -ww -U "$(/usr/bin/id -un)" -o pid=,comm=)

if (( ${#stopped[@]} )); then
  print "已向原版进程发送退出信号（PID ${stopped[*]}）。"
else
  print '当前用户未发现匹配的原版 AGY Claude Style 进程。'
fi
print '请在 macOS 系统设置 → 通用 → 登录项（或登录项与扩展）中移除原版 AGY Claude Style 的登录项，并关闭对应的后台运行项。'
print '之后请用 Start-AGY-Claude-Codex.command 或普通 Antigravity.app 启动，避免原版启动快捷方式重新拉起 watcher。'
