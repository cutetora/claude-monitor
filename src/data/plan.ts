import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/**
 * 契約プラン名を ~/.claude/.credentials.json から読む（ローカルのみ）。
 *   claudeAiOauth.rateLimitTier  例 "default_claude_max_5x"
 *   claudeAiOauth.subscriptionType 例 "max"
 * 表示名は実際の tier から整形する（ハードコードしない）。
 */

export interface PlanInfo {
  name: string; // 表示用 例 "Max 5x"
  raw: string; // 生の tier 文字列
}

function format(tier: string, sub: string): string {
  const base = tier || sub;
  if (!base) return "";
  const cleaned = base.replace(/^default_/, "").replace(/^claude_/, "");
  return cleaned
    .split("_")
    .map((tok) => (/^\d/.test(tok) ? tok : tok.charAt(0).toUpperCase() + tok.slice(1)))
    .join(" ");
}

export function collectPlan(): PlanInfo | null {
  try {
    const p = path.join(os.homedir(), ".claude", ".credentials.json");
    const d = JSON.parse(fs.readFileSync(p, "utf8"));
    const o = d.claudeAiOauth || {};
    const tier: string = o.rateLimitTier || "";
    const sub: string = o.subscriptionType || "";
    const name = format(tier, sub);
    if (!name) return null;
    return { name, raw: tier || sub };
  } catch {
    return null;
  }
}
