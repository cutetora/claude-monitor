import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import { resolveClaudeDir, resolveCostConfig } from "../data/paths";
import { rateFor } from "../data/cost";
import { computeSavings, sessionRows } from "../data/savings";
import { FlowSession, ModelWindow, pickSessionFile, familyOf, splitConsult, CONSULT_AGENT } from "../data/flow";
import { FlowAutomation } from "./flowAutomation";
import { EFFORTS, CONSULT_MODELS, readEffort, setEffort, readModel, setModel, type Effort, type ConsultModel } from "../data/advisoragent";
import { collectCodexSessions, type CodexSessionInfo } from "../data/codexsession";
import { resolveCodexDir } from "../data/codexplan";
import { readAdvisorModel, writeAdvisorModel } from "../data/advisorsetting";

/** キャラのフォルダ名と、各キャラが持ちうる表情 */
const CHARA_STATES = ["idle", "run", "done", "fail", "read", "think", "wait", "ask"];
// unity / codex は外部のツール。Claude のモデルではないので、キャラのフォルダ名だけ共通にする
const CHARA_FAMILIES: string[] = ["sonnet", "haiku", "opus", "fable", "unity", "codex", "sched", "git"];

const POLL_MS = 400;
const REPICK_MS = 5000;
const WINDOW_SCAN_MS = 15000;
const FIVE_H = 5 * 60 * 60 * 1000;
const CODEX_POLL_MS = 3000;

/**
 * Flow パネル: 今のセッションのメイン・サブエージェント・advisor の動きを枝分かれで見せる。
 * 見えている間だけ 0.4 秒ごとにログの差分を読む（Monitor パネルの重い全体更新とは別系統）。
 */
