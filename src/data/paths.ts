import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";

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
