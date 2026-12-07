// Live usage daemon. Runs on the machine where the agents run, follows the local
// logs, samples measured totals every 3 s and posts them to the ai-usage-live
// Worker in a batch every 30 s.
//
// The base is the merged usage.json in the live worktree, which publish-live.sh
// rebuilds every 5 minutes from ccusage and the other adapters. On top of it the
// daemon adds what this machine logged since that snapshot was collected:
// - Claude Code: assistant messages appended to transcripts with a timestamp after
//   the snapshot, each counted once (message id + request id).
// - Kimi and Codex: the adapters' current totals minus the snapshot's, re-read
//   once a minute (they are fast).
// So the live number and the usage page always agree, and both are measured.
//
//   AI_USAGE_MACHINE=m5 node reporter/live-daemon.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { collectKimi } from "./adapters/kimi.mjs";
import { collectCodex } from "./adapters/codex.mjs";

const repoRoot = path.resolve(fileURLToPath(import.meta.url), "../..");
const secrets = JSON.parse(fs.readFileSync(path.join(repoRoot, "reporter", "secrets.local.json"), "utf8"));
const LIVE_URL = process.env.LIVE_URL || secrets.LIVE_URL;
const TOKEN = process.env.LIVE_WRITE_TOKEN || secrets.LIVE_WRITE_TOKEN;
const MACHINE = process.env.AI_USAGE_MACHINE || os.hostname();
const WORKTREE = process.env.LIVE_WORKTREE || path.join(path.dirname(repoRoot), "ai-usage-worktrees", "live");
const TICK_MS = 3000; // sample
const POST_MS = 30000; // send the samples
const SLOW_MS = 60000; // re-read the snapshot, Kimi and Codex
if (!LIVE_URL || !TOKEN) throw new Error("LIVE_URL and LIVE_WRITE_TOKEN are required (reporter/secrets.local.json)");

const log = (...a) => console.log(new Date().toISOString(), ...a);

// ---- Claude: tail transcripts, keep recent messages ---------------------------
function claudeDirs() {
  const raw = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
  const dirs = raw.split(",").map((d) => path.join(d.trim(), "projects")).filter((d) => fs.existsSync(d));
  return [...new Set(dirs.map((d) => fs.realpathSync(d)))];
}

function* walk(dir, want = (name) => name.endsWith(".jsonl")) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(p, want);
    else if (want(e.name)) yield p;
  }
}

const KEEP_MS = 2 * 60 * 60 * 1000; // longer than any gap between snapshots
const files = new Map(); // path -> { offset, rest }
const recent = new Map(); // id:request -> { at, n }

function countLine(line) {
  if (!line.includes('"usage"')) return;
  let j;
  try {
    j = JSON.parse(line);
  } catch {
    return;
  }
  const u = j?.message?.usage;
  if (!u || j.type !== "assistant") return;
  const at = Date.parse(j.timestamp || "");
  if (!Number.isFinite(at) || at < Date.now() - KEEP_MS) return;
  const key = j.message?.id && j.requestId ? j.message.id + ":" + j.requestId : `${at}:${line.length}`;
  if (recent.has(key)) return;
  const n =
    (u.input_tokens || 0) + (u.output_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
  recent.set(key, { at, n });
  if (fresh) fresh.push({ at, n });
}
let fresh = null; // messages counted since the last sample (null during the first scan)

// Live agents: a session (or subagent) transcript written in the last 90 s.
const ACTIVE_MS = 90_000;
const lastWrite = new Map(); // path -> mtimeMs

function readNew(file, skipExisting) {
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    return;
  }
  lastWrite.set(file, st.mtimeMs);
  let f = files.get(file);
  if (!f) {
    f = { offset: skipExisting ? st.size : 0, rest: "" };
    files.set(file, f);
  }
  if (st.size < f.offset) Object.assign(f, { offset: 0, rest: "" }); // truncated or replaced
  if (st.size === f.offset) return;
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(Math.min(8 * 1024 * 1024, st.size - f.offset));
    while (f.offset < st.size) {
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, st.size - f.offset), f.offset);
      if (n <= 0) break;
      f.offset += n;
      const lines = (f.rest + buf.toString("utf8", 0, n)).split("\n");
      f.rest = lines.pop();
      for (const line of lines) countLine(line);
    }
  } finally {
    fs.closeSync(fd);
  }
}

// First pass skips history (the snapshot covers it) but reads the last 2 hours
// of each recently written file, so messages since the snapshot are not missed.
function scanClaude(first = false) {
  const cutoff = Date.now() - KEEP_MS;
  for (const dir of claudeDirs())
    for (const f of walk(dir)) {
      if (first) {
        let st;
        try {
          st = fs.statSync(f);
        } catch {
          continue;
        }
        readNew(f, st.mtimeMs < cutoff);
      } else readNew(f, false);
    }
  for (const [k, v] of recent) if (v.at < cutoff) recent.delete(k);
}

