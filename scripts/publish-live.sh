#!/usr/bin/env bash
# Publish live usage to the unprotected `data` branch, which nanlives reads.
# Runs from a dedicated worktree of this repo (see setup-live-mac.sh). Each run
# starts from origin/main, collects this machine's slice, merges every slice,
# renders the card, and force-pushes ONE commit on top of main to `data`, so the
# branch never grows a history of thousands of data commits.
# Only measured data: no estimates, no projection.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
: "${AI_USAGE_MACHINE:?set AI_USAGE_MACHINE}"
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"

git fetch -q origin main
git reset -q --hard origin/main

# Archive the agent logs (hard links, kept forever) and collect from the archive,
# so a tool pruning its own logs never lowers the totals. The archive lives in
# the main checkout, which this worktree shares a git dir with.
MAIN="$(cd "$(git rev-parse --path-format=absolute --git-common-dir)/.." && pwd)"
export AI_USAGE_ARCHIVE="${AI_USAGE_ARCHIVE:-$MAIN/.archive}"
node scripts/archive-logs.mjs
export CLAUDE_CONFIG_DIR="$AI_USAGE_ARCHIVE/claude"
export CODEX_HOME="$AI_USAGE_ARCHIVE/codex"
export KIMI_CODE_HOME="$AI_USAGE_ARCHIVE/kimi"
node reporter/collect.mjs
# Other machines that run agents (AI_USAGE_REMOTES=pro16,studio): each keeps a
# checkout at ~/repos/ai-usage, archives its own logs and collects its slice
# over ssh. A host that does not answer keeps its last slice from main.
for host in ${AI_USAGE_REMOTES//,/ }; do
  tmp="data/machines/$host.json.tmp"
  if ssh -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=15 -o ServerAliveCountMax=4 "$host" \
    "export PATH=/opt/homebrew/bin:/usr/local/bin:\$PATH; cd ~/repos/ai-usage && git pull -q --ff-only origin main; node scripts/archive-logs.mjs >/dev/null && A=\$PWD/.archive && CLAUDE_CONFIG_DIR=\$A/claude CODEX_HOME=\$A/codex KIMI_CODE_HOME=\$A/kimi AI_USAGE_MACHINE=$host node reporter/collect.mjs >/dev/null && cat data/machines/$host.json" > "$tmp" && node -e 'JSON.parse(require("fs").readFileSync(process.argv[1]))' "$tmp"; then
    mv "$tmp" "data/machines/$host.json"
  else
    rm -f "$tmp"
    echo "remote $host: no fresh slice"
  fi
done
node scripts/merge.mjs
node scripts/render-svg.mjs
git add data/machines public/usage.json public/card.svg
git -c user.name="ai-usage-live" -c user.email="actions@users.noreply.github.com" \
  commit -q -m "data: live usage from $AI_USAGE_MACHINE"
git push -q -f origin HEAD:refs/heads/data
# Offsite copy of the archive, at most once an hour, in the background so a
# slow upload never delays publishing. Append-only: no --delete. A lock dir
# keeps two copies from running at once.
if [ -n "${AI_USAGE_NAS:-}" ]; then
  STAMP="$AI_USAGE_ARCHIVE/.nas-sync"
  LOCK="$AI_USAGE_ARCHIVE/.nas-sync.lock"
  if [ -z "$(find "$STAMP" -mmin -60 2>/dev/null)" ] && mkdir "$LOCK" 2>/dev/null; then
    nohup bash -c 'rsync -a --timeout=300 -e "ssh -o BatchMode=yes -o ConnectTimeout=10" "$1/" "$2/$3/" && touch "$1/.nas-sync"; rmdir "$1/.nas-sync.lock"' \
      _ "$AI_USAGE_ARCHIVE" "$AI_USAGE_NAS" "$AI_USAGE_MACHINE" >/dev/null 2>&1 &
  fi
fi

echo "published $(node -e 'console.log(require("./public/usage.json").headline.tokens2026)') tokens (2026) at $(date -u +%FT%TZ)"
