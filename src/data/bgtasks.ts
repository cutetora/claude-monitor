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
  title: string; // 起動時に記名した名前（1行目の "#TASK ..." マーカー）。無ければ ""
  first: string; // 出力の最初の行（何のタスクか。マーカーは除く）
  last: string; // 出力の最後の行（今やってる内容・進捗）
}

function clean(s: string): string {
  return s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").trim();
}

// 記名マーカー: 出力先頭付近の「#TASK <説明>」（: や全角： も許容）。
// タスク起動時に本処理の前へ echo して、パネルの見出しにする規約。
export const TASK_MARKER = /^#\s*TASK[:：\s]\s*(.+)$/i;

/**
 * 非空行の配列から、記名(title)＝最初の #TASK マーカー説明 と、
 * first＝マーカーを除いた最初の非空行（実出力プレビュー）を取り出す純関数。
 */
export function extractHeadInfo(headLines: string[]): { title: string; first: string } {
  let title = "";
  let first = "";
  for (const l of headLines) {
    const m = l.match(TASK_MARKER);
    if (m && !title) {
      title = m[1].trim().slice(0, 100);
      continue; // マーカー行はプレビューに出さない
    }
    if (!first) first = l.slice(0, 100);
    if (title && first) break;
  }
  return { title, first };
}

/**
 * 出力ファイルの先頭/末尾チャンクから、記名(title)・最初の非空行・最後の非空行を読む。
 * title は先頭チャンク内で最初に見つかった #TASK マーカー。first はマーカーを除いた
 * 最初の非空行（＝実出力のプレビュー）。
 */
function firstLastLines(
  file: string,
  size: number
): { title: string; first: string; last: string } {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, "r");
    const len = Math.min(2048, size);
    if (len <= 0) return { title: "", first: "", last: "" };
    // 先頭チャンク
    const head = Buffer.alloc(len);
    fs.readSync(fd, head, 0, len, 0);
    const headLines = clean(head.toString("utf8")).split(/\r?\n/).map(clean).filter((l) => l);
    // 末尾チャンク
    const tail = Buffer.alloc(len);
    fs.readSync(fd, tail, 0, len, Math.max(0, size - len));
    const tailLines = clean(tail.toString("utf8")).split(/\r?\n/).map(clean).filter((l) => l);

    const { title, first } = extractHeadInfo(headLines);
    return {
      title,
      first,
      last: tailLines.length ? tailLines[tailLines.length - 1].slice(0, 100) : "",
    };
  } catch {
    return { title: "", first: "", last: "" };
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
            const fl = firstLastLines(full, st.size);
            out.push({
              id: f.name.replace(/\.output$/, ""),
              project: p.name,
              mtimeMs: st.mtimeMs,
              size: st.size,
              title: fl.title,
              first: fl.first,
              last: fl.last,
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
