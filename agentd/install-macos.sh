#!/usr/bin/env bash
set -euo pipefail
umask 077
for bin in tmux claude codex node; do
  command -v "$bin" >/dev/null || { echo "Missing $bin" >&2; exit 1; }
done
root=$(cd "$(dirname "$0")/.." && pwd -P)
node_bin=$(command -v node)
config="$HOME/.config/pimo-agentd"
state="$HOME/.local/state/pimo-agentd"
mkdir -p "$config" "$state" "$HOME/Library/LaunchAgents"
chmod 700 "$config" "$state"
if [[ ! -f "$config/config.json" ]]; then
  read -r -p 'Pimo origin: ' origin
  read -r -s -p 'Bridge token: ' token
  echo
  [[ -n "$token" ]]
  printf '%s\n' "$token" > "$config/token"
  unset token
  chmod 600 "$config/token"
  "$node_bin" -e 'const [origin,path]=process.argv.slice(1); const url=new URL(origin); require("fs").writeFileSync(path+"/config.json",JSON.stringify({origin:url.origin,tokenFile:path+"/token"}))' "$origin" "$config"
fi
plist="$HOME/Library/LaunchAgents/com.pimo.agentd.plist"
"$node_bin" --input-type=module - "$plist" "$node_bin" "$root" "$state" "$HOME/.local/bin:/opt/homebrew/bin:$(dirname "$node_bin"):$PATH" <<'JS'
import {writeFileSync} from 'node:fs'
const [file,node,root,state,path]=process.argv.slice(2)
const str=value=>'<string>'+value.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')+'</string>'
writeFileSync(file,`<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>com.pimo.agentd</string>
<key>ProgramArguments</key><array>${str(node)}${str(root+'/agentd/agentd.ts')}</array>
<key>WorkingDirectory</key>${str(root)}
<key>EnvironmentVariables</key><dict><key>PATH</key>${str(path)}</dict>
<key>KeepAlive</key><true/>
<key>StandardOutPath</key>${str(state+'/agentd.log')}
<key>StandardErrorPath</key>${str(state+'/agentd.log')}
</dict></plist>\n`)
JS
domain="gui/$(id -u)"
launchctl bootout "$domain/com.pimo.agentd" 2>/dev/null || true
launchctl bootstrap "$domain" "$plist"
