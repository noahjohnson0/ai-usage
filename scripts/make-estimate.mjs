// Writes data/machines/estimate-<from>-<to>.json: an ESTIMATED Claude slice for a
// stretch with no recorded transcripts (the machine that held them was retired,
// or Claude Code pruned them). The rate is a straight line between two measured
// daily rates, one before and one after the gap, so it is labelled as an estimate
// in the model list and never presented as measured data.
//
// usage: node scripts/make-estimate.mjs <from> <to> <rateBefore/day> <rateAfter/day> [recordedInGap]
// recordedInGap: tokens some slice already recorded inside the window; subtracted
// so those days are not counted twice.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [from, to, before, after, recorded = 0] = process.argv.slice(2);
if (!from || !to || !before || !after) {
  console.error("usage: make-estimate.mjs <from> <to> <rateBefore/day> <rateAfter/day>");
  process.exit(2);
}
const days = Math.round((Date.parse(to) - Date.parse(from)) / 86400000) + 1;
const total = Math.max(0, Math.round(((Number(before) + Number(after)) / 2) * days - Number(recorded)));
const repoRoot = path.resolve(fileURLToPath(import.meta.url), "../..");
const id = `estimate-${from}-${to}`;
const slice = {
  schema: 1,
  machine: { id, hostname: "estimate", platform: "estimate", arch: "none" },
  collectedAt: new Date(Date.parse(to) + 86399000).toISOString(),
  estimate: { from, to, days, rateBeforePerDay: Number(before), rateAfterPerDay: Number(after), recordedInGap: Number(recorded), method: "linear between measured daily rates" },
  tools: {
    claude: {
      available: true,
      source: "estimate",
      totals: { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, totalTokens: total },
      totalTokens2026: from.startsWith("2026") ? total : 0,
      totalTokensMonth: 0,
      models: [{ model: `estimated (unrecorded ${from} to ${to})`, totalTokens: total }],
      daily: [],
    },
  },
};
const out = path.join(repoRoot, "data", "machines", `${id}.json`);
fs.writeFileSync(out, JSON.stringify(slice, null, 2) + "\n");
console.log(`${id}: ${days} days, ${total.toLocaleString()} tokens -> ${path.relative(repoRoot, out)}`);
