import * as path from "path";
import chokidar, { FSWatcher } from "chokidar";

/**
 * ~/.claude/projects 配下の journal.jsonl を監視し、
 * 変更があればデバウンスしてコールバックを呼ぶ。
 * （M1 はワークフロー進捗のみ。使用量等は M2 以降で監視対象を広げる。）
 */
export class ClaudeWatcher {
  private watcher?: FSWatcher;
  private timer?: NodeJS.Timeout;

  constructor(
    private claudeDir: string,
    private debounceMs: number,
    private onChange: () => void
  ) {}

  start() {
    const target = path.join(this.claudeDir, "projects");
    this.watcher = chokidar.watch(target, {
      ignoreInitial: true,
      depth: 8,
      // journal.jsonl と meta.json のみ気にする
      ignored: (p: string) => {
        // ディレクトリは通す（中の対象ファイルに到達させる）
        if (!path.extname(p)) return false;
        const base = path.basename(p);
        return base !== "journal.jsonl" && !base.endsWith(".meta.json");
      },
    });

    const fire = () => {
      if (this.timer) clearTimeout(this.timer);
      this.timer = setTimeout(() => this.onChange(), this.debounceMs);
    };
    this.watcher.on("add", fire).on("change", fire).on("unlink", fire);
  }

  dispose() {
    if (this.timer) clearTimeout(this.timer);
    this.watcher?.close();
  }
}
