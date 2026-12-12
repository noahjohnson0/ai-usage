import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import zlib from "node:zlib";

// Codex (ChatGPT plan) has no usage API, BUT the Codex CLI writes session
// "rollout" JSONL under ~/.codex/sessions/**, and each carries cumulative
// total_token_usage plus the live rate_limits snapshot. So — exactly like Claude
// via ccusage — Codex usage is a pure LOCAL read: no API call, no cookie, no
// quota burned. Per-machine (rollouts are local), so the merge sums across hosts.

function sessionsDir() {
  const base = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  return path.join(base, "sessions");
}

function* walkJsonl(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walkJsonl(p);
    else if (e.name.endsWith(".jsonl") || e.name.endsWith(".jsonl.zst")) yield p;
  }
}

// Per-file parse state, kept between calls. The live daemon calls collectCodex()
// every minute; re-reading and decompressing every rollout each time (hundreds of
// MB, the active ones growing) kept it at ~50% CPU and ~1 GB. Now a plain .jsonl
// is read from where the last call stopped, and a .zst (written once) only once.
const fileCache = new Map(); // path -> { size, mtimeMs, ino, offset, rest, summary }

function newSummary() {
  return { sessionDate: "", model: "gpt-5-codex", cum: null, latestTs: "", limitPercent: null, weeklyPercent: null };
}

function feed(s, line) {
  if (!line) return;
  let j;
  try {
    j = JSON.parse(line);
  } catch {
    return;
  }
  const ts = j.timestamp || "";
  if (j.type === "session_meta") {
    s.sessionDate = j.payload?.timestamp || ts || s.sessionDate;
    if (j.payload?.model) s.model = j.payload.model;
  }
  if (j.type === "turn_context" && j.payload?.model) s.model = j.payload.model;
  if (j.payload?.type === "token_count" && j.payload?.info?.total_token_usage) {
    s.cum = j.payload.info.total_token_usage;
    if (!s.sessionDate) s.sessionDate = ts;
    const rl = j.payload.rate_limits;
    if (rl && ts >= s.latestTs) {
      s.latestTs = ts;
      if (rl.primary?.used_percent != null) s.limitPercent = rl.primary.used_percent;
      if (rl.secondary?.used_percent != null) s.weeklyPercent = rl.secondary.used_percent;
    }
  }
}

function summarize(f) {
  let st;
  try {
    st = fs.statSync(f);
  } catch {
    return null;
  }
  let c = fileCache.get(f);
  if (c && c.size === st.size && c.mtimeMs === st.mtimeMs && c.ino === st.ino) return c.summary;
  try {
    if (f.endsWith(".zst")) {
      if (!zlib.zstdDecompressSync) return null; // needs Node 22.15+
      const s = newSummary();
      for (const line of zlib.zstdDecompressSync(fs.readFileSync(f)).toString("utf8").split("\n")) feed(s, line);
      fileCache.set(f, { size: st.size, mtimeMs: st.mtimeMs, ino: st.ino, summary: s });
      return s;
    }
    if (!c || c.ino !== st.ino || st.size < c.offset) {
      c = { offset: 0, rest: "", summary: newSummary() };
    }
    const fd = fs.openSync(f, "r");
    try {
      const buf = Buffer.alloc(Math.min(8 << 20, Math.max(1, st.size - c.offset)));
      while (c.offset < st.size) {
        const n = fs.readSync(fd, buf, 0, Math.min(buf.length, st.size - c.offset), c.offset);
        if (n <= 0) break;
        c.offset += n;
        const lines = (c.rest + buf.toString("utf8", 0, n)).split("\n");
        c.rest = lines.pop();
        for (const line of lines) feed(c.summary, line);
      }
    } finally {
      fs.closeSync(fd);
    }
    Object.assign(c, { size: st.size, mtimeMs: st.mtimeMs, ino: st.ino });
    fileCache.set(f, c);
    // A final line without a newline is complete JSON once the writer stops;
    // count it on a copy so the next call still continues from the newline.
    if (c.rest) {
      const s = { ...c.summary };
      feed(s, c.rest);
      return s;
    }
    return c.summary;
  } catch {
    return null;
  }
}

export async function collectCodex() {
  const dir = sessionsDir();
  if (!fs.existsSync(dir)) return { available: false, note: "no codex sessions on this machine" };
  // Codex compresses older rollouts to .jsonl.zst. Read those too, and count a
  // session once if both forms exist.
  const all = [...walkJsonl(dir)];
  const plain = new Set(all.filter((f) => f.endsWith(".jsonl")));
  const files = all.filter((f) => !(f.endsWith(".zst") && plain.has(f.slice(0, -4))));
  if (!files.length) return { available: false, note: "no codex rollout files" };

  const monthStart = new Date().toISOString().slice(0, 7) + "-01";
  const totals = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 };
  const byModel = new Map();
  const byDay = new Map();
  let totalTokens2026 = 0;
  let totalTokensMonth = 0;
  let latestTs = "";
  let limitPercent = null; // 5h primary window
  let weeklyPercent = null; // secondary window if present

  const seen = new Set(files);
  for (const k of fileCache.keys()) if (!seen.has(k)) fileCache.delete(k);
  for (const f of files) {
    const s = summarize(f);
    if (!s) continue;
    const { sessionDate, model, cum } = s;
    if (s.latestTs && s.latestTs >= latestTs) {
      latestTs = s.latestTs;
      if (s.limitPercent != null) limitPercent = s.limitPercent;
      if (s.weeklyPercent != null) weeklyPercent = s.weeklyPercent;
    }
    if (!cum) continue;
    const day = (sessionDate || "").slice(0, 10);
    totals.inputTokens += cum.input_tokens || 0;
    totals.cachedInputTokens += cum.cached_input_tokens || 0;
    totals.outputTokens += cum.output_tokens || 0;
    totals.reasoningOutputTokens += cum.reasoning_output_tokens || 0;
    totals.totalTokens += cum.total_tokens || 0;
    if (day >= "2026-01-01") totalTokens2026 += cum.total_tokens || 0;
    if (day >= monthStart) totalTokensMonth += cum.total_tokens || 0;
    const p = byModel.get(model) || { model, totalTokens: 0 };
    p.totalTokens += cum.total_tokens || 0;
    byModel.set(model, p);
    if (day) byDay.set(day, (byDay.get(day) || 0) + (cum.total_tokens || 0));
  }

  return {
    available: true,
    source: "local:codex-rollouts",
    totals,
    totalTokens: totals.totalTokens,
    totalTokens2026,
    totalTokensMonth,
    models: [...byModel.values()].sort((a, b) => b.totalTokens - a.totalTokens),
    daily: [...byDay.entries()].map(([date, totalTokens]) => ({ date, totalTokens })).sort((a, b) => (a.date < b.date ? -1 : 1)),
    limitPercent, // % of rolling 5h window used (latest snapshot)
    weeklyPercent,
    sessions: files.length,
  };
}
