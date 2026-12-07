// Count my commits per day across every GitHub and Commitwell repository, as a
// daily activity signal. Writes data/commit-activity.json: { days: { "YYYY-MM-DD": n } }.
//
// Each repo is fetched as a blobless bare clone into a cache dir (reused on the
// next run), then `git log --all --no-merges` lists commits whose author email is
// mine. Commits are de-duplicated by SHA, so a repo mirrored on both forges
// counts once.
//
//   node scripts/commit-activity.mjs [--since 2026-05-01] [--email you@example.com]
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(fileURLToPath(import.meta.url), "../..");
const arg = (k, d) => {
  const i = process.argv.indexOf(k);
  return i > 0 ? process.argv[i + 1] : d;
};
const SINCE = arg("--since", "2026-05-01");
const EMAILS = (arg("--email", "") || execFileSync("git", ["config", "user.email"]).toString().trim()).split(",");
const CACHE = process.env.COMMIT_CACHE || path.join(repoRoot, ".cache", "repos");
fs.mkdirSync(CACHE, { recursive: true });
const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 28, ...opts }).toString();

const urls = [];
const ghUser = sh("gh", ["api", "user", "--jq", ".login"]).trim();
for (const r of JSON.parse(sh("gh", ["repo", "list", ghUser, "--limit", "500", "--json", "nameWithOwner,pushedAt"]))) {
  if (r.pushedAt >= SINCE) urls.push({ key: `gh/${r.nameWithOwner}`, url: `https://github.com/${r.nameWithOwner}.git` });
}
try {
  const cw = JSON.parse(sh("cw", ["repo", "list", "--json"]));
  for (const r of Array.isArray(cw) ? cw : cw.repositories || cw.items || []) {
    const full = r.full_name || r.fullName || `${r.owner?.login || r.owner}/${r.name}`;
    urls.push({ key: `cw/${full}`, url: `https://git.commitwell.dev/${full}.git` });
  }
} catch (e) {
  console.error("commitwell list failed:", e.message.split("\n")[0]);
}

const days = {};
const seen = new Set();
let ok = 0;
for (const { key, url } of urls) {
  const dir = path.join(CACHE, key.replace(/[^\w.-]+/g, "_") + ".git");
  try {
    if (fs.existsSync(dir)) sh("git", ["-C", dir, "fetch", "-q", "--prune", "origin", "+refs/heads/*:refs/heads/*"], { timeout: 300000 });
    else sh("git", ["clone", "-q", "--bare", "--filter=blob:none", url, dir], { timeout: 600000 });
    const log = sh("git", ["-C", dir, "log", "--all", "--no-merges", `--since=${SINCE}`, "--format=%H %ae %ad", "--date=short"]);
    for (const line of log.split("\n")) {
      const [sha, email, date] = line.split(" ");
      if (!sha || seen.has(sha) || !EMAILS.includes(email)) continue;
      seen.add(sha);
      days[date] = (days[date] || 0) + 1;
    }
    ok++;
  } catch (e) {
    console.error(`${key}: ${(e.stderr?.toString() || e.message).split("\n")[0]}`);
  }
}
const out = path.join(repoRoot, "data", "commit-activity.json");
fs.writeFileSync(out, JSON.stringify({ since: SINCE, repos: ok, commits: seen.size, days: Object.fromEntries(Object.entries(days).sort()) }, null, 2) + "\n");
console.log(`${ok}/${urls.length} repos, ${seen.size} commits -> ${path.relative(repoRoot, out)}`);
