import * as vscode from "vscode";
import { MonitorViewProvider } from "./providers/MonitorView";
import { ClaudeWatcher } from "./watch";
import { resolveClaudeDir } from "./data/paths";

export function activate(context: vscode.ExtensionContext) {
  const provider = new MonitorViewProvider(context.extensionUri);

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      MonitorViewProvider.viewType,
      provider
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("claudeMonitor.refresh", () =>
      provider.refresh()
    )
  );

  const debounceMs = vscode.workspace
    .getConfiguration("claudeMonitor")
    .get<number>("refreshDebounceMs", 1000);

  const watcher = new ClaudeWatcher(resolveClaudeDir(), debounceMs, () =>
    provider.refresh()
  );
  watcher.start();
  context.subscriptions.push({ dispose: () => watcher.dispose() });

  // 設定（推定上限など）変更時も即再描画
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("claudeMonitor")) provider.refresh();
    })
  );
}

export function deactivate() {}
