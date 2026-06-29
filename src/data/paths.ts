import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";

import { PricingTable } from "./cost";

export interface UsageLimits {
  limit5h: number;
  limitWeekly: number;
}

export interface CostConfig {
  showCost: boolean;
  pricing: PricingTable;
}

export function resolveCostConfig(): CostConfig {
  const cfg = vscode.workspace.getConfiguration("claudeMonitor");
  return {
    showCost: cfg.get<boolean>("showCost", true),
    pricing: cfg.get<PricingTable>("pricing", {}) || {},
  };
}

/** 推定上限（設定値）。0 は「未設定＝自動推定にフォールバック」を意味する。 */
export function resolveLimits(): UsageLimits {
  const cfg = vscode.workspace.getConfiguration("claudeMonitor");
  return {
    limit5h: cfg.get<number>("limit5hTokens", 0) || 0,
    limitWeekly: cfg.get<number>("limitWeeklyTokens", 0) || 0,
  };
}

export interface ResetTimes {
  reset5hAt: number; // ms, 0=未設定
  resetWeeklyAt: number;
}

export function resolveResets(): ResetTimes {
  const cfg = vscode.workspace.getConfiguration("claudeMonitor");
  return {
    reset5hAt: cfg.get<number>("reset5hAt", 0) || 0,
    resetWeeklyAt: cfg.get<number>("resetWeeklyAt", 0) || 0,
  };
}

/** 設定 or ホーム配下から ~/.claude の絶対パスを解決する。 */
export function resolveClaudeDir(): string {
  const cfg = vscode.workspace
    .getConfiguration("claudeMonitor")
    .get<string>("claudeDir");
  if (cfg && cfg.trim()) {
    return cfg.replace(/^~(?=$|[\\/])/, os.homedir());
  }
  return path.join(os.homedir(), ".claude");
}
