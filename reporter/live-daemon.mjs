// Live usage daemon. Runs on the machine where the agents run, follows the local
// logs every 3 s and writes each new response's tokens to the site's Firebase
// Realtime Database as a bump (a server-side increment), at the pace the
// responses were logged. Browsers subscribe to /live and see each bump at once.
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
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { collectKimi } from "./adapters/kimi.mjs";
import { collectCodex } from "./adapters/codex.mjs";
import { rtdb, inc, now as serverNow } from "./rtdb.mjs";

const repoRoot = path.resolve(fileURLToPath(import.meta.url), "../..");
const secrets = JSON.parse(fs.readFileSync(path.join(repoRoot, "reporter", "secrets.local.json"), "utf8"));
const DB_URL = process.env.LIVE_DB_URL || secrets.LIVE_DB_URL;
const MACHINE = process.env.AI_USAGE_MACHINE || os.hostname();
const WORKTREE = process.env.LIVE_WORKTREE || path.join(path.dirname(repoRoot), "ai-usage-worktrees", "live");
const TICK_MS = 3000; // read the logs
const SLOW_MS = 60000; // re-read the snapshot, Kimi and Codex; check the database
if (!DB_URL || !secrets.LIVE_DB_SA) throw new Error("LIVE_DB_URL and LIVE_DB_SA are required (reporter/secrets.local.json)");
const db = rtdb(DB_URL, secrets.LIVE_DB_SA);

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

// Between full walks (every FULL_EVERY ticks, which also finds new transcripts)
// only re-read files written in the last KEEP_MS: stat-ing every transcript
// every 3 s kept the daemon at ~10% CPU on a machine with thousands of them.
const FULL_EVERY = 10;
let tickNo = 0;
function scanClaudeFast() {
  if (++tickNo % FULL_EVERY === 0) return scanClaude();
  const cutoff = Date.now() - KEEP_MS;
  for (const [f, t] of lastWrite) if (t >= cutoff) readNew(f, false);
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
  // Read the last published snapshot from the data branch, not the worktree's
  // files: publish-live.sh resets the worktree to main (stale numbers) while it
  // collects, and a read in that window used to drop the base by billions.
  const show = (f) => execFileSync("git", ["-C", WORKTREE, "show", `origin/data:${f}`], { encoding: "utf8", maxBuffer: 64 << 20 });
  try {
    snap = JSON.parse(show("public/usage.json"));
    mine = JSON.parse(show(`data/machines/${MACHINE}.json`));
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

// ---- Bumps to the Realtime Database ------------------------------------------
// /live holds { tokens2026, tokensMonth, totalTokens, agents, at, machine,
// perMin: { <unix minute>: tokens } }. Every TICK_MS the daemon reads the logs;
// each new Claude response becomes one bump (a server-side increment of its
// tokens), sent at the same spacing the responses were logged, about one tick
// behind. Kimi and Codex changes are bumped at once. Writes go out one at a
// time from this one writer, and once a minute the absolute totals are written
// too, which corrects any bump that failed or was applied twice.
let planned = null; // tokens2026 once every bump so far has been sent
let enqueued = null; // tokens2026 once every bump handed to the queue is sent
let lastAgents = null;
let latest = null;
const minutes = new Set();
const queue = [];
let writing = false;

function headline() {
  const add = claudeSince() + state.kimi + state.codex;
  return {
    tokens2026: state.base.tokens2026 + add,
    tokensMonth: state.base.tokensMonth + add,
    totalTokens: state.base.totalTokens + add,
  };
}

async function drain() {
  if (writing) return;
  writing = true;
  try {
    while (queue.length) {
      try {
        await db.patch("live", queue[0]);
        queue.shift();
      } catch (e) {
        log("write failed:", e.message);
        break; // retried on the next tick
      }
    }
  } finally {
    writing = false;
  }
}

function enqueue(body) {
  queue.push(body);
  if (queue.length > 1000) queue.splice(0, queue.length - 1000); // the next full write corrects the total
  drain();
}

function bump(n, agents) {
  if (n <= 0) return;
  enqueued += n;
  const m = Math.floor(Date.now() / 60000);
  minutes.add(m);
  enqueue({ tokens2026: inc(n), tokensMonth: inc(n), totalTokens: inc(n), [`perMin/${m}`]: inc(n), agents, at: serverNow });
}

function tick() {
  const got = fresh || [];
  fresh = [];
  if (!state.base || planned == null) return;
  latest = headline();
  const agents = liveAgents();
  const now = Date.now();
  const d = latest.tokens2026 - planned; // the total never goes down
  if (d <= 0) {
    if (agents !== lastAgents) enqueue({ agents, at: serverNow });
    else drain();
    lastAgents = agents;
    return;
  }
  lastAgents = agents;
  planned = latest.tokens2026;
  const msgs = got.filter((m) => m.at > state.since && m.at <= now).sort((a, b) => a.at - b.at);
  const other = d - msgs.reduce((s, m) => s + m.n, 0);
  if (other < 0 || !msgs.length) return bump(d, agents);
  bump(other, agents); // Kimi or Codex moved
  const start = now - TICK_MS;
  for (const m of msgs) setTimeout(() => bump(m.n, agents), Math.max(0, Math.min(TICK_MS, m.at - start)));
}

function writeTotals() {
  if (enqueued == null || !latest) return;
  const lag = latest.tokens2026 - enqueued; // bumps still waiting on a timer
  const body = {
    tokens2026: enqueued,
    tokensMonth: Math.max(0, latest.tokensMonth - lag),
    totalTokens: Math.max(enqueued, latest.totalTokens - lag),
    agents: lastAgents ?? 0,
    machine: MACHINE,
    at: serverNow,
  };
  const cut = Math.floor(Date.now() / 60000) - 60;
  for (const m of minutes)
    if (m <= cut) {
      body[`perMin/${m}`] = null;
      minutes.delete(m);
    }
  enqueue(body);
}

// ---- Main -------------------------------------------------------------------
const t0 = Date.now();
scanClaude(true);
await refreshSlow();
if (!state.base) throw new Error("no snapshot to start from");
latest = headline();
let remote = null;
try {
  remote = await db.get("live");
} catch (e) {
  log("read failed:", e.message);
}
for (const k of Object.keys(remote?.perMin || {})) minutes.add(Number(k));
planned = enqueued = Math.max(latest.tokens2026, remote?.tokens2026 || 0);
lastAgents = liveAgents();
fresh = [];
writeTotals();
log(`started in ${Date.now() - t0} ms: ${files.size} transcripts, ${recent.size} recent messages; bumping ${DB_URL}/live every ${TICK_MS / 1000}s as ${MACHINE}`);

setInterval(() => {
  scanClaudeFast();
  tick();
}, TICK_MS);
setInterval(async () => {
  await refreshSlow();
  writeTotals();
}, SLOW_MS);
