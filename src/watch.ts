import * as fs from "fs";
import * as path from "path";

/**
 * ~/.claude/projects 配下を監視し、journal.jsonl / *.meta.json に
 * 変更があればデバウンスしてコールバックを呼ぶ。
 *
 * 依存を増やさないため Node 標準の fs.watch を使う（recursive）。
 * recursive は Windows / macOS で対応。Linux では非対応なので、
 * その場合はフォールバックの定期ポーリングで補う。
 * （M1 はワークフロー進捗のみ。M2 以降で対象を広げる。）
 */
export class ClaudeWatcher {
  private watcher?: fs.FSWatcher;
  private pollTimer?: NodeJS.Timeout;
  private debounceTimer?: NodeJS.Timeout;

  constructor(
    private claudeDir: string,
    private debounceMs: number,
    private onChange: () => void
  ) {}

  start() {
    const target = path.join(this.claudeDir, "projects");
    if (!fs.existsSync(target)) return;

    try {
      this.watcher = fs.watch(
        target,
        { recursive: true },
        (_event, filename) => {
          if (!filename) {
            this.fire();
            return;
          }
          const base = path.basename(filename.toString());
          // *.jsonl = セッションログ(使用量) + journal.jsonl(実行中WF)、
          // *.meta.json = agentメタ、wf_*.json = 完了WFの権威ファイル
          if (
            base.endsWith(".jsonl") ||
            base.endsWith(".meta.json") ||
            (base.startsWith("wf_") && base.endsWith(".json"))
          ) {
            this.fire();
          }
        }
      );
    } catch {
      // recursive 非対応プラットフォーム等 → ポーリングにフォールバック
      this.startPolling();
    }
  }

  private startPolling() {
    const interval = Math.max(3000, this.debounceMs * 3);
    this.pollTimer = setInterval(() => this.onChange(), interval);
  }

  private fire() {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => this.onChange(), this.debounceMs);
  }

  dispose() {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.watcher?.close();
  }
}
