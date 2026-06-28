import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";

export interface UsageLimits {
  limit5h: number;
  limitWeekly: number;
}

/** 推定上限（設定値）。0 は「未設定＝ゲージ非表示」を意味する。 */
export function resolveLimits(): UsageLimits {
  const cfg = vscode.workspace.getConfiguration("claudeMonitor");
  return {
    limit5h: cfg.get<number>("limit5hTokens", 0) || 0,
    limitWeekly: cfg.get<number>("limitWeeklyTokens", 0) || 0,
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
