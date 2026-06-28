import * as vscode from "vscode";
import { collectWorkflows, WorkflowInfo } from "../data/workflows";
import { collectUsage, UsageSummary } from "../data/usage";
import { resolveClaudeDir, resolveLimits } from "../data/paths";

export class MonitorViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = "claudeMonitor.view";
  private view?: vscode.WebviewView;

  constructor(private readonly extensionUri: vscode.Uri) {}

  resolveWebviewView(webviewView: vscode.WebviewView) {
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, "media")],
    };
    webviewView.webview.html = this.getHtml(webviewView.webview);

    webviewView.webview.onDidReceiveMessage((msg) => {
      if (msg?.type === "refresh") this.refresh();
    });

    this.refresh();
  }

  /** 集計しなおして WebView へ送る。 */
  refresh() {
    if (!this.view) return;
    const dir = resolveClaudeDir();
    let workflows: WorkflowInfo[] = [];
    let usage: UsageSummary | undefined;
    let error: string | undefined;
    try {
      workflows = collectWorkflows(dir);
      usage = collectUsage(dir);
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    this.view.webview.postMessage({
      type: "data",
      payload: {
        workflows,
        usage,
        limits: resolveLimits(),
        error,
        generatedAt: Date.now(),
      },
    });
  }

  private getHtml(webview: vscode.Webview): string {
    const nonce = makeNonce();
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, "media", "main.js")
    );
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, "media", "main.css")
    );
    const csp = [
      `default-src 'none'`,
      `style-src ${webview.cspSource}`,
      `script-src 'nonce-${nonce}'`,
      `img-src ${webview.cspSource}`,
    ].join("; ");

    return `<!DOCTYPE html>
<html lang="ja">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link href="${styleUri}" rel="stylesheet" />
  <title>Claude Monitor</title>
</head>
<body>
  <header>
    <span class="title">⚡ Claude Monitor</span>
    <button id="refresh" title="更新">⟳</button>
  </header>
  <section id="usage">
    <h2>使用量</h2>
    <div id="usage-body"></div>
  </section>
  <section id="workflows">
    <h2>実行中</h2>
    <div id="wf-running" class="list"></div>

    <h2 class="sec">完了 <span id="wf-recent-count" class="count-badge">0</span></h2>
    <div id="wf-recent" class="tiles"></div>

    <div id="wf-old-wrap">
      <button id="wf-old-toggle" class="done-toggle">
        <span id="wf-old-caret">▸</span>
        <span>古い履歴</span>
        <span id="wf-old-count" class="count-badge">0</span>
      </button>
      <div id="wf-old" class="tiles" style="display:none"></div>
    </div>

    <div id="wf-detail" class="detail" style="display:none"></div>
  </section>
  <footer id="status"></footer>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}

function makeNonce(): string {
  const chars =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let out = "";
  for (let i = 0; i < 24; i++) {
    out += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return out;
}