export class FlowViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = "claudeMonitor.flow";
  private view?: vscode.WebviewView;
  private timer?: NodeJS.Timeout;
  private session?: FlowSession;
  private window = new ModelWindow();
  private lastPick = 0;
  private lastWindowScan = 0;
  private dirty = true;
  private codex: CodexSessionInfo[] = [];
  private lastCodexPoll = 0;
  private settingsMtime = 0;
  private auto: FlowAutomation;
  private autoTimer?: NodeJS.Timeout;
  private advisorCached: string | null = null;
  private readonly extensionUri: vscode.Uri;
  private readonly getQuota: () => { pct5h: number | null; reset5hAt: number | null; src: string; pctWeekly: number | null; resetWeeklyAt: number | null } | null;

  constructor(
    extensionUri: vscode.Uri,
    getQuota: () => { pct5h: number | null; reset5hAt: number | null; src: string; pctWeekly: number | null; resetWeeklyAt: number | null } | null
  ) {
    this.extensionUri = extensionUri;
    this.getQuota = getQuota;
    this.auto = new FlowAutomation({
      extensionUri,
      claudeDir: () => resolveClaudeDir(),
      session: () => this.session?.state,
      quota: () => this.getQuota(),
      changed: () => {
        this.dirty = true;
      },
    });
    // 定期実施の提案は、Flow パネルが見えていなくても出す（パネルの更新とは別の周期）
    this.autoTimer = setInterval(() => {
      void this.auto.checkPropose(Date.now());
      if (this.auto.jobsChanged()) this.dirty = true;
    }, 5000);
  }

  resolveWebviewView(view: vscode.WebviewView) {
    this.view = view;
    this.applyHtml();
    view.webview.onDidReceiveMessage((msg) => {
      if (msg?.type === "ready") {
        this.dirty = true;
        this.tick(true);
      } else if (msg?.type === "advisorToggle") {
        void this.toggleAdvisor();
      } else if (msg?.type === "consultEffort" && typeof msg.level === "string") {
        this.setConsultEffort(msg.level);
      } else if (msg?.type === "consultModel" && typeof msg.model === "string") {
        this.setConsultModel(msg.model);
      } else if (msg?.type === "gitCommit") void this.auto.gitCommit();
      else if (msg?.type === "gitPush") void this.auto.gitPush();
      else if (msg?.type === "schedStart") void this.auto.schedStart(this.extensionUri);
      else if (msg?.type === "schedStop") void this.auto.schedStop();
      else if (msg?.type === "schedApprove" && typeof msg.id === "string") void this.auto.schedApprove(msg.id, this.extensionUri);
      else if (msg?.type === "schedDecline" && typeof msg.id === "string") this.auto.schedDecline(msg.id);
      else if (msg?.type === "schedAck" && typeof msg.id === "string") void this.auto.schedAck(msg.id);
    });
    view.onDidChangeVisibility(() => (view.visible ? this.start() : this.stop()));
    view.onDidDispose(() => {
      this.stop();
      this.view = undefined;
    });
    this.start();
  }

  /** キャラのフォルダが変わると localResourceRoots から作り直す必要がある */
  onConfigChanged() {
    if (this.view) this.applyHtml();
  }

  dispose() {
    if (this.autoTimer) clearInterval(this.autoTimer);
    this.stop();
  }

  private settingsPath(): string {
    return path.join(resolveClaudeDir(), "settings.json");
  }

  /** ~/.claude/settings.json の advisorModel。無ければ null（advisor は有効化されていない） */
  private advisorSetting(): string | null {
    try {
      const st = fs.statSync(this.settingsPath());
      if (st.mtimeMs !== this.settingsMtime) {
        this.settingsMtime = st.mtimeMs;
        this.advisorCached = readAdvisorModel(fs.readFileSync(this.settingsPath(), "utf8"));
      }
    } catch {
      this.advisorCached = null;
    }
    return this.advisorCached;
  }

  /**
   * advisor の有効化／無効化。Claude Code の設定 ~/.claude/settings.json の advisorModel を書き換える（全プロジェクトの既定になる）。
   * 動いているセッションに反映されるかは未確認なので、新しいセッションで確実に効く、と案内する。
   */
  private async toggleAdvisor() {
    const file = this.settingsPath();
    const current = this.advisorSetting();
    let next: string | null;
    if (current) {
      const ok = await vscode.window.showWarningMessage(
        `advisor（${current}）を無効にします。~/.claude/settings.json の advisorModel を消します。`,
        { modal: true },
        "無効にする"
      );
      if (ok !== "無効にする") return;
      next = null;
    } else {
      const pick = await vscode.window.showQuickPick(
        [
          { label: "opus", description: "おすすめ。相談1回あたり数十セント程度（実測 約 $0.23）", detail: "メインが Sonnet のとき向き" },
          { label: "fable", description: "より高性能な分、単価は未確認", detail: "必要な時だけ使う想定" },
        ],
        { title: "advisor のモデルを選ぶ", placeHolder: "相談の都度、そこまでの会話全体をこのモデルが読みます（キャッシュは効きません）" }
      );
      if (!pick) return;
      const ok = await vscode.window.showWarningMessage(
        `advisor を ${pick.label} で有効にします。全プロジェクトの既定になり、新しいセッションから効きます。相談のたびに利用枠を使います。`,
        { modal: true },
        "有効にする"
      );
      if (ok !== "有効にする") return;
      next = pick.label;
    }
    try {
      const raw = fs.readFileSync(file, "utf8");
      const out = writeAdvisorModel(raw, next); // 先に作る（JSON が読めなければここで例外 → 何も書かない）
      const bak = file + ".flow-backup";
      if (!fs.existsSync(bak)) fs.copyFileSync(file, bak);
      fs.writeFileSync(file, out, "utf8");
      this.settingsMtime = 0;
      this.dirty = true;
      void vscode.window.showInformationMessage(next ? `advisor を ${next} で有効にしました。新しいセッションから効きます（今のセッションは /advisor ${next}）。` : "advisor を無効にしました。");
    } catch (e) {
      void vscode.window.showErrorMessage(`settings.json を更新できませんでした（コメント付き JSON などは未対応）: ${e instanceof Error ? e.message : e}`);
    }
  }

  private agentFile(): string {
    return path.join(resolveClaudeDir(), "agents", CONSULT_AGENT + ".md");
  }

  /** 相談役の定義ファイルの effort。ファイルが無ければ exists=false */
  private consultDef(): { exists: boolean; effort: Effort | null; model: string | null } {
    try {
      const raw = fs.readFileSync(this.agentFile(), "utf8");
      return { exists: true, effort: readEffort(raw), model: readModel(raw) };
    } catch {
      return { exists: false, effort: null, model: null };
    }
  }

  /** 深さのスイッチ。定義ファイルの effort の1行だけを書き換える（次に起動する相談役から効く） */
  private setConsultEffort(level: string) {
    if (!(EFFORTS as readonly string[]).includes(level)) return;
    try {
      const f = this.agentFile();
      const raw = fs.readFileSync(f, "utf8");
      const out = setEffort(raw, level as Effort);
      if (out !== raw) fs.writeFileSync(f, out, "utf8");
      this.dirty = true;
    } catch (e) {
      void vscode.window.showErrorMessage(`相談役の深さを変えられませんでした: ${e instanceof Error ? e.message : e}`);
    }
  }

  /** 相談に使うモデル。定義ファイルの model の1行だけを書き換える（次に起動する相談役から効く） */
  private setConsultModel(model: string) {
    if (!(CONSULT_MODELS as readonly string[]).includes(model)) return;
    try {
      const f = this.agentFile();
      const raw = fs.readFileSync(f, "utf8");
      const out = setModel(raw, model as ConsultModel);
      if (out !== raw) fs.writeFileSync(f, out, "utf8");
      this.dirty = true;
    } catch (e) {
      void vscode.window.showErrorMessage(`相談役のモデルを変えられませんでした: ${e instanceof Error ? e.message : e}`);
    }
  }

  private charaDir(): string | null {
    const raw = (vscode.workspace.getConfiguration("claudeMonitor").get<string>("flow.charaDir", "") || "").trim();
    if (!raw) return null;
    try {
      return fs.statSync(raw).isDirectory() ? raw : null;
    } catch {
      return null;
    }
  }

  private applyHtml() {
    if (!this.view) return;
    const roots = [vscode.Uri.joinPath(this.extensionUri, "media")];
    const cd = this.charaDir();
    if (cd) roots.push(vscode.Uri.file(cd));
    this.view.webview.options = { enableScripts: true, localResourceRoots: roots };
    this.view.webview.html = this.getHtml(this.view.webview);
    this.dirty = true;
  }

  private start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(false), POLL_MS);
  }

  private stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  private tick(force: boolean) {
    if (!this.view || (!this.view.visible && !force)) return;
    const now = Date.now();
    const projectsDir = path.join(resolveClaudeDir(), "projects");
    try {
      if (!this.session || now - this.lastPick > REPICK_MS) {
        this.lastPick = now;
        const ws = (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath);
        const file = pickSessionFile(projectsDir, ws, now);
        if (file && file !== this.session?.file) {
          this.session = new FlowSession(file);
          this.dirty = true;
        } else if (!file && this.session) {
          this.session = undefined;
          this.dirty = true;
        }
      }
      if (this.session && this.session.poll(now)) this.dirty = true;
      void this.auto.pollGit(now).then((c) => {
        if (c) this.dirty = true;
      });
      if (now - this.lastCodexPoll > CODEX_POLL_MS) {
        this.lastCodexPoll = now;
        const cfg = vscode.workspace.getConfiguration("claudeMonitor");
        const next = cfg.get<boolean>("codexEnabled", false)
          ? collectCodexSessions(resolveCodexDir(), { windowHours: 2, limit: 3 })
          : [];
        // 中身が変わった時だけ描き直す（毎回 dirty にすると 3 秒ごとに再描画してしまう）
        if (JSON.stringify(next.map((c) => [c.id, c.status, c.lastAt, c.toolCalls])) !== JSON.stringify(this.codex.map((c) => [c.id, c.status, c.lastAt, c.toolCalls]))) this.dirty = true;
        this.codex = next;
      }
      if (now - this.lastWindowScan > WINDOW_SCAN_MS) {
        this.lastWindowScan = now;
        const q = this.getQuota();
        const since = q?.reset5hAt && q.reset5hAt > now ? q.reset5hAt - FIVE_H : now - FIVE_H;
        this.window.scan(projectsDir, since);
        this.dirty = true;
      }
    } catch (e) {
      console.error("[claude-monitor] flow tick failed", e);
    }
    if (!this.dirty && !force) return;
    this.dirty = false;
    this.view.webview.postMessage({ type: "flow", payload: this.snapshot(now) });
  }

  private snapshot(now: number) {
    const pricing = resolveCostConfig().pricing;
    const cost = (model: string, inTok: number, outTok: number): number | null => {
      const r = rateFor(model, pricing);
      return r ? (inTok * r.in + outTok * r.out) / 1e6 : null;
    };
    const s = this.session;
    const st = s?.state;
    const calls = (st?.advisorCalls || []).map((c) => ({ ...c, costUsd: cost(c.model, c.inputTokens, c.outputTokens) }));
    const q = this.getQuota();
    // 節約カード: 「全部 baseline のモデルでやっていたら」との差。セッション単位と直近5時間の2通り
    const baseline = vscode.workspace.getConfiguration("claudeMonitor").get<string>("flow.savingsBaseline", "claude-opus-5-5") || "claude-opus-5-5";
    const rateOf = (m: string) => rateFor(m, pricing);
    const savings = {
      baseline,
      session: s && st
        ? computeSavings(
            sessionRows(st.usage, s.subList().map((x) => ({ advisor: x.agentType === CONSULT_AGENT, model: x.model, tokens: x.tokens })), st.advisorCalls),
            rateOf,
            baseline
          )
        : null,
      window: computeSavings(this.window.usageRows(), rateOf, baseline),
      // Codex が肩代わりした分は、料金体系が別なので金額には混ぜず、トークン数だけ見せる
      codexTokens: this.codex.reduce((a, c) => a + c.tokens.total, 0),
    };
    return {
      now,
      session: s ? { id: s.sessionId, project: s.project, title: st!.title } : null,
      main: st
        ? {
            model: st.model,
            effort: st.effort,
            family: familyOf(st.model),
            turn: st.turn,
            turnStartedAt: st.turnStartedAt,
            endedAt: st.endedAt,
            lastAt: st.lastAt,
            lastTool: st.lastTool,
            toolCalls: st.toolCalls,
            ctxTokens: st.ctxTokens,
          }
        : null,
      git: this.auto.gitSnapshot(),
      sched: this.auto.schedSnapshot(now),
      subs: s ? splitConsult(s.subList()).subs : [],
      consult: this.consultSnapshot(s ? splitConsult(s.subList()).consult : []),
      advisor: {
        setting: this.advisorSetting(),
        enabled: !!st?.advisorEnabled,
        model: st?.advisorModel ?? null,
        calls: calls.slice(-5),
        totalCalls: calls.length,
        totalIn: calls.reduce((a, c) => a + c.inputTokens, 0),
        totalCost: calls.some((c) => c.costUsd != null) ? calls.reduce((a, c) => a + (c.costUsd || 0), 0) : null,
      },
      unity: st
        ? {
            calls: st.unity.calls,
            errors: st.unity.errors,
            lastAt: st.unity.lastAt,
            lastTool: st.unity.lastTool,
            lastError: st.unity.lastError,
            pending: st.unity.pending.size,
          }
        : null,
      graceMs: (vscode.workspace.getConfiguration("claudeMonitor").get<number>("flow.activityGraceSec", 30) || 30) * 1000,
      codex: {
        enabled: vscode.workspace.getConfiguration("claudeMonitor").get<boolean>("codexEnabled", false),
        items: this.codex.map((c) => ({
          id: c.id, name: c.name, status: c.status, originator: c.originator,
          startedAt: c.startedAt, lastAt: c.lastAt, lastAction: c.lastAction,
          toolCalls: c.toolCalls, tokens: c.tokens.total, lastUser: (c.lastUser || "").slice(0, 80),
        })),
      },
      events: st ? [...st.events].sort((a, b) => a.at - b.at || a.id - b.id).slice(-30) : [],
      window: {
        pct5h: q?.pct5h ?? null,
        resetAt: q?.reset5hAt && q.reset5hAt > now ? q.reset5hAt : null,
        src: q?.src ?? null,
        pctWeekly: q?.pctWeekly ?? null,
        resetWeeklyAt: q?.resetWeeklyAt && q.resetWeeklyAt > now ? q.resetWeeklyAt : null,
        byFamily: this.window.totals(),
      },
      savings,
      chara: this.charaMap(),
    };
  }

  private consultSnapshot(list: ReturnType<typeof splitConsult>["consult"]) {
    const pricing = resolveCostConfig().pricing;
    const def = this.consultDef();
    const items = list
      .slice()
      .sort((a, b) => (b.startedAt || b.lastAt) - (a.startedAt || a.lastAt))
      .map((c) => {
        const r = rateFor(c.model || "opus", pricing);
        const usd = r ? (c.tokens.in * r.in + c.tokens.out * r.out + c.tokens.cacheWrite * r.cacheWrite + c.tokens.cacheRead * r.cacheRead) / 1e6 : null;
        return { id: c.id, toolUseId: c.toolUseId, effort: c.effort, state: c.state, startedAt: c.startedAt, lastAt: c.lastAt, toolCalls: c.toolCalls, tokens: c.tokens, costUsd: usd };
      });
    return {
      exists: def.exists,
      effort: def.effort,
      model: def.model,
      count: items.length,
      totalTokens: items.reduce((a, c) => a + c.tokens.in + c.tokens.out + c.tokens.cacheRead + c.tokens.cacheWrite, 0),
      totalCost: items.some((c) => c.costUsd != null) ? items.reduce((a, c) => a + (c.costUsd || 0), 0) : null,
      items: items.slice(0, 5),
    };
  }

  /** キャラ画像の URI 表。無い表情は入れない（表示側で idle に寄せる） */
  private charaMap(): Record<string, Record<string, string>> {
    const out: Record<string, Record<string, string>> = {};
    const dir = this.charaDir();
    if (!dir || !this.view) return out;
    for (const fam of CHARA_FAMILIES) {
      const m: Record<string, string> = {};
      for (const st of CHARA_STATES) {
        for (const suffix of ["", "_bust"]) {
          const p = path.join(dir, fam, `${st}${suffix}.png`);
          if (fs.existsSync(p)) m[st + suffix] = this.view.webview.asWebviewUri(vscode.Uri.file(p)).toString();
        }
      }
      if (Object.keys(m).length) out[fam] = m;
    }
    return out;
  }

  private getHtml(webview: vscode.Webview): string {
    const nonce = Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
    const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "media", "flow.js"));
    const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "media", "flow.css"));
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
  <title>Claude Flow</title>
</head>
<body>
  <div class="wrap" id="app"></div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}
