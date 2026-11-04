import * as fs from "fs";
import * as path from "path";

/**
 * 定期実施のジョブと設定。~/.claude/flow/ にファイルで持つ（拡張が閉じていても、実行スクリプトが読める）。
 * ここは「形」と「判定」と「PowerShell スクリプトの組み立て」だけ。タスクの登録（実行）は FlowView が行う。
 */

export type JobStatus = "proposed" | "approved" | "running" | "done" | "failed" | "needs-approval" | "declined" | "cancelled";
export type JobKind = "limit-resume" | "daily" | "interval";
export type JobMode = "memo" | "resume";

export interface FlowJob {
  id: string;
  kind: JobKind;
  status: JobStatus;
  createdAt: number;
  /** 実行する時刻（ms）。daily / interval は最初の予定 */
  runAt: number;
  mode: JobMode;
  cwd: string;
  sessionId: string | null;
  handoffPath: string | null;
  prompt: string;
  reason: string;
  budgetUsd: number;
  maxTurns: number;
  claudePath: string;
  nodePath: string;
  taskName: string;
  /** daily: "HH:mm" / interval: 時間 */
  daily: string | null;
  everyHours: number | null;
  /** 提案した枠（リセット時刻）。同じ枠で2回提案しないための印 */
  windowKey?: number;
  /** 最後の実行結果（繰り返しのジョブは毎回上書き） */
  result: null | { finishedAt: number; exitCode: number | null; costUsd: number | null; text: string; denials: number; logPath: string };
}

export interface FlowConfig {
  enabled: boolean;
  thresholdPct: number;
  afterReset: boolean;
  daily: string | null;
  everyHours: number | null;
  contextImportant: boolean;
  /** 再開（resume）を自動提案する会話サイズの上限（トークン） */
  resumeBelowTokens: number;
  budgetUsd: number;
  maxTurns: number;
  /** 毎日・おきの実行で使う指示と作業フォルダ */
  prompt: string;
  cwd: string;
}

export const DEFAULT_CONFIG: FlowConfig = {
  enabled: false,
  thresholdPct: 95,
  afterReset: true,
  daily: null,
  everyHours: null,
  contextImportant: false,
  resumeBelowTokens: 150_000,
  budgetUsd: 2,
  maxTurns: 40,
  prompt: "",
  cwd: "",
};

export function flowDir(claudeDir: string): string {
  return path.join(claudeDir, "flow");
}

export function readConfig(claudeDir: string): FlowConfig {
  try {
    const o = JSON.parse(fs.readFileSync(path.join(flowDir(claudeDir), "schedule.json"), "utf8").replace(/^﻿/, "")) as Partial<FlowConfig>;
    return { ...DEFAULT_CONFIG, ...o };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

export function writeConfig(claudeDir: string, cfg: FlowConfig): void {
  fs.mkdirSync(flowDir(claudeDir), { recursive: true });
  fs.writeFileSync(path.join(flowDir(claudeDir), "schedule.json"), JSON.stringify(cfg, null, 2), "utf8");
}

export function readJobs(claudeDir: string): FlowJob[] {
  const dir = path.join(flowDir(claudeDir), "jobs");
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith(".json"));
  } catch {
    return [];
  }
  const out: FlowJob[] = [];
  for (const n of names) {
    try {
      out.push(JSON.parse(fs.readFileSync(path.join(dir, n), "utf8").replace(/^﻿/, "")) as FlowJob);
    } catch {
      /* 書き途中・壊れた job は飛ばす */
    }
  }
  return out.sort((a, b) => b.createdAt - a.createdAt);
}

export function jobPath(claudeDir: string, id: string): string {
  return path.join(flowDir(claudeDir), "jobs", id + ".json");
}

export function writeJob(claudeDir: string, job: FlowJob): void {
  fs.mkdirSync(path.join(flowDir(claudeDir), "jobs"), { recursive: true });
  const p = jobPath(claudeDir, job.id);
  const tmp = p + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(job, null, 2), "utf8");
  fs.renameSync(tmp, p); // 実行スクリプトが書き途中を読まないように
}

/** 続きメモから新しく始めるか、会話を再開するか。resume は小さい会話か、ユーザーが文脈重視にした時だけ */
export function decideMode(cfg: FlowConfig, ctxTokens: number): { mode: JobMode; why: string } {
  if (ctxTokens > 0 && ctxTokens < cfg.resumeBelowTokens)
    return { mode: "resume", why: `会話が小さい（約${Math.round(ctxTokens / 1000)}k）ので、再開しても読み直しが安い` };
  if (cfg.contextImportant)
    return { mode: "resume", why: `「文脈重視」がオン。約${Math.round(ctxTokens / 1000)}k を定価で読み直す（枠を大きく使う）` };
  return { mode: "memo", why: `会話が大きい（約${Math.round(ctxTokens / 1000)}k）ので、続きメモから新しく始める` };
}

/** 枠のリセット後に実行する時刻。リセットの直後は混みやすいので数分あける */
export function resumeTime(resetAt: number, marginMin = 3): number {
  return resetAt + marginMin * 60_000;
}

// ===== Windows タスクスケジューラ（PowerShell スクリプトの組み立て）=====

const q = (s: string) => "'" + s.replace(/'/g, "''") + "'";

export function taskNameFor(id: string): string {
  return "ClaudeFlow-" + id;
}

function dt(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:00`;
}

/**
 * タスク登録のスクリプト。ログオン中のみ・通常権限・現在のユーザー。スリープから起こす／時刻を過ぎていたら次に起きた時に実行。
 * パスワードは扱わない（InteractiveToken）。
 */
export function buildRegisterScript(job: FlowJob, runnerPath: string, jobFile: string): string {
  // node.exe への引数。空白を含むパスを二重引用符で包む（PowerShell の文字列の中にそのまま入れる）
  const args = `"${runnerPath}" "${jobFile}"`;
  let trigger: string;
  if (job.kind === "daily" && job.daily) {
    const [h, m] = job.daily.split(":");
    trigger = `New-ScheduledTaskTrigger -Daily -At ([datetime]::Today.AddHours(${Number(h)}).AddMinutes(${Number(m)}))`;
  } else if (job.kind === "interval" && job.everyHours) {
    trigger = `New-ScheduledTaskTrigger -Once -At ([datetime]'${dt(job.runAt)}') -RepetitionInterval (New-TimeSpan -Hours ${Number(job.everyHours)})`;
  } else {
    trigger = `New-ScheduledTaskTrigger -Once -At ([datetime]'${dt(job.runAt)}')`;
  }
  return [
    "$ErrorActionPreference = 'Stop'",
    `$action = New-ScheduledTaskAction -Execute ${q(job.nodePath)} -Argument ${q(args)} -WorkingDirectory ${q(job.cwd)}`,
    `$trigger = ${trigger}`,
    "$settings = New-ScheduledTaskSettingsSet -WakeToRun -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Hours 2) -MultipleInstances IgnoreNew",
    "$principal = New-ScheduledTaskPrincipal -UserId ([System.Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited",
    `Register-ScheduledTask -TaskName ${q(job.taskName)} -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description ${q("Claude Monitor Flow の定期実施: " + job.reason)} -Force | Out-Null`,
    "Write-Output 'registered'",
  ].join("\n");
}

export function buildUnregisterScript(taskName: string): string {
  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `Stop-ScheduledTask -TaskName ${q(taskName)}`,
    `Unregister-ScheduledTask -TaskName ${q(taskName)} -Confirm:$false`,
    "Write-Output 'unregistered'",
  ].join("\n");
}
