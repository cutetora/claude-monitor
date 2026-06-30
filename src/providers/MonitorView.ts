import * as vscode from "vscode";
import { collectWorkflows, WorkflowInfo } from "../data/workflows";
import { collectUsage, UsageSummary } from "../data/usage";
import { collectMcp, McpSummary } from "../data/mcp";
import { estimateCost } from "../data/cost";
import { collectRecentProjects, RecentProject } from "../data/projects";
import { collectPlan, PlanInfo } from "../data/plan";
import { computeAutoLimits, AutoLimits } from "../data/autolimit";
import { collectBgTasks, BgTask } from "../data/bgtasks";
import { fetchUsdJpy } from "../data/fxrate";
import {
  loadTodos,
  saveTodos,
  addTodo,
  patchTodo,
  deleteTodo,
  moveTodo,
  reorderTodos,
  Todo,
} from "../data/todos";
import { resolveClaudeDir, resolveLimits, resolveResets, resolveCostConfig } from "../data/paths";

export class MonitorViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = "claudeMonitor.view";
  private view?: vscode.WebviewView;
  private autoCache?: AutoLimits;
  private autoCalcMs = 0;
  private fxRate?: number;
  private fxAtMs = 0;
  private fxInFlight = false;

  constructor(private readonly extensionUri: vscode.Uri) {}

  /** USD/JPY を取得（設定優先・6h キャッシュ・非同期で取れたら再描画）。 */
  private ensureFx(): number | undefined {
    const manual = vscode.workspace
      .getConfiguration("claudeMonitor")
      .get<number>("usdJpyRate", 0);
    if (manual && manual > 0) return manual;
    const now = Date.now();
    if (!this.fxInFlight && (!this.fxRate || now - this.fxAtMs > 6 * 3600 * 1000)) {
      this.fxInFlight = true;
      fetchUsdJpy()
        .then((r) => {
          if (r) {
            this.fxRate = r;
            this.fxAtMs = Date.now();
            this.refresh();
          }
        })
        .finally(() => {
          this.fxInFlight = false;
        });
    }
    return this.fxRate;
  }

  /** 自動上限（実績ピーク）。重いので10分キャッシュ。 */
  private getAutoLimits(dir: string): AutoLimits {
    const now = Date.now();
    if (!this.autoCache || now - this.autoCalcMs > 10 * 60 * 1000) {
      try {
        this.autoCache = computeAutoLimits(dir);
      } catch {
        this.autoCache = {
          auto5h: 0,
          autoWeekly: 0,
          monthly: {
            input: 0,
            output: 0,
            cacheWrite: 0,
            cacheRead: 0,
            total: 0,
            effective: 0,
            byModel: {},
          },
        };
      }
      this.autoCalcMs = now;
    }
    return this.autoCache;
  }

  resolveWebviewView(webviewView: vscode.WebviewView) {
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, "media")],
    };
    webviewView.webview.html = this.getHtml(webviewView.webview);

    webviewView.webview.onDidReceiveMessage((msg) => {
      if (msg?.type === "refresh") this.refresh();
      else if (msg?.type === "calibrate") this.handleCalibrate();
      else if (msg?.type === "autoCalibrate") this.handleAutoCalibrate();
      else if (msg?.type === "openProject" && typeof msg.path === "string") {
        const uri = vscode.Uri.file(msg.path);
        vscode.commands.executeCommand("vscode.openFolder", uri, {
          forceNewWindow: true,
        });
      } else if (msg?.type && String(msg.type).startsWith("todo")) {
        this.handleTodo(msg);
      }
    });

    this.refresh();
  }

  /** 集計しなおして WebView へ送る。 */
  refresh() {
    if (!this.view) return;
    const dir = resolveClaudeDir();
    let workflows: WorkflowInfo[] = [];
    let usage: UsageSummary | undefined;
    let mcp: McpSummary | undefined;
    let recentProjects: RecentProject[] = [];
    let todos: Todo[] = [];
    let plan: PlanInfo | null = null;
    let bgTasks: BgTask[] = [];
    let error: string | undefined;
    try {
      workflows = collectWorkflows(dir);
      usage = collectUsage(dir);
      mcp = collectMcp(dir);
      recentProjects = collectRecentProjects(dir);
      todos = loadTodos(dir);
      plan = collectPlan();
      bgTasks = collectBgTasks();
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    // 上限: 手動較正値があればそれ、無ければ自動推定(実績ピーク)
    const manual = resolveLimits();
    const auto = this.getAutoLimits(dir);
    const limits = {
      limit5h: manual.limit5h > 0 ? manual.limit5h : auto.auto5h,
      limitWeekly: manual.limitWeekly > 0 ? manual.limitWeekly : auto.autoWeekly,
      auto5h: manual.limit5h <= 0,
      autoWeekly: manual.limitWeekly <= 0,
    };

    const costCfg = resolveCostConfig();
    let cost:
      | { window5h: number | null; weekly: number | null; monthly: number | null }
      | undefined;
    if (usage && costCfg.showCost) {
      cost = {
        window5h: estimateCost(usage.window5h, costCfg.pricing),
        weekly: estimateCost(usage.weekly, costCfg.pricing),
        monthly: estimateCost(auto.monthly, costCfg.pricing),
      };
    }
    this.view.webview.postMessage({
      type: "data",
      payload: {
        workflows,
        usage,
        mcp,
        cost,
        monthly: auto.monthly,
        ...(() => {
          const c = vscode.workspace.getConfiguration("claudeMonitor");
          const ovr = c.get<number>("planMonthlyUsd", 0) || 0;
          const taxRate = c.get<number>("taxRate", 0.1) || 0;
          const base = plan?.monthlyUsd ?? 0;
          // 手動指定は税込の最終額として尊重。自動は公式定価(税抜)に税を上乗せ。
          const planUsd = ovr > 0 ? ovr : Math.round(base * (1 + taxRate));
          return { planMonthlyUsd: planUsd, planTaxIncluded: ovr <= 0 && taxRate > 0 };
        })(),
        usdJpy: this.ensureFx() ?? null,
        contextMax:
          vscode.workspace.getConfiguration("claudeMonitor").get<number>("contextWindowTokens", 1000000) ||
          1000000,
        recentProjects,
        todos,
        plan,
        bgTasks,
        currentProject: currentProjectPath(),
        limits,
        resets: resolveResets(),
        error,
        generatedAt: Date.now(),
      },
    });
  }

  /** ログから上限を自動推定し直す（手動較正を解除して自動モードに戻す）。 */
  private async handleAutoCalibrate() {
    const dir = resolveClaudeDir();
    const cfg = vscode.workspace.getConfiguration("claudeMonitor");
    await cfg.update("limit5hTokens", 0, vscode.ConfigurationTarget.Global);
    await cfg.update("limitWeeklyTokens", 0, vscode.ConfigurationTarget.Global);
    this.autoCache = undefined; // キャッシュ破棄で即再計算
    this.autoCalcMs = 0;
    const auto = this.getAutoLimits(dir);
    this.refresh();
    vscode.window.showInformationMessage(
      `Claude Monitor: ログから自動設定しました（5h上限≈${fmtTok(auto.auto5h)} / 週≈${fmtTok(auto.autoWeekly)}・実績ピーク基準）。`
    );
  }

  /**
   * /usage の表示%を手入力してもらい、現在の集計トークンから推定上限を逆算して
   * 設定に保存する（/usage は対話専用で自動取得できないため、これが現実的な較正）。
   */
  private async handleCalibrate() {
    const dir = resolveClaudeDir();
    let usage: UsageSummary;
    try {
      usage = collectUsage(dir);
    } catch (e) {
      vscode.window.showErrorMessage(
        "Claude Monitor: 集計に失敗しました — " +
          (e instanceof Error ? e.message : String(e))
      );
      return;
    }
    const cfg = vscode.workspace.getConfiguration("claudeMonitor");

    // 戻り値: "cancelled"(Esc) | "skipped"(空Enter) | number(較正値) | "zero"(集計0で不可)
    const ask = async (
      label: string,
      used: number,
      key: string
    ): Promise<"cancelled" | "skipped" | "zero" | number> => {
      const v = await vscode.window.showInputBox({
        title: `Claude Monitor 較正 — ${label}`,
        ignoreFocusOut: true, // /usage を別画面で見ながら入力するため必須
        prompt: `/usage の「${label}」使用率(%)を入力（空Enterでスキップ / Escで中止）。現在の実効集計: ${fmtTok(used)} tok`,
        validateInput: (s) =>
          !s.trim() || /^\d{1,3}(\.\d+)?$/.test(s.trim())
            ? null
            : "0〜100 の数値を入れてね",
      });
      if (v === undefined) return "cancelled"; // Esc
      if (!v.trim()) return "skipped"; // 空Enter
      const pct = parseFloat(v.trim());
      if (!(pct > 0 && pct <= 100)) return "skipped";
      if (used <= 0) return "zero"; // 集計0だと逆算不能
      const limit = Math.round(used / (pct / 100));
      await cfg.update(key, limit, vscode.ConfigurationTarget.Global);
      return limit;
    };

    // /usage の「リセットまで」も任意で取り込み、正確なカウントダウンに使う
    const askReset = async (label: string, key: string) => {
      const v = await vscode.window.showInputBox({
        title: `Claude Monitor 較正 — ${label}のリセット`,
        ignoreFocusOut: true,
        prompt: `/usage の「${label}」が **あと何分後** にリセットされるか（空でスキップ）。例: 2時間13分なら 133`,
        validateInput: (s) =>
          !s.trim() || /^\d{1,5}$/.test(s.trim()) ? null : "分を整数で",
      });
      if (v && v.trim()) {
        const mins = parseInt(v.trim(), 10);
        if (mins >= 0) {
          await cfg.update(key, Date.now() + mins * 60000, vscode.ConfigurationTarget.Global);
          return true;
        }
      }
      return false;
    };

    const updated: string[] = [];
    const r5 = await ask("5時間窓", usage.window5h.effective, "limit5hTokens");
    if (r5 === "cancelled") return; // 中止なら週間は尋ねない
    if (r5 === "zero") {
      vscode.window.showWarningMessage(
        "Claude Monitor: 5時間窓の実効集計が0tokのため較正できません（少し使ってから再試行）。"
      );
    } else if (typeof r5 === "number") {
      updated.push(`5h上限=${fmtTok(r5)}`);
    }
    if (await askReset("5時間窓", "reset5hAt")) updated.push("5hリセット時刻");

    const rw = await ask("週間", usage.weekly.effective, "limitWeeklyTokens");
    if (rw === "zero") {
      vscode.window.showWarningMessage(
        "Claude Monitor: 週間の実効集計が0tokのため較正できません。"
      );
    } else if (typeof rw === "number") {
      updated.push(`週間上限=${fmtTok(rw)}`);
    }
    if (await askReset("週間", "resetWeeklyAt")) updated.push("週間リセット時刻");

    this.refresh();
    if (updated.length) {
      vscode.window.showInformationMessage(
        "Claude Monitor: 較正しました（" + updated.join(" / ") + "）。"
      );
    } else if (rw !== "cancelled") {
      vscode.window.showInformationMessage(
        "Claude Monitor: 較正をスキップしました（変更なし）。"
      );
    }
  }

  /** TODO のミューテーション（add/set/delete/move）を適用してファイル保存＋再描画。 */
  private handleTodo(msg: {
    type: string;
    id?: string;
    project?: string;
    title?: string;
    patch?: Partial<Todo>;
    dir?: number;
    orderedIds?: string[];
  }) {
    const dir = resolveClaudeDir();
    let todos: Todo[];
    try {
      todos = loadTodos(dir);
    } catch {
      todos = [];
    }
    switch (msg.type) {
      case "todoAdd": {
        const project = msg.project || currentProjectPath() || "(no project)";
        if (msg.title && msg.title.trim()) {
          todos = addTodo(todos, project, msg.title, Date.now(), genId());
        }
        break;
      }
      case "todoSet":
        if (msg.id && msg.patch) todos = patchTodo(todos, msg.id, msg.patch);
        break;
      case "todoDelete":
        if (msg.id) todos = deleteTodo(todos, msg.id);
        break;
      case "todoMove":
        if (msg.id) todos = moveTodo(todos, msg.id, msg.dir ?? 1);
        break;
      case "todoReorder":
        if (msg.project !== undefined && Array.isArray(msg.orderedIds))
          todos = reorderTodos(todos, msg.project, msg.orderedIds);
        break;
      default:
        return;
    }
    try {
      saveTodos(dir, todos);
    } catch (e) {
      vscode.window.showErrorMessage(
        "Claude Monitor: TODO保存に失敗 — " +
          (e instanceof Error ? e.message : String(e))
      );
    }
    this.refresh();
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
  <main id="sections">
  <section id="usage">
    <h2><span class="drag-handle" draggable="true" title="ドラッグで並べ替え">⠿</span> 使用量 <span id="plan-badge" class="plan-badge"></span></h2>
    <div class="usage-tools">
      <button id="mode-compact" class="mini-btn" title="内訳を畳む簡易表示">簡易</button>
      <button id="mode-ultra" class="mini-btn" title="MAX/使用率/現ペースだけの超簡易">超簡易</button>
      <button id="auto-calib" class="mini-btn" title="ログから上限を自動推定し直す(自動モードに戻す)">自動</button>
      <button id="calibrate" class="mini-btn" title="/usage の%とリセット時刻を入力して較正">較正</button>
    </div>
    <div id="usage-body"></div>
  </section>
  <section id="workflows" class="sec-collapsible">
    <h2 class="sec-toggle" data-sec="workflows"><span class="drag-handle" draggable="true" title="ドラッグで並べ替え">⠿</span> <span class="sec-caret">▾</span> ワークフロー</h2>
    <div class="sec-body">
      <h3>実行中</h3>
      <div id="wf-running" class="list"></div>

      <h3 class="sec">完了 <span id="wf-recent-count" class="count-badge">0</span></h3>
      <div id="wf-recent" class="tiles"></div>

      <div id="wf-old-wrap">
        <button id="wf-old-toggle" class="done-toggle">
          <span id="wf-old-caret">▸</span>
          <span>古い履歴</span>
          <span id="wf-old-count" class="count-badge">0</span>
        </button>
        <div id="wf-old" class="tiles hidden"></div>
      </div>

      <div id="wf-detail" class="detail hidden"></div>
    </div>
  </section>
  <section id="bgtasks" class="sec-collapsible">
    <h2 class="sec-toggle" data-sec="bgtasks"><span class="drag-handle" draggable="true" title="ドラッグで並べ替え">⠿</span> <span class="sec-caret">▾</span> バックグラウンド <span id="bg-count" class="count-badge">0</span></h2>
    <div class="sec-body">
      <div id="bg-list"></div>
    </div>
  </section>
  <section id="mcp" class="sec-collapsible">
    <h2 class="sec-toggle" data-sec="mcp"><span class="drag-handle" draggable="true" title="ドラッグで並べ替え">⠿</span> <span class="sec-caret">▾</span> MCP <span id="mcp-count" class="count-badge">0</span></h2>
    <div class="sec-body">
      <div id="mcp-list" class="mcp-list"></div>
    </div>
  </section>
  <section id="projects" class="sec-collapsible">
    <h2 class="sec-toggle" data-sec="projects"><span class="drag-handle" draggable="true" title="ドラッグで並べ替え">⠿</span> <span class="sec-caret">▾</span> 最近のプロジェクト</h2>
    <div class="sec-body">
      <div id="proj-list" class="proj-list"></div>
    </div>
  </section>
  <section id="todos" class="sec-collapsible">
    <h2 class="sec-toggle" data-sec="todos"><span class="drag-handle" draggable="true" title="ドラッグで並べ替え">⠿</span> <span class="sec-caret">▾</span> TODO <span id="todo-count" class="count-badge">0</span></h2>
    <div class="sec-body">
      <div class="todo-add">
        <input id="todo-input" type="text" placeholder="TODOを追加（現プロジェクト）" />
        <button id="todo-add-btn" class="mini-btn">追加</button>
      </div>
      <div class="todo-tools">
        並び:
        <select id="todo-sort">
          <option value="manual">手動(D&D)</option>
          <option value="priority">優先度</option>
          <option value="due">期限</option>
          <option value="created">作成順</option>
        </select>
      </div>
      <div id="todo-groups"></div>
    </div>
  </section>
  </main>
  <footer id="status"></footer>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}

/** 現在のワークスペースのパス（TODO の所属プロジェクト既定）。 */
function currentProjectPath(): string {
  const f = vscode.workspace.workspaceFolders;
  return f && f.length ? f[0].uri.fsPath : "";
}

function genId(): string {
  return (
    Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
  );
}

function fmtTok(n: number): string {
  if (n >= 1e9) return (n / 1e9).toFixed(2) + "B";
  if (n >= 1e6) return (n / 1e6).toFixed(1) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(0) + "k";
  return String(n);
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
