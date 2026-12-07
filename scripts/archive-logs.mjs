// Keep every agent log forever without changing the tools' own retention.
//
// Claude Code deletes transcripts older than cleanupPeriodDays (30 by default).
// This mirrors the log trees into an archive with HARD LINKS: a link costs no
// disk space, the tools keep appending to the same file (same inode), and when a
// tool deletes its copy the archive's link keeps the data. Nothing in the archive
// is ever deleted. If a tool rewrites a file (new inode), the archive link is
// replaced only when the new file is at least as large, so no data is dropped.
//
//   node scripts/archive-logs.mjs            # default sources, archive in <repo>/.archive
//   AI_USAGE_ARCHIVE=/path node scripts/archive-logs.mjs
//
// The collector reads the archive (see publish-live.sh), so totals never drop
// when a tool prunes its logs.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(fileURLToPath(import.meta.url), "../..");
export const ARCHIVE = process.env.AI_USAGE_ARCHIVE || path.join(repoRoot, ".archive");
const home = os.homedir();

// name -> source dir. The archive keeps the layout each tool expects:
//   .archive/claude/projects, .archive/codex/sessions, .archive/kimi/sessions
function sources() {
  const claudeDirs = (process.env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"))
    .split(",")
    .map((d) => path.join(d.trim(), "projects"))
    .filter((d) => fs.existsSync(d))
    .map((d) => fs.realpathSync(d));
  return [
    ...[...new Set(claudeDirs)].map((src) => ({ src, dst: path.join(ARCHIVE, "claude", "projects") })),
    { src: path.join(process.env.CODEX_HOME || path.join(home, ".codex"), "sessions"), dst: path.join(ARCHIVE, "codex", "sessions") },
    { src: path.join(process.env.KIMI_CODE_HOME || path.join(home, ".kimi-code"), "sessions"), dst: path.join(ARCHIVE, "kimi", "sessions") },
  ].filter((s) => fs.existsSync(s.src));
}

function* walk(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (e.isFile()) yield p;
  }
}

export function archive() {
  const stats = { linked: 0, relinked: 0, kept: 0, failed: 0 };
  for (const { src, dst } of sources()) {
    for (const file of walk(src)) {
      const rel = path.relative(src, file);
      const out = path.join(dst, rel);
      let s;
      try {
        s = fs.statSync(file);
      } catch {
        continue;
      }
      let a = null;
      try {
        a = fs.statSync(out);
      } catch {
        /* not archived yet */
      }
      try {
        if (!a) {
          fs.mkdirSync(path.dirname(out), { recursive: true });
          fs.linkSync(file, out);
          stats.linked++;
        } else if (a.ino !== s.ino && s.size >= a.size) {
          const tmp = out + ".relink";
          fs.rmSync(tmp, { force: true });
          fs.linkSync(file, tmp);
          fs.renameSync(tmp, out);
          stats.relinked++;
        } else stats.kept++;
      } catch (e) {
        stats.failed++;
        if (stats.failed <= 3) console.error(`archive: ${rel}: ${e.message}`);
      }
    }
  }
  return stats;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const t0 = Date.now();
  const s = archive();
  console.log(`archive ${ARCHIVE}: ${s.linked} new, ${s.relinked} relinked, ${s.kept} kept, ${s.failed} failed (${Date.now() - t0} ms)`);
  if (s.failed) process.exitCode = 1;
}
