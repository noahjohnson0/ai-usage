// Fill days whose agent logs were pruned before they were collected, using my
// commit activity as the daily signal.
//
// tokens per commit = (tokens on calibration days) / (commits on those days)
// filled day        = max(0, commits that day * tokens per commit - tokens already recorded that day)
//
// Writes data/machines/<id>-history.json, a Claude slice with one entry per
// filled day, reported under the machine the work happened on.
//
//   node scripts/backfill-from-commits.mjs --from 2026-06-17 --to 2026-10-18 \
//     --cal-from 2026-10-19 --cal-to 2026-11-17 --machine max [--usage path/to/usage.json]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(fileURLToPath(import.meta.url), "../..");
const arg = (k, d) => {
  const i = process.argv.indexOf(k);
  return i > 0 ? process.argv[i + 1] : d;
};
const FROM = arg("--from");
const TO = arg("--to");
const CAL_FROM = arg("--cal-from");
const CAL_TO = arg("--cal-to");
const MACHINE = arg("--machine", "max");
const USAGE = arg("--usage", path.join(repoRoot, "public", "usage.json"));
if (!FROM || !TO || !CAL_FROM || !CAL_TO) {
  console.error("need --from --to --cal-from --cal-to");
  process.exit(2);
}

const commits = JSON.parse(fs.readFileSync(path.join(repoRoot, "data", "commit-activity.json"), "utf8")).days;
const usage = JSON.parse(fs.readFileSync(USAGE, "utf8"));
const outFile = path.join(repoRoot, "data", "machines", `${MACHINE}-history.json`);
// Recorded tokens per day, without a previous run of this script.
const recorded = new Map((usage.dailyCombined || []).map((d) => [d.date, d.totalTokens]));
try {
  const prev = JSON.parse(fs.readFileSync(outFile, "utf8"));
  for (const d of prev.tools.claude.daily) recorded.set(d.date, (recorded.get(d.date) || 0) - d.totalTokens);
} catch {
  /* first run */
}

const inRange = (d, a, b) => d >= a && d <= b;
let calTok = 0;
let calCommits = 0;
for (const [d, n] of Object.entries(commits)) if (inRange(d, CAL_FROM, CAL_TO)) calCommits += n;
for (const [d, n] of recorded) if (inRange(d, CAL_FROM, CAL_TO)) calTok += n;
if (!calCommits) throw new Error("no commits in the calibration window");
const perCommit = calTok / calCommits;

const daily = [];
for (let t = Date.parse(FROM + "T00:00:00Z"); t <= Date.parse(TO + "T00:00:00Z"); t += 86400000) {
  const date = new Date(t).toISOString().slice(0, 10);
  const fill = Math.round((commits[date] || 0) * perCommit - Math.max(0, recorded.get(date) || 0));
  if (fill > 0) daily.push({ date, totalTokens: fill });
}
const total = daily.reduce((a, d) => a + d.totalTokens, 0);
const slice = {
  schema: 1,
  machine: { id: MACHINE, platform: "darwin" },
  collectedAt: new Date(Date.parse(TO + "T23:59:59Z")).toISOString(),
  tools: {
    claude: {
      available: true,
      source: "commit-activity",
      totals: { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, totalTokens: total },
      totalTokens2026: TO.startsWith("2026") ? total : 0,
      totalTokensMonth: 0,
      models: [],
      daily,
    },
  },
};
fs.writeFileSync(outFile, JSON.stringify(slice, null, 2) + "\n");
console.log(
  `calibration ${CAL_FROM}..${CAL_TO}: ${calCommits} commits, ${(calTok / 1e9).toFixed(2)}B tokens, ${Math.round(perCommit).toLocaleString()} per commit`
);
console.log(`${FROM}..${TO}: ${daily.length} days filled, ${(total / 1e9).toFixed(2)}B tokens -> ${path.relative(repoRoot, outFile)}`);
