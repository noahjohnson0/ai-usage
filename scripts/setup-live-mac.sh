#!/usr/bin/env bash
# Install the live publisher on this Mac: a worktree on ~/repos/ai-usage-worktrees/live
# and a launchd agent that runs scripts/publish-live.sh every INTERVAL seconds.
#   AI_USAGE_MACHINE=m5 bash scripts/setup-live-mac.sh
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MACHINE="${AI_USAGE_MACHINE:?set AI_USAGE_MACHINE}"
INTERVAL="${INTERVAL:-300}"
WT="${WORKTREE:-$(dirname "$REPO_DIR")/ai-usage-worktrees/live}"
LABEL="com.ai-usage.live"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG="$WT/.live.log"

git -C "$REPO_DIR" fetch -q origin main
[ -d "$WT" ] || git -C "$REPO_DIR" worktree add -q --detach "$WT" origin/main

cat > "$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>-c</string>
    <string>AI_USAGE_MACHINE=$MACHINE bash "$WT/scripts/publish-live.sh" >> "$LOG" 2>&amp;1; tail -n 400 "$LOG" > "$LOG.tmp" &amp;&amp; mv "$LOG.tmp" "$LOG"</string>
  </array>
  <key>StartInterval</key><integer>$INTERVAL</integer>
  <key>RunAtLoad</key><true/>
</dict>
</plist>
PL

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "installed $LABEL every ${INTERVAL}s from $WT (log $LOG)"
