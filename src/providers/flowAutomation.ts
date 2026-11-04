import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import { execFile } from "child_process";
import { parseGitStatus, gitWait, type GitState } from "../data/gitstate";
import { buildHandoff } from "../data/handoff";
import type { SessionState } from "../data/flow";
import {
  readConfig, writeConfig, readJobs, writeJob, jobPath, flowDir, decideMode, resumeTime, taskNameFor,
  buildRegisterScript, buildUnregisterScript, type FlowConfig, type FlowJob,
} from "../data/flowjobs";

/**
 * Flow パネルの「Git カード」と「定期実施カード」の中身。
 * 承認が要る操作（commit / push / タスクの登録）は、ボタンを押した時にだけ、確認の画面を見せてから実行する。
 */

interface Ctx {
  extensionUri: vscode.Uri;
  claudeDir: () => string;
  session: () => SessionState | undefined;
  quota: () => { pct5h: number | null; reset5hAt: number | null; src: string } | null;
  changed: () => void;
}

const run = (file: string, args: string[], cwd?: string, timeout = 8000): Promise<{ ok: boolean; out: string; err: string }> =>
  new Promise((resolve) => {
    execFile(file, args, { cwd, timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" }, (e, out, err) =>
      resolve({ ok: !e, out: String(out || ""), err: String(err || (e ? e.message : "")) })
    );
  });

const git = (cwd: string, args: string[], timeout?: number) => run("git", ["-c", "core.quotepath=false", ...args], cwd, timeout);

export class FlowAutomation {
  private repo: string | null = null;
  private gitState: GitState | null = null;
  private gitSig = "";
  private gitBusy = false;
  private lastGit = 0;
  private jobsSig = "";
  private cfg: FlowConfig;
  private lastProposeCheck = 0;
  private proposing = false;
  /** 直近の操作の結果（カードに数秒出す） */
  private flash: { text: string; ok: boolean; at: number } | null = null;

  constructor(private readonly ctx: Ctx) {
    this.cfg = readConfig(ctx.claudeDir());
  }

  // ===================== Git =====================

  private async findRepo(): Promise<string | null> {
    const dirs = (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath);
    const cwd = this.ctx.session()?.cwd;
    if (cwd) dirs.unshift(cwd);
    for (const d of dirs) {
      const r = await git(d, ["rev-parse", "--show-toplevel"], 4000);
      if (r.ok && r.out.trim()) return r.out.trim();
    }
    return null;
  }

  /** 4 秒ごとに呼ばれる。変化があれば true */
  async pollGit(now: number): Promise<boolean> {
    if (this.gitBusy || now - this.lastGit < 4000) return false;
    this.gitBusy = true;
    this.lastGit = now;
    try {
      const repo = (await this.findRepo()) ?? null;
      let st: GitState | null = null;
      if (repo) {
        const r = await git(repo, ["status", "--porcelain=v2", "--branch", "-z"], 6000);
        if (r.ok) st = parseGitStatus(r.out);
      }
      const sig = JSON.stringify([repo, st && [st.branch, st.upstream, st.ahead, st.behind, st.staged, st.unstaged, st.untracked, st.conflicts]]);
      const changed = sig !== this.gitSig;
      this.repo = repo;
      this.gitState = st;
      this.gitSig = sig;
      return changed;
    } finally {
      this.gitBusy = false;
    }
  }

  private async refreshGitNow() {
    this.lastGit = 0;
    if (await this.pollGit(Date.now())) this.ctx.changed();
  }

  private setFlash(text: string, ok: boolean) {
    this.flash = { text, ok, at: Date.now() };
    this.ctx.changed();
  }

  async gitCommit() {
    const repo = this.repo;
    const s = this.gitState;
    if (!repo || !s) return void vscode.window.showWarningMessage("Git のリポジトリが見つかりません。");
    if (s.conflicts > 0) return void vscode.window.showErrorMessage("衝突（コンフリクト）が残っています。先に解消してください。");
    if (s.staged + s.unstaged === 0) return void vscode.window.showInformationMessage("コミットする変更がありません。");
    const list = (pred: (f: GitState["files"][number]) => boolean) =>
      s.files.filter(pred).slice(0, 12).map((f) => `  ${f.x}${f.y} ${f.path}`).join("\n");
    let needStage = false;
    if (s.staged > 0) {
      const note = s.unstaged > 0 ? `\n\n※ 未ステージの変更 ${s.unstaged} 件は含めません。` : "";
      const ok = await vscode.window.showWarningMessage(
        `ステージ済みの ${s.staged} 件をコミットします（${s.branch ?? "detached"}）。\n\n${list((f) => f.x !== "." && f.x !== "?")}${note}`,
        { modal: true },
        "コミットする"
      );
      if (ok !== "コミットする") return;
    } else {
      needStage = true;
      const un = s.untracked > 0 ? `\n\n※ 未追跡のファイル ${s.untracked} 件は含めません（秘密のファイルを巻き込まないため）。` : "";
      const ok = await vscode.window.showWarningMessage(
        `追跡中のファイルの変更 ${s.unstaged} 件をステージしてコミットします（${s.branch ?? "detached"}）。\n\n${list((f) => f.y !== "." && f.y !== "?")}${un}`,
        { modal: true },
        "ステージしてコミットする"
      );
      if (ok !== "ステージしてコミットする") return;
    }
    const msg = await vscode.window.showInputBox({ title: "コミットメッセージ", prompt: "日本語で、何を変えたかを1行で", ignoreFocusOut: true, validateInput: (v) => (v.trim() ? null : "メッセージが空です") });
    if (!msg) return;
    if (needStage) {
      const a = await git(repo, ["add", "-u"]);
      if (!a.ok) return this.setFlash("ステージに失敗: " + a.err.slice(0, 200), false);
    }
    const c = await git(repo, ["commit", "-m", msg.trim()], 30000);
    this.setFlash(c.ok ? "コミットしました" : "コミットに失敗: " + (c.err || c.out).slice(0, 300), c.ok);
    await this.refreshGitNow();
  }

  async gitPush() {
    const repo = this.repo;
    const s = this.gitState;
    if (!repo || !s) return void vscode.window.showWarningMessage("Git のリポジトリが見つかりません。");
    if (s.detached || !s.branch) return void vscode.window.showErrorMessage("detached HEAD のため push できません。ブランチに切り替えてください。");
    if (s.staged + s.unstaged > 0) {
      const go = await vscode.window.showWarningMessage("未コミットの変更があります。コミットされていない変更は push されません。", { modal: true }, "このまま進む");
      if (go !== "このまま進む") return;
    }
    let detail: string;
    if (s.upstream) {
      const lg = await git(repo, ["log", "--oneline", "-8", `${s.upstream}..HEAD`]);
      detail = `${s.branch} → ${s.upstream}\n先行 ${s.ahead} コミット:\n${lg.out.trim() || "（なし）"}`;
      if (s.behind > 0) detail += `\n\n※ リモートが ${s.behind} コミット先に進んでいます。push は拒否される可能性があります（force はしません）。`;
    } else {
      detail = `${s.branch} → origin/${s.branch}（上流が未設定なので、新しく作ります）`;
    }
    const prot = /^(main|master)$/.test(s.branch) ? "\n\n⚠ main / master への push です。" : "";
    const ok = await vscode.window.showWarningMessage(`push しますか？\n\n${detail}${prot}`, { modal: true }, "push する");
    if (ok !== "push する") return;
    const r = await git(repo, s.upstream ? ["push"] : ["push", "-u", "origin", s.branch], 60000);
    this.setFlash(r.ok ? "push しました" : "push に失敗: " + (r.err || r.out).slice(0, 300), r.ok);
    await this.refreshGitNow();
  }

  gitSnapshot() {
    const s = this.gitState;
    const f = this.flash && Date.now() - this.flash.at < 12000 ? this.flash : null;
    return {
      repo: this.repo ? path.basename(this.repo) : null,
      branch: s?.branch ?? null,
      upstream: s?.upstream ?? null,
      ahead: s?.ahead ?? 0,
      behind: s?.behind ?? 0,
      staged: s?.staged ?? 0,
      unstaged: s?.unstaged ?? 0,
      untracked: s?.untracked ?? 0,
      conflicts: s?.conflicts ?? 0,
      wait: s ? gitWait(s) : null,
      flash: f ? { text: f.text, ok: f.ok } : null,
    };
  }

  // ===================== 定期実施 =====================

  private async resolveExe(name: string): Promise<string | null> {
    const r = await run("where", [name], undefined, 5000);
    if (!r.ok) return null;
    const lines = r.out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    // claude は .cmd のシム、node は node.exe を選ぶ
    return (name === "claude" ? lines.find((l) => /\.(cmd|exe)$/i.test(l)) : lines.find((l) => /\.exe$/i.test(l))) ?? lines[0] ?? null;
  }

  private ps(script: string): Promise<{ ok: boolean; out: string; err: string }> {
    const enc = Buffer.from(script, "utf16le").toString("base64");
    return run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", enc], undefined, 30000);
  }

  private installRunner(extensionUri: vscode.Uri): string {
    const dest = path.join(flowDir(this.ctx.claudeDir()), "flow-run.mjs");
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(vscode.Uri.joinPath(extensionUri, "tools", "flow-run.mjs").fsPath, dest);
    return dest;
  }

  private newId(): string {
    const d = new Date();
    const p = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  }

  /** 承認済みとして登録する（タスクスケジューラへ）。失敗したら false */
  private async registerJob(job: FlowJob, extensionUri: vscode.Uri): Promise<boolean> {
    const dir = this.ctx.claudeDir();
    const claude = await this.resolveExe("claude");
    const node = await this.resolveExe("node");
    if (!claude || !node) {
      vscode.window.showErrorMessage(`実行に必要な ${!claude ? "claude" : "node"} が PATH に見つかりません。`);
      return false;
    }
    job.claudePath = claude;
    job.nodePath = node;
    job.status = "approved";
    writeJob(dir, job);
    const runner = this.installRunner(extensionUri);
    const r = await this.ps(buildRegisterScript(job, runner, jobPath(dir, job.id)));
    if (!r.ok || !/registered/.test(r.out)) {
      job.status = "proposed";
      writeJob(dir, job);
      vscode.window.showErrorMessage("タスクスケジューラへの登録に失敗しました: " + (r.err || r.out).slice(0, 300));
      return false;
    }
    return true;
  }

  private async cancelJob(job: FlowJob, status: FlowJob["status"]) {
    const dir = this.ctx.claudeDir();
    await this.ps(buildUnregisterScript(job.taskName));
    job.status = status;
    writeJob(dir, job);
  }

  /** 開始ボタン: 何を契機に実施するかを聞いて、設定を保存する */
  async schedStart(extensionUri: vscode.Uri) {
    const dir = this.ctx.claudeDir();
    const picks = await vscode.window.showQuickPick(
      [
        { label: "使用率が上限に近づいたら提案し、リセット後に続きを実施", detail: "95% などを超えたら続きメモを作り、承認すると枠のリセット後に再開します", id: "limit", picked: true },
        { label: "毎日、決まった時刻に実施", detail: "指定した指示を、指定した作業フォルダで実行します", id: "daily" },
        { label: "一定の時間おきに実施", detail: "◯時間ごとに、指定した指示を実行します", id: "interval" },
      ],
      { canPickMany: true, title: "何を契機に定期実施しますか？（複数選べます）", ignoreFocusOut: true }
    );
    if (!picks || picks.length === 0) return;
    const has = (id: string) => picks.some((p) => (p as { id?: string }).id === id);
    const cfg: FlowConfig = { ...readConfig(dir), enabled: true, afterReset: has("limit"), daily: null, everyHours: null };

    if (has("limit")) {
      const t = await vscode.window.showInputBox({ title: "何 % を超えたら提案しますか？", value: String(cfg.thresholdPct), ignoreFocusOut: true, validateInput: (v) => (+v >= 50 && +v <= 100 ? null : "50〜100 の数字") });
      if (!t) return;
      cfg.thresholdPct = +t;
      const imp = await vscode.window.showQuickPick(
        [
          { label: "ふつう（おすすめ）", detail: "会話が小さければ再開、大きければ続きメモから新しく始めます", v: false },
          { label: "文脈を重視する", detail: "会話を再開します。会話が大きいと、リセット直後の枠を大きく使います", v: true },
        ],
        { title: "リセット後の続きの始め方", ignoreFocusOut: true }
      );
      if (!imp) return;
      cfg.contextImportant = (imp as { v?: boolean }).v === true;
    }
    if (has("daily")) {
      const d = await vscode.window.showInputBox({ title: "毎日何時に実施しますか？（HH:mm）", value: "09:00", ignoreFocusOut: true, validateInput: (v) => (/^([01]?\d|2[0-3]):[0-5]\d$/.test(v) ? null : "例: 09:30") });
      if (!d) return;
      cfg.daily = d.padStart(5, "0");
    }
    if (has("interval")) {
      const h = await vscode.window.showInputBox({ title: "何時間おきに実施しますか？", value: "6", ignoreFocusOut: true, validateInput: (v) => (+v >= 1 && +v <= 168 ? null : "1〜168 の数字") });
      if (!h) return;
      cfg.everyHours = +h;
    }
    if (cfg.daily || cfg.everyHours) {
      const p = await vscode.window.showInputBox({ title: "毎日・おきに実行する指示", prompt: "新しい会話として実行します（例: テストを走らせて失敗があれば原因を調べて報告して）", ignoreFocusOut: true, validateInput: (v) => (v.trim() ? null : "指示が空です") });
      if (!p) return;
      cfg.prompt = p.trim();
      const folders = (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath);
      const pick = folders.length ? await vscode.window.showQuickPick(folders, { title: "作業フォルダ", ignoreFocusOut: true }) : await vscode.window.showInputBox({ title: "作業フォルダ（絶対パス）", ignoreFocusOut: true });
      if (!pick) return;
      cfg.cwd = pick;
    }
    const b = await vscode.window.showInputBox({ title: "1回の実行の予算の上限（米ドル換算）", prompt: "サブスクでは請求ではなく、枠の使用量の目安です", value: String(cfg.budgetUsd), ignoreFocusOut: true, validateInput: (v) => (+v > 0 && +v <= 50 ? null : "0より大きい数字") });
    if (!b) return;
    cfg.budgetUsd = +b;

    const lines = [
      cfg.afterReset ? `・使用率が ${cfg.thresholdPct}% を超えたら提案 → 承認するとリセット後に続きを実施（${cfg.contextImportant ? "文脈重視" : "ふつう"}）` : "",
      cfg.daily ? `・毎日 ${cfg.daily} に実施` : "",
      cfg.everyHours ? `・${cfg.everyHours} 時間おきに実施` : "",
      "",
      `1回の予算の上限: $${cfg.budgetUsd}／無人実行では git の commit・push はしません（承認は Git カードで人が行います）。`,
      "毎日・おきの実施は、開始するとタスクスケジューラに登録されます（PC が起きている必要があります）。",
    ].filter((x) => x !== "");
    const ok = await vscode.window.showWarningMessage("定期実施を開始します。\n\n" + lines.join("\n"), { modal: true }, "開始する");
    if (ok !== "開始する") return;

    writeConfig(dir, cfg);
    this.cfg = cfg;
    // 毎日・おきは、いま承認済みとして登録する
    for (const kind of ["daily", "interval"] as const) {
      if (kind === "daily" ? !cfg.daily : !cfg.everyHours) continue;
      const id = this.newId() + "-" + kind;
      const job: FlowJob = {
        id, kind, status: "proposed", createdAt: Date.now(), runAt: Date.now() + 60_000, mode: "memo", cwd: cfg.cwd, sessionId: null,
        handoffPath: null, prompt: cfg.prompt, reason: kind === "daily" ? `毎日 ${cfg.daily}` : `${cfg.everyHours}時間おき`,
        budgetUsd: cfg.budgetUsd, maxTurns: cfg.maxTurns, claudePath: "", nodePath: "", taskName: taskNameFor(id),
        daily: cfg.daily, everyHours: cfg.everyHours, result: null,
      };
      if (!(await this.registerJob(job, extensionUri))) {
        cfg.enabled = false;
        writeConfig(dir, cfg);
        this.cfg = cfg;
        break;
      }
    }
    this.setFlash(this.cfg.enabled ? "定期実施を開始しました" : "開始できませんでした", this.cfg.enabled);
  }

  async schedStop() {
    const dir = this.ctx.claudeDir();
    const active = readJobs(dir).filter((j) => j.status === "proposed" || j.status === "approved" || j.status === "running");
    const ok = await vscode.window.showWarningMessage(
      `定期実施を停止します。予約中のタスク ${active.length} 件を取り消し、実行中のものがあれば止めます。`,
      { modal: true },
      "停止する"
    );
    if (ok !== "停止する") return;
    for (const j of active) await this.cancelJob(j, "cancelled");
    this.cfg = { ...readConfig(dir), enabled: false };
    writeConfig(dir, this.cfg);
    this.setFlash("定期実施を停止しました", true);
  }

  async schedApprove(id: string, extensionUri: vscode.Uri) {
    const dir = this.ctx.claudeDir();
    const job = readJobs(dir).find((j) => j.id === id);
    if (!job || job.status !== "proposed") return;
    if (await this.registerJob(job, extensionUri)) {
      this.setFlash(`承認しました。${new Date(job.runAt).toLocaleString("ja-JP")} に実施します`, true);
    }
  }

  schedDecline(id: string) {
    const dir = this.ctx.claudeDir();
    const job = readJobs(dir).find((j) => j.id === id);
    if (!job || job.status !== "proposed") return;
    job.status = "declined";
    writeJob(dir, job);
    this.setFlash("見送りました", true);
  }

  /** 実行結果（承認待ち・失敗）を確認済みにする。タスクは one-shot なので取り消すだけ */
  async schedAck(id: string) {
    const dir = this.ctx.claudeDir();
    const job = readJobs(dir).find((j) => j.id === id);
    if (!job) return;
    if (job.kind === "limit-resume") await this.cancelJob(job, "done");
    else {
      job.status = "approved";
      writeJob(dir, job);
    }
    this.ctx.changed();
  }

  /** 使用率が閾値を超えたら、続きメモを作って提案する（5 秒ごとに呼ばれる）。承認は待つだけで、タスクは登録しない */
  async checkPropose(now: number) {
    if (this.proposing || now - this.lastProposeCheck < 5000) return;
    this.lastProposeCheck = now;
    this.cfg = readConfig(this.ctx.claudeDir());
    if (!this.cfg.enabled || !this.cfg.afterReset) return;
    const q = this.ctx.quota();
    const st = this.ctx.session();
    if (!q || q.pct5h == null || q.pct5h < this.cfg.thresholdPct || !st) return;
    const jobs = readJobs(this.ctx.claudeDir());
    // 同じ枠（リセット時刻が同じ）では1回だけ提案する。時刻が不明なら、直近6時間を同じ枠とみなす
    const winKey = q.reset5hAt ?? Math.floor(now / (6 * 3600_000));
    if (jobs.some((j) => j.kind === "limit-resume" && j.windowKey === winKey)) return;
    this.proposing = true;
    try {
      const dir = this.ctx.claudeDir();
      const id = this.newId();
      const hp = path.join(flowDir(dir), "handoff", id + ".md");
      fs.mkdirSync(path.dirname(hp), { recursive: true });
      fs.writeFileSync(hp, buildHandoff(st, { sessionId: st.sessionId, cwd: st.cwd, branch: st.gitBranch, createdAt: now, reason: `5時間枠が ${Math.round(q.pct5h)}% を超えた` }), "utf8");
      const dec = decideMode(this.cfg, st.ctxTokens);
      const runAt = q.reset5hAt ? resumeTime(q.reset5hAt) : now + 5 * 3600_000;
      const job: FlowJob = {
        id, kind: "limit-resume", status: "proposed", createdAt: now, runAt, mode: dec.mode, cwd: st.cwd || this.cfg.cwd || (vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? ""),
        sessionId: st.sessionId, handoffPath: hp, prompt: "", reason: `5時間枠 ${Math.round(q.pct5h)}% — ${dec.why}`, budgetUsd: this.cfg.budgetUsd,
        maxTurns: this.cfg.maxTurns, claudePath: "", nodePath: "", taskName: taskNameFor(id), daily: null, everyHours: null, result: null, windowKey: winKey,
      };
      writeJob(dir, job);
      this.ctx.changed();
      const when = q.reset5hAt ? new Date(runAt).toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "約5時間後";
      const how = dec.mode === "resume" ? "会話を再開して" : "続きメモから新しい会話で";
      void vscode.window
        .showWarningMessage(
          `5時間枠が ${Math.round(q.pct5h)}% を超えました。続きメモを作りました。${when} に、${how}続きを実施しますか？（${dec.why}）${q.reset5hAt ? "" : "\n※ リセット時刻が不明なので、約5時間後で予約します。"}`,
          "承認する",
          "見送り"
        )
        .then((a) => {
          if (a === "承認する") void this.schedApprove(id, this.ctx.extensionUri);
          else if (a === "見送り") this.schedDecline(id);
        });
    } finally {
      this.proposing = false;
    }
  }

  schedSnapshot(now: number) {
    const dir = this.ctx.claudeDir();
    const jobs = readJobs(dir);
    const sig = jobs.map((j) => j.id + j.status + (j.result?.finishedAt ?? 0)).join();
    this.jobsSig = sig;
    const live = jobs.find((j) => j.status === "running") || jobs.find((j) => j.status === "proposed") || jobs.find((j) => j.status === "needs-approval") || jobs.find((j) => j.status === "approved");
    const f = this.flash && now - this.flash.at < 12000 ? this.flash : null;
    return {
      enabled: this.cfg.enabled,
      thresholdPct: this.cfg.thresholdPct,
      afterReset: this.cfg.afterReset,
      daily: this.cfg.daily,
      everyHours: this.cfg.everyHours,
      live: live ? { id: live.id, kind: live.kind, status: live.status, runAt: live.runAt, mode: live.mode, reason: live.reason, result: live.result ? { text: live.result.text.slice(0, 400), costUsd: live.result.costUsd, denials: live.result.denials, finishedAt: live.result.finishedAt, exitCode: live.result.exitCode } : null } : null,
      recent: jobs.slice(0, 4).map((j) => ({ id: j.id, kind: j.kind, status: j.status, runAt: j.runAt })),
      flash: f ? { text: f.text, ok: f.ok } : null,
    };
  }

  /** ファイルの変化（実行スクリプトが書き戻した結果）を拾う */
  jobsChanged(): boolean {
    const sig = readJobs(this.ctx.claudeDir()).map((j) => j.id + j.status + (j.result?.finishedAt ?? 0)).join();
    return sig !== this.jobsSig;
  }

  reloadConfig() {
    this.cfg = readConfig(this.ctx.claudeDir());
  }
}
