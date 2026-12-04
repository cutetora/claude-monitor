import * as vscode from "vscode";
import { MonitorViewProvider } from "./providers/MonitorView";
import { FlowViewProvider } from "./providers/FlowView";
import { ClaudeWatcher } from "./watch";
import { resolveClaudeDir } from "./data/paths";
import { setupClaudeCodeTodo } from "./setupIntegration";
import { registerTasks } from "./tasks/panel";

export function activate(context: vscode.ExtensionContext) {
  // 枠消化の履歴は globalStorage に貯める（拡張の再インストールで消えない領域）
  const provider = new MonitorViewProvider(context.extensionUri, context.globalStorageUri);
  context.subscriptions.push({ dispose: () => provider.dispose() });

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      MonitorViewProvider.viewType,
      provider
    )
  );

  // Flow パネル（今のセッションの枝分かれ表示）。5時間枠の % とリセット時刻は Monitor 側から借りる
  const flow = new FlowViewProvider(context.extensionUri, () => provider.currentQuota());
  context.subscriptions.push({ dispose: () => flow.dispose() });
  context.subscriptions.push(vscode.window.registerWebviewViewProvider(FlowViewProvider.viewType, flow));
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("claudeMonitor.flow.charaDir")) flow.onConfigChanged();
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("claudeMonitor.refresh", () =>
      provider.refresh()
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("claudeMonitor.setupClaudeCodeTodo", () =>
      setupClaudeCodeTodo(context)
    )
  );

  registerTasks(context, resolveClaudeDir());

  const debounceMs = vscode.workspace
    .getConfiguration("claudeMonitor")
    .get<number>("refreshDebounceMs", 1000);

  const watcher = new ClaudeWatcher(resolveClaudeDir(), debounceMs, () =>
    provider.refresh()
  );
  watcher.start();
  context.subscriptions.push({ dispose: () => watcher.dispose() });

  // アイドル中でも OAuth 実測%やリセット残時間を更新するため、定期的に再描画する。
  // ローカル集計は mtime で窓外ファイルを捨てるので毎分でも軽い。
  const tick = setInterval(() => provider.refresh(), 60 * 1000);
  context.subscriptions.push({ dispose: () => clearInterval(tick) });

  // 設定（推定上限など）変更時も即再描画
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("claudeMonitor")) provider.refresh();
    })
  );
}

export function deactivate() {}
