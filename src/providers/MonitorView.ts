import * as vscode from "vscode";
import { collectWorkflows, WorkflowInfo } from "../data/workflows";
import { collectUsage, collectDaily, UsageSummary } from "../data/usage";
import { collectCodexPlan, CodexPlanInfo, resolveCodexDir } from "../data/codexplan";
import { collectCodexUsage, collectCodexDaily, CodexUsageSummary } from "../data/codexusage";
import { fetchCodexUsage, CodexRealUsage, CodexUsageSource } from "../data/codexreal";
import { collectCodexSessions, CodexSessionInfo } from "../data/codexsession";
import { QuotaHistory, RangeKey, Rollup } from "../data/quotahistory";
import { collectAgents, AgentInfo } from "../data/agents";
import { detectSkillCandidates, loadSkillTexts, SkillCandidate } from "../data/skillsuggest";
import { RoutingLog, RoutingSummary, Verdict } from "../data/routing";
import {
  detectTier,
  evaluateTiers,
  projectLinear,
  projectMonthly,
  recommendTier,
  tierByKey,
  PlanTier,
  TierVerdict,
} from "../data/plantier";
import { collectMcp, McpSummary } from "../data/mcp";
import { estimateCost, PricingTable } from "../data/cost";
import { collectRecentProjects, RecentProject } from "../data/projects";
import { collectPlan, PlanInfo } from "../data/plan";
import { computeAutoLimits, AutoLimits } from "../data/autolimit";
import { collectBgTasks, BgTask } from "../data/bgtasks";
import { fetchUsdJpy } from "../data/fxrate";
import { fetchRealUsage, mergeQuota, QuotaSnapshot, RealUsage } from "../data/realusage";
import { probeAll, ProbeResult } from "../data/mcpprobe";
import { classifyTransition } from "../data/mcpstatus";
import { autoContextWindow } from "../data/models";
import { flatOrderIds } from "../data/todosort";
import * as fs from "fs";
import * as pathmod from "path";
import * as http from "http";
import * as https from "https";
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
  private realUsage?: RealUsage;
  private realAtMs = 0;
  private realInFlight = false;
  private realTriedAtMs = 0; // 失敗が続いても60秒に1回しか取りに行かない
  private mcpProbe: Record<string, ProbeResult> = {};
  private mcpProbeAtMs = 0;
  private mcpProbing = false;
  private mcpPrevStatus: Record<string, string> = {}; // 前回プローブの status（差分検出用）
  private mcpChange: Record<string, { from: string; to: string; atMs: number }> = {}; // 直近の状態遷移
  // 通知の重複防止状態
  private usageFired: { win5h: number; weekly: number } = { win5h: 0, weekly: 0 };
  private notifiedTaskStall = new Set<string>();
  private wfStatus: Record<string, string> = {};
  private ctxFired = false;
  private lastPct5hForReset: number | null = null;
  private notifiedDue = new Set<string>(); // 期限通知の重複防止（id:YYYY-MM-DD）

  // --- 枠消化の履歴（プラン料金に対する使い倒し度）---
  private history?: QuotaHistory;
  private codexReal?: CodexRealUsage;
  private codexRealAtMs = 0;
  private codexRealInFlight = false;
  private codexUsage?: CodexUsageSummary;
  private codexUsageAtMs = 0;
  private codexSessions: CodexSessionInfo[] = [];
  private codexSessionsAtMs = 0;
  private backfillAtMs = 0;
  private quotaRange: RangeKey = "week";
  private agents: AgentInfo[] = [];
  private agentsAtMs = 0;
  private skillCands: SkillCandidate[] = [];
  private skillAtMs = 0;
  private notifiedSkills = new Set<string>(); // skill提案の重複通知防止
  private routing?: RoutingLog;
  /**
   * 直近の再描画で決まった5時間枠の使用率とリセット時刻。
   * pct5h は実測（OAuth）があればそれ、無ければ推定。Monitor パネルが一度も開かれていないと null のまま（Flow は currentQuota を使う）。
   */
  private quota5h: QuotaSnapshot | null = null;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly storageUri?: vscode.Uri
  ) {
    if (storageUri) {
      this.history = new QuotaHistory(storageUri.fsPath);
      this.routing = new RoutingLog(storageUri.fsPath);
    }
  }

  dispose() {
    this.history?.dispose();
  }

  /**
   * Codex の実測使用率（設定ONの時だけ・120sキャッシュ）。
   * ローカルログの rate_limits は null が多くアテにならないので、必ずサーバーから取る。
   */
  private ensureCodexReal(): CodexRealUsage | undefined {
    const cfg = vscode.workspace.getConfiguration("claudeMonitor");
    if (!cfg.get<boolean>("codexEnabled", false)) return undefined;
    const now = Date.now();
    if (!this.codexRealInFlight && (!this.codexReal || now - this.codexRealAtMs > 120 * 1000)) {
      this.codexRealInFlight = true;
      fetchCodexUsage({
        source: cfg.get<CodexUsageSource>("codexUsageSource", "auto"),
        codexBin: cfg.get<string>("codexPath", "") || undefined,
      })
        .then((r) => {
          if (r) {
            this.codexReal = r;
            this.codexRealAtMs = Date.now();
            this.refresh();
          }
        })
        .finally(() => {
          this.codexRealInFlight = false;
        });
    }
    return this.codexReal;
  }

  /**
   * Codex セッションのライブ状態。ファイル監視で更新されるので短めのキャッシュにする
   * （走査は直近ぶんだけなので実測2ms）。
   */
  private ensureCodexSessions(): CodexSessionInfo[] {
    const cfg = vscode.workspace.getConfiguration("claudeMonitor");
    if (!cfg.get<boolean>("codexEnabled", false)) return [];
    const now = Date.now();
    if (now - this.codexSessionsAtMs > 3000) {
      try {
        this.codexSessions = collectCodexSessions(resolveCodexDir(), {
          windowHours: cfg.get<number>("codexSessionWindowHours", 12) || 12,
          limit: cfg.get<number>("codexSessionLimit", 5) || 5,
        });
      } catch {
        /* 読めなければ前回の結果を使う */
      }
      this.codexSessionsAtMs = now;
    }
    return this.codexSessions;
  }

  /** Codex のローカル集計。ログ走査なので60sキャッシュ。 */
  private ensureCodexUsage(): CodexUsageSummary | undefined {
    if (!vscode.workspace.getConfiguration("claudeMonitor").get<boolean>("codexEnabled", false)) {
      return undefined;
    }
    const now = Date.now();
    if (!this.codexUsage || now - this.codexUsageAtMs > 60 * 1000) {
      try {
        this.codexUsage = collectCodexUsage(resolveCodexDir());
        this.codexUsageAtMs = now;
      } catch {
        /* ログが無い/読めないのは正常 */
      }
    }
    return this.codexUsage;
  }

  /**
   * 日別トークンをログから後追いで埋める。
   *
   * %の履歴は「今日から貯める」しかないが、トークン量だけはログが残っている
   * 範囲を遡って復元できる。復元分は est=true が付き、UI 上で推定と分かるようにする。
   *
   * 60日ぶんのログは数百MBになるので、6時間に1回だけ。今日ぶんは refresh 毎に
   * collectUsage の結果で上書きするので、直近が古いまま見えることはない。
   */
  private maybeBackfill(claudeDir: string) {
    const h = this.history;
    if (!h) return;
    const now = Date.now();
    if (now - this.backfillAtMs < 6 * 3600 * 1000) return;
    this.backfillAtMs = now;

    const cfg = resolveCostConfig();
    const days = vscode.workspace
      .getConfiguration("claudeMonitor")
      .get<number>("quotaBackfillDays", 60);
    const from = now - Math.max(1, days) * 24 * 3600 * 1000;
    const todayKey = new Date(now).toISOString().slice(0, 10);

    try {
      const daily = collectDaily(
        claudeDir,
        from,
        vscode.workspace.getConfiguration("claudeMonitor").get<boolean>("includeSubagentUsage", true)
      );
      for (const [day, v] of Object.entries(daily)) {
        h.setDayTokens("claude", day, v.effective, estimateCost(v, cfg.pricing) ?? 0, day !== todayKey);
      }
    } catch {
      /* ignore */
    }

    if (vscode.workspace.getConfiguration("claudeMonitor").get<boolean>("codexEnabled", false)) {
      try {
        const cxPricing =
          vscode.workspace.getConfiguration("claudeMonitor").get<PricingTable>("codexPricing", {}) ||
          {};
        const daily = collectCodexDaily(from, resolveCodexDir());
        for (const [day, v] of Object.entries(daily)) {
          h.setDayTokens("codex", day, v.effective, estimateCost(v, cxPricing) ?? 0, day !== todayKey);
        }
      } catch {
        /* ignore */
      }
    }
    h.pruneSamples(now);
  }

  /**
   * OAuth 実測使用率を取得（設定でON時のみ・60sキャッシュ・非同期で取れたら再描画）。
   * /usage と同じ本物の使用率。失敗時は undefined（自動推定へフォールバック）。
   */
  private ensureRealUsage(dir: string): RealUsage | undefined {
    const enabled = vscode.workspace
      .getConfiguration("claudeMonitor")
      .get<boolean>("useOAuthUsage", false);
    if (!enabled) return undefined;
    const now = Date.now();
    if (!this.realInFlight && now - this.realTriedAtMs > 60 * 1000 && (!this.realUsage || now - this.realAtMs > 60 * 1000)) {
      this.realInFlight = true;
      this.realTriedAtMs = now;
      fetchRealUsage(dir)
        .then((r) => {
          if (r) {
            this.realUsage = r;
            this.realAtMs = Date.now();
            this.refresh();
          }
        })
        .finally(() => {
          this.realInFlight = false;
        });
    }
    return this.realUsage;
  }

  /** Flow パネル用。Monitor 画面を一度も開いていなくても、実測（設定ON時）を取りに行く */
  currentQuota(): QuotaSnapshot {
    return mergeQuota(this.ensureRealUsage(resolveClaudeDir()), this.quota5h, resolveResets(), Date.now());
  }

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
        // 上限の自動推定も表示と同じ走査範囲でないとゲージが破綻する
        this.autoCache = computeAutoLimits(
          dir,
          30,
          vscode.workspace.getConfiguration("claudeMonitor").get<boolean>("includeSubagentUsage", true)
        );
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
      else if (msg?.type === "probeMcp") this.handleProbeMcp();
      else if (msg?.type === "setMcpInterval") this.handleSetMcpInterval(msg.value);
      else if (msg?.type === "enableOAuthUsage") this.handleEnableOAuthUsage();
      else if (msg?.type === "toggleOAuthUsage") this.handleToggleOAuthUsage();
      else if (msg?.type === "consultTodos") this.handleConsultTodos("auto");
      else if (msg?.type === "consultTodosManual") this.handleConsultTodos("manual");
      else if (msg?.type === "clearTodos") this.handleClearTodos();
      else if (
        msg?.type === "reorderFlat" &&
        Array.isArray(msg.orderedIds) &&
        typeof msg.draggedId === "string"
      )
        this.handleReorderFlat(msg.orderedIds as string[], msg.draggedId as string);
      else if (msg?.type === "toggleNotify" && typeof msg.key === "string") this.handleToggleNotify(msg.key);
      else if (msg?.type === "setQuotaRange" && typeof msg.range === "string") {
        this.quotaRange = msg.range as RangeKey;
        this.refresh();
      } else if (msg?.type === "toggleCodex") this.handleToggleCodex();
      else if (
        msg?.type === "routeVerdict" &&
        typeof msg.id === "string" &&
        typeof msg.verdict === "string"
      ) {
        this.routing?.evaluate(msg.id as string, msg.verdict as Verdict);
        this.refresh();
      } else if (msg?.type === "openInCodex" && typeof msg.id === "string") {
        this.handleOpenInCodex(msg.id as string);
      }
      else if (msg?.type === "openProject" && typeof msg.path === "string") {
        const uri = vscode.Uri.file(msg.path);
        vscode.commands.executeCommand("vscode.openFolder", uri, {
          forceNewWindow: true,
        });
      } else if (msg?.type && String(msg.type).startsWith("todo")) {
        this.handleTodo(msg);
      }
    });

    // パネルが再表示された時に一度再描画（定期プローブの発火判定を促す）
    webviewView.onDidChangeVisibility(() => {
      if (webviewView.visible) this.refresh();
    });

    this.refresh();
  }

  /** 集計しなおして WebView へ送る。 */
  refresh() {
    if (!this.view) return;
    this.maybeAutoProbeMcp(); // 定期プローブの発火判定（条件を満たす時だけ実行）
    const dir = resolveClaudeDir();
    let workflows: WorkflowInfo[] = [];
    let usage: UsageSummary | undefined;
    let mcp: McpSummary | undefined;
    let recentProjects: RecentProject[] = [];
    let todos: Todo[] = [];
    let plan: PlanInfo | null = null;
    let bgTasks: BgTask[] = [];
    let error: string | undefined;
    // サブエージェントの消費もプラン枠を食うので既定で合算する。
    // OFF にすると 0.6.x 以前と同じ（親セッションのみ）集計に戻る。
    const includeSubagents = vscode.workspace
      .getConfiguration("claudeMonitor")
      .get<boolean>("includeSubagentUsage", true);
    try {
      workflows = collectWorkflows(dir);
      usage = collectUsage(dir, includeSubagents);
      mcp = collectMcp(dir);
      recentProjects = collectRecentProjects(dir);
      todos = loadTodos(dir);
      plan = collectPlan();
      bgTasks = collectBgTasks();
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    // 上限: 実測(OAuth) > 手動較正 > 自動推定(実績ピーク) の優先で解決する。
    // 実測は本物の使用率(%)なので、現在の実効集計から上限トークンを逆算すると
    // ゲージの表示%はサーバーの実測%に一致する（実効=0の窓は逆算不能→%を直接表示）。
    const manual = resolveLimits();
    const auto = this.getAutoLimits(dir);
    const real = this.ensureRealUsage(dir);
    const cfgResets = resolveResets();
    const resets = {
      reset5hAt: cfgResets.reset5hAt,
      resetWeeklyAt: cfgResets.resetWeeklyAt,
      real5h: false,
      realWeekly: false,
    };

    // まず 較正 or 自動 で確定
    let limit5h = manual.limit5h > 0 ? manual.limit5h : auto.auto5h;
    let limitWeekly = manual.limitWeekly > 0 ? manual.limitWeekly : auto.autoWeekly;
    let src5h: "real" | "manual" | "auto" = manual.limit5h > 0 ? "manual" : "auto";
    let srcWeekly: "real" | "manual" | "auto" = manual.limitWeekly > 0 ? "manual" : "auto";
    let realPct5h: number | null = null;
    let realPctWeekly: number | null = null;

    if (real?.fiveHour && real.fiveHour.utilization >= 0) {
      realPct5h = real.fiveHour.utilization;
      src5h = "real";
      const used = usage?.window5h.effective ?? 0;
      if (realPct5h > 0 && used > 0) limit5h = Math.round(used / (realPct5h / 100));
      if (real.fiveHour.resetsAtMs) {
        resets.reset5hAt = real.fiveHour.resetsAtMs;
        resets.real5h = true;
      }
    }
    if (real?.sevenDay && real.sevenDay.utilization >= 0) {
      realPctWeekly = real.sevenDay.utilization;
      srcWeekly = "real";
      const used = usage?.weekly.effective ?? 0;
      if (realPctWeekly > 0 && used > 0) limitWeekly = Math.round(used / (realPctWeekly / 100));
      if (real.sevenDay.resetsAtMs) {
        resets.resetWeeklyAt = real.sevenDay.resetsAtMs;
        resets.realWeekly = true;
      }
    }

    const limits = {
      limit5h,
      limitWeekly,
      auto5h: src5h === "auto",
      autoWeekly: srcWeekly === "auto",
      src5h,
      srcWeekly,
      realPct5h,
      realPctWeekly,
      weeklyScoped: real?.weeklyScoped ?? [], // 週間のモデル別枠（Fable等・無ければ空）
    };
    this.quota5h = {
      pct5h: realPct5h ?? (limit5h > 0 && usage ? (usage.window5h.effective / limit5h) * 100 : null),
      reset5hAt: resets.reset5hAt || null,
      src: src5h,
      pctWeekly: realPctWeekly ?? (limitWeekly > 0 && usage ? (usage.weekly.effective / limitWeekly) * 100 : null),
      resetWeeklyAt: resets.resetWeeklyAt || null,
      atMs: Date.now(),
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
    // コンテキスト窓上限（手動指定>0を尊重・無ければモデル/観測文脈から自動判定）
    const contextMax = (() => {
      const insp = vscode.workspace
        .getConfiguration("claudeMonitor")
        .inspect<number>("contextWindowTokens");
      const userVal = insp?.workspaceFolderValue ?? insp?.workspaceValue ?? insp?.globalValue;
      if (typeof userVal === "number" && userVal > 0) return userVal;
      return autoContextWindow(usage?.context?.model, usage?.context?.tokens ?? 0);
    })();

    // ---- プラン月額（税込に揃える。手動指定は最終額として尊重）----
    const planCfg = vscode.workspace.getConfiguration("claudeMonitor");
    const taxRate = planCfg.get<number>("taxRate", 0.1) || 0;
    const planOvr = planCfg.get<number>("planMonthlyUsd", 0) || 0;
    const planMonthlyUsd =
      planOvr > 0 ? planOvr : Math.round((plan?.monthlyUsd ?? 0) * (1 + taxRate));

    // ---- Codex(ChatGPT) ----
    const codexOn = planCfg.get<boolean>("codexEnabled", false);
    const codexPlan: CodexPlanInfo | null = codexOn ? collectCodexPlan() : null;
    const codexUsage = this.ensureCodexUsage();
    const codexReal = this.ensureCodexReal();
    const codexPricing = planCfg.get<PricingTable>("codexPricing", {}) || {};
    const codexOvr = planCfg.get<number>("codexPlanMonthlyUsd", 0) || 0;
    const codexMonthlyUsd =
      codexOvr > 0 ? codexOvr : Math.round((codexPlan?.monthlyUsd ?? 0) * (1 + taxRate));
    const codexCost = codexUsage
      ? {
          window5h: estimateCost(codexUsage.window5h, codexPricing),
          weekly: estimateCost(codexUsage.weekly, codexPricing),
        }
      : undefined;

    // ---- 枠消化の履歴 ----
    // %履歴はここから貯める以外に取得手段が無い（両社とも履歴APIを出していない）。
    let quota: Rollup | null = null;
    if (this.history) {
      this.maybeBackfill(dir);
      const sampleMin = planCfg.get<number>("quotaSampleMinutes", 5) || 5;
      this.history.record(
        {
          c5: realPct5h,
          c7: realPctWeekly,
          x5: codexReal?.primary?.utilization ?? null,
          x7: codexReal?.secondary?.utilization ?? null,
        },
        sampleMin * 60 * 1000
      );
      // 今日ぶんはバックフィルを待たずに即反映する
      const todayKey = (() => {
        const d = new Date();
        const p = (n: number) => String(n).padStart(2, "0");
        return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
      })();
      if (usage) {
        this.history.setDayTokens(
          "claude",
          todayKey,
          usage.today.effective,
          estimateCost(usage.today, costCfg.pricing) ?? 0,
          false
        );
      }
      if (codexUsage) {
        this.history.setDayTokens(
          "codex",
          todayKey,
          codexUsage.today.effective,
          estimateCost(codexUsage.today, codexPricing) ?? 0,
          false
        );
      }
      quota = this.history.rollup(this.quotaRange, {
        claude: planMonthlyUsd,
        codex: codexMonthlyUsd,
      });
    }

    // ---- プラン階層の比較（Pro で足りたか / Max は過剰か）----
    // API従量換算$ では答えられない問い。プランは単価ではなく「枠の倍率」で
    // 売られているので、使用率(=今の上限に対する%)を倍率でスケールして判定する。
    const claudeTier: PlanTier | null =
      tierByKey("claude", planCfg.get<string>("planTier", "auto")) ??
      detectTier("claude", plan?.raw ?? "");
    const codexTier: PlanTier | null =
      tierByKey("codex", planCfg.get<string>("codexPlanTier", "auto")) ??
      detectTier("codex", codexPlan?.raw ?? "");

    /** 1プロバイダ分を「実測」と「1ヶ月予測」の2本立てで評価する。 */
    const evalBoth = (
      provider: "claude" | "codex",
      tier: PlanTier | null,
      sum: Rollup["claude"],
      monthlyUsd: number
    ) => {
      const stats = { avgUtil: sum.avgUtil, maxUtil: sum.maxUtil, hist: sum.hist };
      const actual = evaluateTiers(provider, tier, stats, monthlyUsd, taxRate);
      const proj = projectMonthly(stats, sum.observedDays);
      const projected = evaluateTiers(provider, tier, proj, monthlyUsd, taxRate);
      return {
        actual,
        projected,
        actualRecommend: recommendTier(actual),
        projectedRecommend: recommendTier(projected),
        current: tier?.key ?? null,
        weeklyPeak: sum.weeklyPeak,
        observedDays: sum.observedDays,
        confidence: proj.confidence,
        // トークン/金額は蓄積量なので日割りで伸ばす（使用率と違い外挿は不要）
        projMonthlyTokens: projectLinear(sum.tokens, sum.observedDays),
        projMonthlyApiUsd: projectLinear(sum.apiUsd, sum.observedDays),
        planMonthlyUsd: monthlyUsd,
      };
    };

    let tiers: {
      claude: ReturnType<typeof evalBoth>;
      codex: ReturnType<typeof evalBoth>;
    } | null = null;
    if (quota) {
      tiers = {
        claude: evalBoth("claude", claudeTier, quota.claude, planMonthlyUsd),
        codex: evalBoth("codex", codexTier, quota.codex, codexMonthlyUsd),
      };
    }

    // ---- サブエージェントと skill 候補 ----
    const agents = this.ensureAgents(dir);
    const skillCandidates = this.ensureSkillCandidates(
      dir,
      (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath)
    );

    // 通知（設定ONのカテゴリだけ発火。重複防止はプロバイダ状態で管理）
    this.checkNotifications({
      usage,
      limit5h,
      limitWeekly,
      realPct5h,
      realPctWeekly,
      workflows,
      bgTasks,
      contextMax,
      todos,
    });

    this.view.webview.postMessage({
      type: "data",
      payload: {
        workflows,
        usage,
        mcp,
        mcpProbe: this.mcpProbe,
        mcpProbing: this.mcpProbing,
        mcpProbeAtMs: this.mcpProbeAtMs,
        mcpChange: this.mcpChange,
        mcpProbeIntervalMin:
          vscode.workspace.getConfiguration("claudeMonitor").get<number>("mcpProbeIntervalMin", 0) || 0,
        cost,
        monthly: auto.monthly,
        planMonthlyUsd,
        planTaxIncluded: planOvr <= 0 && taxRate > 0,
        // Codex(ChatGPT) 側。codexEnabled が OFF なら全部 null/undefined になる。
        codex: {
          enabled: codexOn,
          plan: codexPlan,
          planMonthlyUsd: codexMonthlyUsd,
          usage: codexUsage,
          cost: codexCost,
          sessions: this.ensureCodexSessions(),
          real: codexReal
            ? {
                primaryPct: codexReal.primary?.utilization ?? null,
                secondaryPct: codexReal.secondary?.utilization ?? null,
                primaryResetsAt: codexReal.primary?.resetsAtMs ?? null,
                secondaryResetsAt: codexReal.secondary?.resetsAtMs ?? null,
                source: codexReal.source,
                fetchedAt: codexReal.fetchedAt,
              }
            : null,
        },
        quota,
        quotaRange: this.quotaRange,
        tiers,
        agents,
        skillCandidates,
        routing: this.routing ? this.routing.summarize() : null,
        usdJpy: this.ensureFx() ?? null,
        oauthUsageOn:
          vscode.workspace.getConfiguration("claudeMonitor").get<boolean>("useOAuthUsage", false),
        notifyFlags: (() => {
          const c = vscode.workspace.getConfiguration("claudeMonitor");
          return {
            notifyUsage: c.get<boolean>("notifyUsage", false),
            notifyTasks: c.get<boolean>("notifyTasks", false),
            notifyReset: c.get<boolean>("notifyReset", false),
            notifyDue: c.get<boolean>("notifyDue", false),
            notifySkill: c.get<boolean>("notifySkill", false),
            notifyTts: c.get<boolean>("notifyTts", false),
          };
        })(),
        contextMax,
        recentProjects,
        todos,
        // 横断ビューの並び順（アクティブTODOのみ・score優先の純関数で確定）
        todoFlatIds: flatOrderIds(todos.filter((t) => !t.done)),
        todoDefaultView: vscode.workspace
          .getConfiguration("claudeMonitor")
          .get<string>("todoDefaultView", "byProject"),
        plan,
        bgTasks,
        currentProject: currentProjectPath(),
        limits,
        resets,
        error,
        ccVersion: usage?.ccVersion ?? null,
        extVersion: vscode.extensions.getExtension("cutetora.claude-monitor")?.packageJSON?.version ?? null,
        generatedAt: Date.now(),
      },
    });
  }

  /** 通知トグルボタン: 対象設定を反転して保存。 */
  private async handleToggleNotify(key: string) {
    const allowed = ["notifyUsage", "notifyTasks", "notifyReset", "notifyDue", "notifyTts"];
    if (!allowed.includes(key)) return;
    const cfg = vscode.workspace.getConfiguration("claudeMonitor");
    const cur = cfg.get<boolean>(key, false);
    await cfg.update(key, !cur, vscode.ConfigurationTarget.Global);
    // TTSをONにした瞬間に一度読み上げて疎通確認（TTS単体トグル時のみ）
    if (key === "notifyTts" && !cur) this.sendTts("通知の読み上げを有効にしました");
    this.refresh();
  }

  /** トースト表示＋（設定ONなら）noaTTS 読み上げ。 */
  private emitNotification(text: string, warning = false) {
    if (warning) vscode.window.showWarningMessage("Claude Monitor: " + text);
    else vscode.window.showInformationMessage("Claude Monitor: " + text);
    if (vscode.workspace.getConfiguration("claudeMonitor").get<boolean>("notifyTts", false)) {
      this.sendTts(text);
    }
  }

  /** noaTTS(Sara Player) の /say へ JSON を UTF-8 で POST（fire-and-forget）。 */
  private sendTts(text: string) {
    try {
      const url = vscode.workspace
        .getConfiguration("claudeMonitor")
        .get<string>("notifyTtsEndpoint", "http://127.0.0.1:7870/say");
      const u = new URL(url);
      const body = Buffer.from(JSON.stringify({ text }), "utf8");
      const lib = u.protocol === "https:" ? https : http;
      const req = lib.request(u, {
        method: "POST",
        timeout: 4000,
        headers: { "Content-Type": "application/json; charset=utf-8", "Content-Length": body.length },
      });
      req.on("error", () => {});
      req.on("timeout", () => req.destroy());
      req.write(body);
      req.end();
    } catch {
      /* TTS失敗は無視 */
    }
  }

  private fireUsageAlert(
    label: string,
    pct: number | null,
    thresholds: number[],
    key: "win5h" | "weekly"
  ) {
    if (pct == null || thresholds.length === 0) return;
    if (pct < thresholds[0]) {
      this.usageFired[key] = 0; // 下回ったら再アーム
      return;
    }
    let hit = 0;
    for (const th of thresholds) if (pct >= th) hit = th;
    if (hit > this.usageFired[key]) {
      this.usageFired[key] = hit;
      this.emitNotification(`${label}の使用量が${hit}%を超えました（現在 ${Math.round(pct)}%）。`, hit >= 90);
    }
  }

  /** 各カテゴリの通知条件を評価して発火（refresh の最後に呼ぶ）。設定OFFなら何もしない。 */
  private checkNotifications(d: {
    usage?: UsageSummary;
    limit5h: number;
    limitWeekly: number;
    realPct5h: number | null;
    realPctWeekly: number | null;
    workflows: WorkflowInfo[];
    bgTasks: BgTask[];
    contextMax: number;
    todos: Todo[];
  }) {
    const cfg = vscode.workspace.getConfiguration("claudeMonitor");

    // ④ 期限が近い/超過の未完了TODO（1つにつき1日1回）
    if (cfg.get<boolean>("notifyDue", false)) {
      const soon = cfg.get<number>("consultDueSoonDays", 3) || 3;
      const now = new Date();
      const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      const todayKey = today.toISOString().slice(0, 10);
      for (const t of d.todos) {
        if (t.done || !t.due) continue;
        const due = new Date(t.due + "T00:00:00");
        if (Number.isNaN(due.getTime())) continue;
        const days = Math.round((due.getTime() - today.getTime()) / 86400000);
        if (days > soon) continue; // まだ先
        const key = t.id + ":" + todayKey;
        if (this.notifiedDue.has(key)) continue;
        this.notifiedDue.add(key);
        const rel = days < 0 ? `${-days}日超過` : days === 0 ? "本日期限" : `あと${days}日`;
        this.emitNotification(`期限 ${rel}: ${t.title}`, days <= 0);
      }
    }

    // ① 使用量アラート
    if (cfg.get<boolean>("notifyUsage", false) && d.usage) {
      const thresholds = (cfg.get<number[]>("notifyUsageThresholds", [80, 90]) || [80, 90])
        .filter((n) => typeof n === "number" && n > 0)
        .slice()
        .sort((a, b) => a - b);
      const pct5h = d.realPct5h ?? (d.limit5h > 0 ? (d.usage.window5h.effective / d.limit5h) * 100 : null);
      const pctW = d.realPctWeekly ?? (d.limitWeekly > 0 ? (d.usage.weekly.effective / d.limitWeekly) * 100 : null);
      this.fireUsageAlert("5時間窓", pct5h, thresholds, "win5h");
      this.fireUsageAlert("週間", pctW, thresholds, "weekly");
    }

    // ③ 5hリセット（実測%の急落で検知）＋コンテキスト圧縮間近
    if (cfg.get<boolean>("notifyReset", false)) {
      if (d.realPct5h != null) {
        if (this.lastPct5hForReset != null && this.lastPct5hForReset >= 50 && d.realPct5h < 15) {
          this.emitNotification("5時間ウィンドウがリセットされました（予算回復）。", false);
        }
        this.lastPct5hForReset = d.realPct5h;
      }
      if (d.usage?.context && d.contextMax > 0) {
        const cp = (d.usage.context.tokens / d.contextMax) * 100;
        if (cp >= 85 && !this.ctxFired) {
          this.emitNotification(`コンテキストが${Math.round(cp)}%です。まもなく自動圧縮の可能性。`, true);
          this.ctxFired = true;
        } else if (cp < 70) {
          this.ctxFired = false;
        }
      }
    }

    // ② バックグラウンド停滞 ＋ ワークフロー完了/失敗
    if (cfg.get<boolean>("notifyTasks", false)) {
      const stallMs = (cfg.get<number>("notifyBgStallSec", 120) || 120) * 1000;
      const now = Date.now();
      for (const t of d.bgTasks) {
        if (now - t.mtimeMs >= stallMs && !this.notifiedTaskStall.has(t.id)) {
          this.notifiedTaskStall.add(t.id);
          this.emitNotification(
            `バックグラウンド停滞: ${t.title || t.id.slice(0, 8)}（${Math.round((now - t.mtimeMs) / 1000)}秒 出力なし）`,
            true
          );
        }
      }
      for (const w of d.workflows) {
        const prev = this.wfStatus[w.id];
        if (prev === "running" && w.status !== "running") {
          const warn = w.status === "failed" || w.status === "killed";
          this.emitNotification(`ワークフロー${warn ? "失敗/中断" : "完了"}: ${w.name || w.id}（${w.status}）`, warn);
        }
        this.wfStatus[w.id] = w.status;
      }
    }
  }

  /**
   * 横断ビューのD&D並べ替え。新しい順(orderedIds)に沿って score を再割り当てする。
   * 割り込んだ項目(draggedId)は前の項目+1に置き、順序が崩れる後続だけを後ろへずらす
   * （既存scoreはできるだけ温存・未採点は末尾のまま据え置き）。
   */
  private handleReorderFlat(orderedIds: string[], draggedId: string) {
    const dir = resolveClaudeDir();
    let todos: Todo[];
    try {
      todos = loadTodos(dir);
    } catch {
      return;
    }
    const byId: Record<string, Todo> = {};
    for (const t of todos) byId[t.id] = t;
    const dragged = byId[draggedId];
    if (dragged) {
      delete dragged.score; // ドラッグ項目は新位置の値を採るため一旦リセット
      delete dragged.scoredAt;
    }
    let prev = 0;
    const now = Date.now();
    for (const id of orderedIds) {
      const t = byId[id];
      if (!t) continue;
      // 未採点(ドラッグ項目以外)は末尾に据え置き＝スコア付与しない
      if (id !== draggedId && t.score == null) continue;
      let s = id === draggedId ? prev + 1 : (t.score as number) <= prev ? prev + 1 : (t.score as number);
      if (s > 100) s = 100;
      t.score = s;
      t.scoredAt = now;
      prev = s;
    }
    try {
      saveTodos(dir, todos);
    } catch (e) {
      vscode.window.showErrorMessage(
        "Claude Monitor: 並べ替えの保存に失敗 — " + (e instanceof Error ? e.message : String(e))
      );
      return;
    }
    this.refresh();
  }

  /** 「クリア」ボタン: アクティブなTODOを全てアーカイブ(完了)へ移動する（確認付き）。 */
  private async handleClearTodos() {
    const dir = resolveClaudeDir();
    let todos: Todo[];
    try {
      todos = loadTodos(dir);
    } catch {
      return;
    }
    const active = todos.filter((t) => !t.done);
    if (active.length === 0) {
      vscode.window.showInformationMessage("Claude Monitor: アクティブなTODOはありません。");
      return;
    }
    const pick = await vscode.window.showWarningMessage(
      `アクティブなTODO ${active.length}件をすべてアーカイブ(完了)へ移動します。よろしいですか？`,
      { modal: true, detail: "全プロジェクトが対象です。アーカイブからは各TODOのチェックを外せば戻せます（削除ではありません）。" },
      "アーカイブする"
    );
    if (pick !== "アーカイブする") return;
    const nowMs = Date.now();
    for (const t of todos)
      if (!t.done) {
        t.done = true;
        t.doneAt = nowMs;
      }
    try {
      saveTodos(dir, todos);
    } catch (e) {
      vscode.window.showErrorMessage(
        "Claude Monitor: アーカイブに失敗 — " + (e instanceof Error ? e.message : String(e))
      );
      return;
    }
    this.refresh();
    vscode.window.showInformationMessage(`Claude Monitor: ${active.length}件をアーカイブしました。`);
  }

  /**
   * 「相談」ボタン: 現在のTODOを consult 用ファイルに書き出し、Claude Code で
   * 整理してもらうよう促す（お膳立て）。実整理は claude-monitor-consult skill が行う。
   */
  private async handleConsultTodos(mode: "auto" | "manual" = "auto") {
    const dir = resolveClaudeDir();
    let todos: Todo[] = [];
    try {
      todos = loadTodos(dir);
    } catch {
      /* 空でも続行 */
    }
    const active = todos.filter((t) => !t.done);
    const snapshot = {
      requestedAt: Date.now(),
      mode, // "auto" | "manual"
      count: active.length,
      status: "pending",
      todos: active.map((t) => ({
        id: t.id,
        project: t.project,
        title: t.title,
        detail: t.detail,
        priority: t.priority,
        due: t.due,
        score: t.score ?? null,
      })),
    };
    try {
      fs.writeFileSync(
        pathmod.join(dir, "claude-monitor-consult.json"),
        JSON.stringify(snapshot, null, 2),
        "utf8"
      );
    } catch (e) {
      vscode.window.showErrorMessage(
        "Claude Monitor: 相談ファイルの書き出しに失敗 — " + (e instanceof Error ? e.message : String(e))
      );
      return;
    }
    const unscored = active.filter((t) => t.score == null).length;
    const say = mode === "manual" ? "TODOを手動で整理して" : "TODOを整理して";
    const desc =
      mode === "manual"
        ? "上位5件を材料付きの比較質問（どっちが重要？）で決めてやる順にまとめます"
        : "優先度(1–100)を振って本当のやる順にまとめます";
    const pick = await vscode.window.showInformationMessage(
      `Claude Monitor: ${active.length}件のTODOを相談用に書き出しました（未採点 ${unscored}件）。Claude Code で「${say}」と言うと、${desc}。`,
      "プロンプトをコピー"
    );
    if (pick === "プロンプトをコピー") {
      const prompt =
        mode === "manual"
          ? "claude-monitor のTODOを手動で整理して。上位5件は僅差の比較質問（材料付き・どっちが重要?）で並べて、下位はWSJF順。スナップショットは ~/.claude/claude-monitor-consult.json。最後に score(1-100・1=最優先)を書き戻して。"
          : "claude-monitor のTODOを整理して。相談スナップショットは ~/.claude/claude-monitor-consult.json。WSJF主軸で優先度(score 1-100・1=最優先)を振り、一覧で1回OKを取って。";
      try {
        await vscode.env.clipboard.writeText(prompt);
        vscode.window.showInformationMessage("Claude Monitor: プロンプトをコピーしました。Claude Code に貼り付けてください。");
      } catch {
        /* コピー失敗は致命的でない */
      }
    }
  }

  /** 「実測」ボタン: ONなら即OFF、OFFなら同意ダイアログ経由でON。 */
  private async handleToggleOAuthUsage() {
    const cfg = vscode.workspace.getConfiguration("claudeMonitor");
    if (cfg.get<boolean>("useOAuthUsage", false)) {
      await cfg.update("useOAuthUsage", false, vscode.ConfigurationTarget.Global);
      this.realUsage = undefined;
      this.realAtMs = 0;
      this.realTriedAtMs = 0;
      this.refresh();
    } else {
      await this.handleEnableOAuthUsage(); // 同意→ON
    }
  }

  /** 使用量パネルの「実測を有効化」導線: 同意を取ってから useOAuthUsage をON。 */
  private async handleEnableOAuthUsage() {
    const pick = await vscode.window.showInformationMessage(
      "実測の使用率を有効化しますか？",
      {
        modal: true,
        detail:
          "有効にすると、~/.claude/.credentials.json のあなたの OAuth トークンを Anthropic 公式API (/api/oauth/usage) へ送信し、/usage と同じ本物の使用率(%)とリセット時刻を取得します。\n\n" +
          "・送信先は Anthropic 公式のみ。会話内容・ログは送りません。\n" +
          "・このエンドポイントは非公開のため、公式が予告なく変更・廃止する場合があります（その時は自動で従来の推定表示に戻ります）。\n" +
          "・いつでも設定 claudeMonitor.useOAuthUsage で無効化できます。",
      },
      "有効化する"
    );
    if (pick === "有効化する") {
      await vscode.workspace
        .getConfiguration("claudeMonitor")
        .update("useOAuthUsage", true, vscode.ConfigurationTarget.Global);
      this.realUsage = undefined; // 即取得させる
      this.realAtMs = 0;
      this.realTriedAtMs = 0;
      this.refresh();
    }
  }

  /** サブエージェント一覧。親セッションを読むので30秒キャッシュ。 */
  private ensureAgents(dir: string): AgentInfo[] {
    const now = Date.now();
    if (now - this.agentsAtMs > 30 * 1000) {
      try {
        const cfg = vscode.workspace.getConfiguration("claudeMonitor");
        this.agents = collectAgents(dir, {
          windowHours: cfg.get<number>("agentWindowHours", 24) || 24,
          limit: cfg.get<number>("agentLimit", 30) || 30,
        });
      } catch {
        /* 読めなければ前回の結果を使い続ける */
      }
      this.agentsAtMs = now;
    }
    return this.agents;
  }

  /**
   * skill 化候補の検出。全ログ走査なので6時間に1回。
   * 新しい候補が出たら通知（設定ONの時だけ）。
   */
  private ensureSkillCandidates(dir: string, projectDirs: string[]): SkillCandidate[] {
    const cfg = vscode.workspace.getConfiguration("claudeMonitor");
    if (!cfg.get<boolean>("skillSuggest", true)) return [];
    const now = Date.now();
    if (now - this.skillAtMs > 6 * 3600 * 1000) {
      this.skillAtMs = now;
      try {
        this.skillCands = detectSkillCandidates(dir, {
          days: cfg.get<number>("skillSuggestDays", 14) || 14,
          minSessions: cfg.get<number>("skillSuggestMinSessions", 3) || 3,
          skillText: loadSkillTexts(projectDirs),
        });
      } catch {
        /* ignore */
      }
      this.notifySkillCandidates(this.skillCands);
    }
    return this.skillCands;
  }

  /** 未カバーの新しい候補だけ、1回ずつ知らせる。 */
  private notifySkillCandidates(cands: SkillCandidate[]) {
    const cfg = vscode.workspace.getConfiguration("claudeMonitor");
    if (!cfg.get<boolean>("notifySkill", false)) return;
    for (const c of cands) {
      if (c.covered || this.notifiedSkills.has(c.key)) continue;
      this.notifiedSkills.add(c.key);
      const text = `skill 化できそうな手順があるよ: ${c.steps.join(" → ")}（${c.sessions}セッションで繰り返し）`;
      this.emitNotification(text);
      this.sendTts(`繰り返してる手順を見つけたよー。${c.steps.join("、")} をスキルにしない？`);
    }
  }

  /**
   * 振り分けた作業を Codex 側へ渡す。
   *
   * Codex 拡張(openai.chatgpt)が公開しているコマンドを呼ぶ。ただし任意のテキストを
   * スレッドへ直接流し込むコマンドは公開されていない（addToThread はエディタの選択範囲を
   * 対象にする）ため、タスク文はクリップボードへ入れてから パネルを開く。
   * 拡張が未導入・無効なら、その旨を伝えて何もしない。
   */
  private async handleOpenInCodex(id: string) {
    const entry = this.routing?.read().find((e) => e.id === id);
    if (!entry) return;

    await vscode.env.clipboard.writeText(entry.task);

    const all = await vscode.commands.getCommands(true);
    // 新規パネルが無い版もあり得るので、開けるものを順に試す
    const candidates = ["chatgpt.newCodexPanel", "chatgpt.openSidebar", "chatgpt.openCommandMenu"];
    const cmd = candidates.find((c) => all.includes(c));
    if (!cmd) {
      vscode.window.showWarningMessage(
        "Codex 拡張 (openai.chatgpt) が見つかりません。タスク文はクリップボードに入れました。"
      );
      return;
    }
    try {
      await vscode.commands.executeCommand(cmd);
      vscode.window.showInformationMessage(
        `Codex を開きました。タスク文はクリップボードにあります（貼り付けて実行してね）: ${entry.task.slice(0, 40)}`
      );
    } catch (e) {
      vscode.window.showWarningMessage(
        "Codex を開けませんでした — " + (e instanceof Error ? e.message : String(e))
      );
    }
  }

  /** 「Codex」ボタン: ONなら即OFF、OFFなら同意ダイアログ経由でON。 */
  private async handleToggleCodex() {
    const cfg = vscode.workspace.getConfiguration("claudeMonitor");
    if (cfg.get<boolean>("codexEnabled", false)) {
      await cfg.update("codexEnabled", false, vscode.ConfigurationTarget.Global);
      this.codexReal = undefined;
      this.codexRealAtMs = 0;
      this.codexUsage = undefined;
      this.codexUsageAtMs = 0;
      this.refresh();
      return;
    }
    const pick = await vscode.window.showInformationMessage(
      "Codex(ChatGPT) の使用量監視を有効化しますか？",
      {
        modal: true,
        detail:
          "有効にすると、~/.codex/auth.json のあなたのアクセストークンを OpenAI (chatgpt.com/backend-api/wham/usage) へ送信し、5時間窓と週次窓の使用率(%)を取得します。取得できない時は codex app-server（ローカルのJSON-RPC）へ切り替えます。\n\n" +
          "・送信先は OpenAI 公式ドメインのみ。会話内容・ログは送りません。\n" +
          "・このエンドポイントは非公開のため、予告なく変更・廃止される場合があります。\n" +
          "・ローカルの rollout ログに入る rate_limits は null が多く使えないため、%は必ずサーバーから取ります。\n" +
          "・いつでも設定 claudeMonitor.codexEnabled で無効化できます。",
      },
      "有効化する"
    );
    if (pick === "有効化する") {
      await cfg.update("codexEnabled", true, vscode.ConfigurationTarget.Global);
      this.codexReal = undefined;
      this.codexRealAtMs = 0;
      this.codexUsage = undefined;
      this.codexUsageAtMs = 0;
      this.backfillAtMs = 0; // Codex 側のバックフィルを即走らせる
      this.refresh();
    }
  }

  /** MCP欄の入力から自動確認間隔(分)を設定に保存する（0以上の整数に正規化）。 */
  private async handleSetMcpInterval(value: unknown) {
    let n = typeof value === "number" ? value : parseInt(String(value ?? ""), 10);
    if (!Number.isFinite(n) || n < 0) n = 0;
    n = Math.floor(n);
    await vscode.workspace
      .getConfiguration("claudeMonitor")
      .update("mcpProbeIntervalMin", n, vscode.ConfigurationTarget.Global);
    this.refresh(); // 即座に反映（onDidChangeConfiguration でも再描画されるが明示）
  }

  /**
   * 定期プローブの発火判定。設定 mcpProbeIntervalMin>0・パネル可視・前回から間隔経過・
   * 実行中でない、を全部満たす時だけ実プローブを1回起こす（fire-and-forget）。
   * refresh() から毎回呼ばれるが、条件ゲートで実際の発火は間隔ごとに絞られる。
   */
  private maybeAutoProbeMcp() {
    const min = vscode.workspace
      .getConfiguration("claudeMonitor")
      .get<number>("mcpProbeIntervalMin", 0) || 0;
    if (min <= 0) return; // 自動しない（手動ボタンのみ）
    if (this.mcpProbing) return;
    if (!this.view || !this.view.visible) return; // 隠れている時は小突かない
    if (Date.now() - this.mcpProbeAtMs < min * 60 * 1000) return; // まだ間隔内
    void this.handleProbeMcp();
  }

  /** 「接続確認」ボタン: 全MCPサーバーを実プローブして結果を保存・再描画。 */
  private async handleProbeMcp() {
    if (this.mcpProbing) return; // 二重起動防止
    this.mcpProbing = true;
    this.refresh(); // 「確認中…」を出す
    try {
      const results = await probeAll();
      const now = Date.now();
      // 前回 status と比較して遷移を検出（初回=prev無しは遷移扱いしない）
      const ups: string[] = [];
      const downs: string[] = [];
      for (const [name, res] of Object.entries(results)) {
        const prev = this.mcpPrevStatus[name];
        const trans = classifyTransition(prev, res.status);
        if (trans !== "none") {
          this.mcpChange[name] = { from: prev as string, to: res.status, atMs: now };
          if (trans === "up") ups.push(name);
          else downs.push(name);
        }
        this.mcpPrevStatus[name] = res.status;
      }
      this.mcpProbe = results;
      this.mcpProbeAtMs = now;
      this.notifyMcpChange(ups, downs);
    } catch (e) {
      vscode.window.showErrorMessage(
        "Claude Monitor: MCP接続確認に失敗 — " + (e instanceof Error ? e.message : String(e))
      );
    } finally {
      this.mcpProbing = false;
      this.refresh();
    }
  }

  /** 状態遷移(復帰/ダウン)を、設定ONの時だけ通知する（既定OFF=静か）。 */
  private notifyMcpChange(ups: string[], downs: string[]) {
    if (!ups.length && !downs.length) return;
    const on = vscode.workspace
      .getConfiguration("claudeMonitor")
      .get<boolean>("mcpNotifyOnChange", false);
    if (!on) return;
    const parts: string[] = [];
    if (downs.length) parts.push("↓ダウン: " + downs.join(", "));
    if (ups.length) parts.push("↑復帰: " + ups.join(", "));
    const msg = "Claude Monitor MCP — " + parts.join(" / ");
    if (downs.length) vscode.window.showWarningMessage(msg);
    else vscode.window.showInformationMessage(msg);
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
      // 較正は表示と同じ集計でないと上限がズレるので、設定をそのまま使う
      usage = collectUsage(
        dir,
        vscode.workspace.getConfiguration("claudeMonitor").get<boolean>("includeSubagentUsage", true)
      );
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
  <div id="topbar">
    <button id="codex-add" class="top-btn" title="Codex(ChatGPT) の使用量・プラン比較を表示する（初回は同意ダイアログ）">＋ Codex を追加</button>
  </div>
  <main id="sections">
  <section id="usage">
    <h2><span class="drag-handle" draggable="true" title="ドラッグで並べ替え">⠿</span> 使用量 <span id="plan-badge" class="plan-badge"></span></h2>
    <div class="usage-tools">
      <button id="mode-compact" class="mini-btn" title="内訳を畳む簡易表示">簡易</button>
      <button id="mode-ultra" class="mini-btn" title="MAX/使用率/現ペースだけの超簡易">超簡易</button>
      <button id="usage-real" class="mini-btn" title="実測: 使用量APIから本物の%を取得(初回は同意)。押すとON/OFF切替">実測</button>
      <button id="auto-calib" class="mini-btn" title="ログから上限を自動推定し直す(自動モードに戻す)">自動</button>
      <button id="calibrate" class="mini-btn" title="/usage の%とリセット時刻を入力して較正">較正</button>
    </div>
    <div class="notify-tools">
      <span class="notify-label" title="通知のON/OFF（クリックで切替）">🔔</span>
      <button class="ntoggle" data-key="notifyUsage" title="使用量アラート（80/90%超）">使用量</button>
      <button class="ntoggle" data-key="notifyTasks" title="BG停滞 / ワークフロー完了・失敗">BG/WF</button>
      <button class="ntoggle" data-key="notifyReset" title="5hリセット / コンテキスト圧縮間近">リセット</button>
      <button class="ntoggle" data-key="notifyDue" title="TODOの期限が近い/超過">期限</button>
      <button class="ntoggle" data-key="notifySkill" title="新しい skill 化候補を見つけた時">スキル</button>
      <button class="ntoggle" data-key="notifyTts" title="noaTTSで読み上げ">🔊TTS</button>
    </div>
    <div id="oauth-cta" class="oauth-cta hidden">
      <span>今は<b>推定</b>表示です。公式APIから<b>実測%</b>を自動取得できます（オプトイン）。</span>
      <button id="oauth-enable" class="mini-btn">実測を有効化</button>
    </div>
    <div id="usage-body"></div>
  </section>
  <section id="codex-usage" class="sec-collapsible hidden">
    <h2 class="sec-toggle" data-sec="codex-usage"><span class="drag-handle" draggable="true" title="ドラッグで並べ替え">⠿</span> <span class="sec-caret">▾</span> Codex 使用量 <span id="codex-plan-badge" class="plan-badge"></span></h2>
    <div class="sec-body">
      <div id="codex-usage-body"></div>
    </div>
  </section>
  <section id="quota" class="sec-collapsible">
    <h2 class="sec-toggle" data-sec="quota"><span class="drag-handle" draggable="true" title="ドラッグで並べ替え">⠿</span> <span class="sec-caret">▾</span> 使い倒し度 <span id="quota-since" class="count-badge" title="履歴の収集開始日"></span></h2>
    <div class="sec-body">
      <div class="quota-tools">
        <button class="qrange mini-btn" data-range="day" title="直近24時間・1時間刻み">1日</button>
        <button class="qrange mini-btn" data-range="week" title="直近7日・1日刻み">1週間</button>
        <button class="qrange mini-btn" data-range="month" title="直近30日・1日刻み">1ヶ月</button>
        <button class="qrange mini-btn" data-range="halfyear" title="直近6ヶ月・1ヶ月刻み">半年</button>
        <button class="qrange mini-btn" data-range="year" title="直近12ヶ月・1ヶ月刻み">1年</button>
        <button id="quota-ultra" class="mini-btn" title="グラフと比較表を畳んで、消化率・元取り・推奨プランだけにする">超簡易</button>
        <button id="codex-toggle" class="mini-btn" title="Codex(ChatGPT)の使用量監視をON/OFF（初回は同意ダイアログ）">Codex</button>
      </div>
      <div id="quota-body"></div>
    </div>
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
  <section id="agents" class="sec-collapsible">
    <h2 class="sec-toggle" data-sec="agents"><span class="drag-handle" draggable="true" title="ドラッグで並べ替え">⠿</span> <span class="sec-caret">▾</span> エージェント <span id="agent-count" class="count-badge">0</span></h2>
    <div class="sec-body">
      <div id="agent-list"></div>
      <div id="agent-detail" class="detail hidden"></div>
    </div>
  </section>
  <section id="routing" class="sec-collapsible">
    <h2 class="sec-toggle" data-sec="routing"><span class="drag-handle" draggable="true" title="ドラッグで並べ替え">⠿</span> <span class="sec-caret">▾</span> 振り分け <span id="route-hit" class="count-badge">—</span></h2>
    <div class="sec-body">
      <div id="route-pending"></div>
      <div id="route-table"></div>
    </div>
  </section>
  <section id="skills" class="sec-collapsible">
    <h2 class="sec-toggle" data-sec="skills"><span class="drag-handle" draggable="true" title="ドラッグで並べ替え">⠿</span> <span class="sec-caret">▾</span> スキル候補 <span id="skill-count" class="count-badge">0</span></h2>
    <div class="sec-body">
      <div id="skill-list"></div>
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
      <div class="mcp-tools">
        <button id="mcp-probe" class="mini-btn" title="各MCPサーバーへ実際に接続(initialize)して稼働可否を確認する">接続確認</button>
        <label class="mcp-interval" title="自動接続確認の間隔(分)。0=自動しない。推奨10以上。入力すると保存される">自動 <input id="mcp-interval" type="number" min="0" step="1" inputmode="numeric" /> 分</label>
        <span id="mcp-probe-status" class="mcp-note"></span>
      </div>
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
      <div class="todo-actions">
        <button id="todo-consult" class="mini-btn" title="自動: WSJFで優先度を振って一覧で1回OK">🗣相談</button>
        <button id="todo-consult-manual" class="mini-btn" title="手動: 上位を材料付きの比較質問(どっちが重要?)で決める">🗣手動</button>
      </div>
      <div class="todo-tools">
        <span class="todo-view-toggle" title="表示の切替">
          <button id="view-byproject" class="seg-btn" data-view="byProject">プロジェクト別</button><button id="view-flat" class="seg-btn" data-view="flat">横断</button>
        </span>
        並び:
        <select id="todo-sort">
          <option value="manual">手動(D&D)</option>
          <option value="priority">優先度</option>
          <option value="score">優先度(score)</option>
          <option value="due">期限</option>
          <option value="created">作成順</option>
        </select>
        <button id="todo-clear" class="mini-btn danger" title="アクティブなTODOを全てアーカイブ(完了)へ移動">🧹クリア</button>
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
