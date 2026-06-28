import * as vscode from "vscode";
import { collectWorkflows, WorkflowInfo } from "../data/workflows";
import { resolveClaudeDir } from "../data/paths";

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
    let workflows: WorkflowInfo[] = [];
    let error: string | undefined;
    try {
      workflows = collectWorkflows(resolveClaudeDir());
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    this.view.webview.postMessage({
      type: "data",
      payload: { workflows, error, generatedAt: Date.now() },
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
  <section id="workflows">
    <h2>Workflows</h2>
    <div id="wf-list" class="list"></div>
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
