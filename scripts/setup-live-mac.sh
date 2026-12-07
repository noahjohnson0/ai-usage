#!/usr/bin/env bash
# Install the live pipeline on this Mac:
# - a worktree on ~/repos/ai-usage-worktrees/live and a launchd agent that runs
#   scripts/publish-live.sh every INTERVAL seconds (the 5-minute snapshot);
# - a launchd agent that keeps reporter/live-daemon.mjs running, which posts the
#   snapshot plus everything logged since to the site's Realtime Database every 3 s.
# The daemon needs LIVE_URL and LIVE_WRITE_TOKEN in reporter/secrets.local.json.
#   AI_USAGE_MACHINE=m5 AI_USAGE_NAS=nas-i7:/srv/ai-usage-archive AI_USAGE_REMOTES=pro16 bash scripts/setup-live-mac.sh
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
    <string>AI_USAGE_MACHINE=$MACHINE AI_USAGE_NAS=${AI_USAGE_NAS:-} AI_USAGE_REMOTES=${AI_USAGE_REMOTES:-} bash "$WT/scripts/publish-live.sh" >> "$LOG" 2>&amp;1; tail -n 400 "$LOG" > "$LOG.tmp" &amp;&amp; mv "$LOG.tmp" "$LOG"</string>
  </array>
  <key>StartInterval</key><integer>$INTERVAL</integer>
  <key>RunAtLoad</key><true/>
</dict>
</plist>
PL

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "installed $LABEL every ${INTERVAL}s from $WT (log $LOG)"

DLABEL="com.ai-usage.daemon"
DPLIST="$HOME/Library/LaunchAgents/$DLABEL.plist"
DLOG="$REPO_DIR/scripts/daemon.log"
NODE_BIN="$(command -v node)"
cat > "$DPLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$DLABEL</string>
  <key>ProgramArguments</key>
  <array><string>$NODE_BIN</string><string>$REPO_DIR/reporter/live-daemon.mjs</string></array>
  <key>EnvironmentVariables</key><dict><key>AI_USAGE_MACHINE</key><string>$MACHINE</string></dict>
  <key>KeepAlive</key><true/>
  <key>RunAtLoad</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardOutPath</key><string>$DLOG</string>
  <key>StandardErrorPath</key><string>$DLOG</string>
</dict>
</plist>
PL
launchctl bootout "gui/$(id -u)/$DLABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$DPLIST"
echo "installed $DLABEL (log $DLOG)"
