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
node reporter/collect.mjs
node scripts/merge.mjs
node scripts/render-svg.mjs
git add data/machines public/usage.json public/card.svg
git -c user.name="ai-usage-live" -c user.email="actions@users.noreply.github.com" \
  commit -q -m "data: live usage from $AI_USAGE_MACHINE"
git push -q -f origin HEAD:refs/heads/data
echo "published $(node -e 'console.log(require("./public/usage.json").headline.tokens2026)') tokens (2026) at $(date -u +%FT%TZ)"
