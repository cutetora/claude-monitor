import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/**
 * バックグラウンドタスク（run_in_background の Bash / エージェント / ワークフロー）の
 * 「稼働中＆生存」確認。
 *
 * データ源: <tmp>/claude/<proj>/<session>/tasks/<taskId>.output
 *   タスク実行中はこの出力ファイルが更新され続ける。完了後は更新が止まる
 *   （ファイル自体はセッション跨ぎで残る場合があるため、"最近更新されたか" で判定）。
 *
 * 取れるのは: 件数 / 各タスクの最終出力時刻(=生存) / 出力サイズ。
 * 取れないのは: 真の進捗% や 残り時間（バックグラウンドBash等は構造化進捗を持たない）。
 */

export interface BgTask {
  id: string;
  project: string; // projスラッグ
  mtimeMs: number; // 最終出力時刻
  size: number;
  preview: string; // 出力末尾の1行（今やってる内容が分かる）
}

/** 出力ファイル末尾の最後の非空行を読む（大きい場合も末尾チャンクのみ）。 */
function tailLine(file: string, size: number): string {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, "r");
    const len = Math.min(2048, size);
    if (len <= 0) return "";
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, Math.max(0, size - len));
    const lines = buf
      .toString("utf8")
      // ANSI エスケープ(色など)を除去
      .replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    return lines.length ? lines[lines.length - 1].slice(0, 100) : "";
  } catch {
    return "";
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

export function collectBgTasks(activeWindowMs = 180000): BgTask[] {
  const root = path.join(os.tmpdir(), "claude");
  const now = Date.now();
  const out: BgTask[] = [];

  let projs: fs.Dirent[] = [];
  try {
    projs = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const p of projs) {
    if (!p.isDirectory()) continue;
    const pdir = path.join(root, p.name);
    let sessions: fs.Dirent[] = [];
    try {
      sessions = fs.readdirSync(pdir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const s of sessions) {
      if (!s.isDirectory()) continue;
      const tasksDir = path.join(pdir, s.name, "tasks");
      let files: fs.Dirent[] = [];
      try {
        files = fs.readdirSync(tasksDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const f of files) {
        if (!f.isFile() || !f.name.endsWith(".output")) continue;
        const full = path.join(tasksDir, f.name);
        try {
          const st = fs.statSync(full);
          if (now - st.mtimeMs <= activeWindowMs) {
            out.push({
              id: f.name.replace(/\.output$/, ""),
              project: p.name,
              mtimeMs: st.mtimeMs,
              size: st.size,
              preview: tailLine(full, st.size),
            });
          }
        } catch {
          /* ignore */
        }
      }
    }
  }

  out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return out;
}
