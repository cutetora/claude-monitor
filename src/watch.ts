import * as fs from "fs";
import * as os from "os";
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
  private rootWatcher?: fs.FSWatcher;
  private tmpWatcher?: fs.FSWatcher;
  private codexWatcher?: fs.FSWatcher;
  private pollTimer?: NodeJS.Timeout;
  private debounceTimer?: NodeJS.Timeout;

  constructor(
    private claudeDir: string,
    private debounceMs: number,
    private onChange: () => void
  ) {}

  start() {
    // Codex のセッションログも見る。CLI と VS Code 拡張が同じ ~/.codex を共有するので、
    // 拡張側のセッション進行もここに追記される＝ライブ表示の更新契機になる。
    this.startCodex();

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
      // ~/.claude 直下の TODO ファイル（Claude が外部編集しても反映させる）
      try {
        this.rootWatcher = fs.watch(this.claudeDir, (_e, filename) => {
          const b = filename ? path.basename(filename.toString()) : "";
          if (!filename || b === "claude-monitor-todos.json" || b === "claude-monitor-pricing.json") {
            this.fire();
          }
        });
      } catch {
        /* 直下監視できなくても致命的でない */
      }

      // <tmp>/claude 配下の *.output（バックグラウンドタスクの出力）を監視
      try {
        const tmpClaude = path.join(os.tmpdir(), "claude");
        if (fs.existsSync(tmpClaude)) {
          this.tmpWatcher = fs.watch(
            tmpClaude,
            { recursive: true },
            (_e, filename) => {
              if (!filename || filename.toString().endsWith(".output")) this.fire();
            }
          );
        }
      } catch {
        /* tmp 監視できなくても致命的でない */
      }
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

  /** ~/.codex/sessions を監視する。無ければ何もしない。 */
  private startCodex() {
    const home = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
    const target = path.join(home, "sessions");
    if (!fs.existsSync(target)) return;
    try {
      this.codexWatcher = fs.watch(target, { recursive: true }, (_e, filename) => {
        if (!filename || filename.toString().endsWith(".jsonl")) this.fire();
      });
    } catch {
      /* recursive 非対応なら既存のポーリングで拾う */
    }
  }

  dispose() {
    this.codexWatcher?.close();
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.rootWatcher?.close();
    this.tmpWatcher?.close();
    this.watcher?.close();
  }
}