// Kimi and Codex sessions count as live agents too.
function otherActiveSessions(now) {
  let n = 0;
  const roots = [
    path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "sessions"),
    path.join(process.env.KIMI_CODE_HOME || path.join(os.homedir(), ".kimi-code"), "sessions"),
  ];
  for (const root of roots) {
    for (const f of walk(root, (name) => name.endsWith(".jsonl"))) {
      try {
        if (now - fs.statSync(f).mtimeMs < ACTIVE_MS) n++;
      } catch {
        /* gone */
      }
    }
  }
  return n;
}

function liveAgents() {
  const now = Date.now();
  let n = 0;
  for (const [f, t] of lastWrite) {
    if (now - t < ACTIVE_MS) n++;
    else if (now - t > KEEP_MS) lastWrite.delete(f);
  }
  return n + otherActiveSessions(now);
}

// ---- Snapshot, Kimi and Codex ---------------------------------------------------
const state = { base: null, since: 0, kimi: 0, codex: 0 };

async function refreshSlow() {
  let snap, mine;
  try {
    snap = JSON.parse(fs.readFileSync(path.join(WORKTREE, "public", "usage.json"), "utf8"));
    mine = JSON.parse(fs.readFileSync(path.join(WORKTREE, "data", "machines", `${MACHINE}.json`), "utf8"));
  } catch (e) {
    log("snapshot unavailable:", e.message);
    return;
  }
  state.base = snap.headline;
  state.since = Date.parse(mine.collectedAt);
  for (const [name, fn] of [["kimi", collectKimi], ["codex", collectCodex]]) {
    try {
      const r = await fn();
      const before = mine.tools?.[name]?.available ? mine.tools[name].totalTokens2026 || 0 : 0;
      if (r?.available) state[name] = Math.max(0, (r.totalTokens2026 || 0) - before);
    } catch (e) {
      log(`${name} read failed:`, e.message);
    }
  }
}

function claudeSince() {
  let n = 0;
  for (const v of recent.values()) if (v.at > state.since) n += v.n;
  return n;
}

// ---- Sample and post ------------------------------------------------------------
// Every TICK_MS the daemon reads the logs and adds one sample per new Claude
// response, stamped with the time the response was logged, so the site's count
// steps when the real responses landed rather than on a fixed beat. Kimi, Codex
// and agent-count changes get a sample stamped now. The samples go to the Worker
// in one post every POST_MS, which lets its Durable Object sleep between posts
// (the free tier caps how long it is awake per day; a post every 3 s kept it
// awake around the clock). The site replays each batch at its recorded pace.
let pending = []; // { t, tok, agents }
let lastKept = null;
let lastHeadline = null;
function keep(t, tok, agents) {
  t = Math.max(t, lastKept?.t ?? 0); // keep the replay in order
  lastKept = { t, tok, agents };
  pending.push(lastKept);
}
function sample() {
  const got = fresh || [];
  fresh = [];
  if (!state.base) return;
  const add = claudeSince() + state.kimi + state.codex;
  const headline = {
    tokens2026: state.base.tokens2026 + add,
    tokensMonth: state.base.tokensMonth + add,
    totalTokens: state.base.totalTokens + add,
  };
  const agents = liveAgents();
  const now = Date.now();
  const msgs = got.filter((m) => m.at > state.since && m.at <= now).sort((a, b) => a.at - b.at);
  let tok = headline.tokens2026 - msgs.reduce((s, m) => s + m.n, 0);
  if (lastKept && tok > lastKept.tok) keep(now - 1, tok, agents); // Kimi or Codex moved
  for (const m of msgs) keep(m.at, (tok += m.n), agents);
  if (!lastKept || lastKept.tok !== headline.tokens2026 || lastKept.agents !== agents) keep(now, headline.tokens2026, agents);
  lastHeadline = headline;
  if (pending.length > 600) pending = pending.slice(-600);
}

async function post() {
  if (!pending.length) return;
  const batch = pending;
  const last = { ...batch[batch.length - 1], headline: lastHeadline };
  try {
    const r = await fetch(`${LIVE_URL}/update`, {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        headline: last.headline,
        agents: last.agents,
        machine: MACHINE,
        samples: batch.slice(-200).map(({ t, tok, agents }) => ({ t, tok, agents })),
      }),
      signal: AbortSignal.timeout(10000),
    });
    if (r.ok) pending = pending.slice(batch.length);
    else log("post failed:", r.status);
  } catch (e) {
    log("post failed:", e.message);
  }
}

// ---- Main -------------------------------------------------------------------
const t0 = Date.now();
scanClaude(true);
await refreshSlow();
log(`started in ${Date.now() - t0} ms: ${files.size} transcripts, ${recent.size} recent messages; sampling every ${TICK_MS / 1000}s, posting to ${LIVE_URL} every ${POST_MS / 1000}s as ${MACHINE}`);
sample();
await post();

setInterval(() => {
  scanClaude();
  sample();
}, TICK_MS);
let posting = false;
setInterval(async () => {
  if (posting) return;
  posting = true;
  try {
    await post();
  } finally {
    posting = false;
  }
}, POST_MS);
setInterval(refreshSlow, SLOW_MS);
