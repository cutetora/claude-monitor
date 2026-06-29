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

interface PriceTable {
  max5?: number;
  max20?: number;
  max?: number;
  pro?: number;
  updatedAt?: string;
}

/**
 * 料金表を ~/.claude/claude-monitor-pricing.json から読む（あれば優先）。
 * 無ければハードコードの既定値。料金は変動するので外部JSONで更新可能にしている。
 */
function loadPriceTable(): PriceTable {
  try {
    let txt = fs.readFileSync(
      path.join(os.homedir(), ".claude", "claude-monitor-pricing.json"),
      "utf8"
    );
    if (txt.charCodeAt(0) === 0xfeff) txt = txt.slice(1); // BOM 除去
    return JSON.parse(txt);
  } catch {
    return {};
  }
}

/**
 * tier から月額の目安($・税抜の公式定価)を推定。外部JSON > 既定値。
 * 消費税は呼び出し側(MonitorView)で上乗せするので、ここは税抜で返す。
 */
function estimateMonthlyUsd(raw: string): number {
  const s = raw.toLowerCase();
  const p = loadPriceTable();
  if (s.includes("max") && s.includes("20")) return p.max20 ?? 200;
  if (s.includes("max") && s.includes("5")) return p.max5 ?? 100;
  if (s.includes("max")) return p.max ?? p.max5 ?? 100;
  if (s.includes("pro")) return p.pro ?? 20;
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
