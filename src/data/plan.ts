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
  monthlyUsd: number; // 推定月額($)。不明は0
}

/** tier 文字列から月額の目安($)を推定（変動するので設定で上書き可）。 */
function estimateMonthlyUsd(raw: string): number {
  const s = raw.toLowerCase();
  if (s.includes("max") && s.includes("20")) return 220;
  if (s.includes("max") && s.includes("5")) return 110; // 実額(税込)
  if (s.includes("max")) return 110;
  if (s.includes("pro")) return 22;
  return 0;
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
    return { name, raw: tier || sub, monthlyUsd: estimateMonthlyUsd(tier || sub) };
  } catch {
    return null;
  }
}
