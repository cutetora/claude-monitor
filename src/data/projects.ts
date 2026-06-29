import * as fs from "fs";
import * as path from "path";

/**
 * 最近アクティブだったプロジェクト一覧。
 *   ~/.claude/projects/<encodedDir>/<session>.jsonl のうち最新 mtime を
 *   プロジェクトの最終活動時刻とする。表示パスは jsonl 内の "cwd"（正確）から取る。
 */

export interface RecentProject {
  name: string; // 表示名（cwd の basename）
  cwdPath: string; // 実パス（jsonl の cwd）
  lastMs: number; // 最終活動時刻
}

/** ファイル先頭チャンクだけ読んで最初の cwd を拾う（巨大 jsonl を全読みしない）。 */
function readCwd(file: string): string {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(131072);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const text = buf.toString("utf8", 0, n);
    // チャンク内で最初に現れる cwd を拾う（1行目に無いこともある）
    const m = text.match(/"cwd"\s*:\s*"((?:[^"\\]|\\.)*)"/);
    if (m) return JSON.parse('"' + m[1] + '"');
  } catch {
    /* ignore */
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
  return "";
}

export function collectRecentProjects(
  claudeDir: string,
  limit = 6
): RecentProject[] {
  const root = path.join(claudeDir, "projects");
  let dirs: fs.Dirent[] = [];
  try {
    dirs = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }

  const out: RecentProject[] = [];
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const pdir = path.join(root, d.name);
    let files: fs.Dirent[] = [];
    try {
      files = fs.readdirSync(pdir, { withFileTypes: true });
    } catch {
      continue;
    }
    let latest = "";
    let latestMs = 0;
    for (const f of files) {
      if (!f.isFile() || !f.name.endsWith(".jsonl")) continue;
      const full = path.join(pdir, f.name);
      try {
        const m = fs.statSync(full).mtimeMs;
        if (m > latestMs) {
          latestMs = m;
          latest = full;
        }
      } catch {
        /* ignore */
      }
    }
    if (!latest) continue;
    const cwdPath = readCwd(latest) || d.name;
    const name = cwdPath ? path.basename(cwdPath.replace(/[\\/]+$/, "")) : d.name;
    out.push({ name, cwdPath, lastMs: latestMs });
  }

  out.sort((a, b) => b.lastMs - a.lastMs);
  return out.slice(0, limit);
}
