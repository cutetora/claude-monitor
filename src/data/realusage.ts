import * as fs from "fs";
import * as path from "path";
import * as https from "https";

/**
 * Claude Code 本体の /usage と同じ OAuth エンドポイントから「本物の使用率(%)」を
 * 取得する。ローカルログの推定と違い、Anthropic サーバーが返す実測値。
 *
 *   GET https://api.anthropic.com/api/oauth/usage
 *     Authorization: Bearer <~/.claude/.credentials.json の claudeAiOauth.accessToken>
 *     anthropic-beta: oauth-2025-04-20
 *
 * 送信先は Anthropic 公式APIのみ。送るのは自分の OAuth トークンだけで、
 * 会話内容・ログは一切送らない。トークンが期限切れなら叩かず null を返す
 * （更新は Claude CLI 側に任せる。CLI を使えば .credentials.json が更新される）。
 */

export interface RealUsageWindow {
  utilization: number; // 0..100
  resetsAtMs: number | null;
}

/** 週間のモデル別スコープ枠（例: Fable 7%）。API が返す間だけ入る（消える可能性あり）。 */
export interface RealScopedLimit {
  label: string; // 例 "Fable"
  utilization: number; // 0..100
  resetsAtMs: number | null;
}

export interface RealUsage {
  fiveHour: RealUsageWindow | null;
  sevenDay: RealUsageWindow | null;
  weeklyScoped: RealScopedLimit[]; // 週間のモデル別枠（無ければ空）
  fetchedAt: number;
}

function readToken(claudeDir: string): { token: string; expiresAt: number } | null {
  try {
    const p = path.join(claudeDir, ".credentials.json");
    const d = JSON.parse(fs.readFileSync(p, "utf8"));
    const o = d.claudeAiOauth || {};
    if (typeof o.accessToken === "string" && o.accessToken) {
      return { token: o.accessToken, expiresAt: Number(o.expiresAt) || 0 };
    }
  } catch {
    /* 認証ファイルが無い/壊れている → 実測は使えない */
  }
  return null;
}

function getUsage(token: string): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      "https://api.anthropic.com/api/oauth/usage",
      {
        method: "GET",
        timeout: 8000,
        headers: {
          Authorization: `Bearer ${token}`,
          "anthropic-beta": "oauth-2025-04-20",
          "User-Agent": "claude-monitor-vscode",
        },
      },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => {
          const code = res.statusCode || 0;
          if (code >= 200 && code < 300) {
            try {
              resolve(JSON.parse(data));
            } catch (e) {
              reject(e);
            }
          } else {
            reject(new Error(`HTTP ${code}`));
          }
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end();
  });
}

function parseResetMs(v: unknown): number | null {
  if (typeof v !== "string") return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : t;
}

/** Flow パネルと定期実施が読む、5時間枠と週間枠の使用率とリセット時刻 */
export interface QuotaSnapshot {
  pct5h: number | null;
  reset5hAt: number | null;
  src: string;
  pctWeekly: number | null;
  resetWeeklyAt: number | null;
  atMs: number;
}

/** 実測を優先し、無い項目は base（Monitor の直近の計算）。どちらも無ければ手動設定のリセット時刻だけ返す */
export function mergeQuota(
  real: RealUsage | undefined,
  base: QuotaSnapshot | null,
  manual: { reset5hAt: number; resetWeeklyAt: number },
  now: number
): QuotaSnapshot {
  const five = real?.fiveHour && real.fiveHour.utilization >= 0 ? real.fiveHour : null;
  const week = real?.sevenDay && real.sevenDay.utilization >= 0 ? real.sevenDay : null;
  const from = base ?? { pct5h: null, reset5hAt: manual.reset5hAt || null, src: "manual", pctWeekly: null, resetWeeklyAt: manual.resetWeeklyAt || null, atMs: now };
  if (!real || (!five && !week)) return from;
  return {
    pct5h: five?.utilization ?? from.pct5h,
    reset5hAt: five?.resetsAtMs ?? from.reset5hAt,
    src: five ? "real" : from.src,
    pctWeekly: week?.utilization ?? from.pctWeekly,
    resetWeeklyAt: week?.resetsAtMs ?? from.resetWeeklyAt,
    atMs: real.fetchedAt,
  };
}

export function parseWindow(o: unknown): RealUsageWindow | null {
  if (!o || typeof o !== "object") return null;
  const r = o as { utilization?: unknown; resets_at?: unknown };
  if (typeof r.utilization !== "number") return null;
  return { utilization: r.utilization, resetsAtMs: parseResetMs(r.resets_at) };
}

/** limits[] から週間のモデル別スコープ枠（kind==="weekly_scoped"）を取り出す。 */
export function parseWeeklyScoped(limits: unknown): RealScopedLimit[] {
  if (!Array.isArray(limits)) return [];
  const out: RealScopedLimit[] = [];
  for (const e of limits) {
    if (!e || typeof e !== "object") continue;
    const r = e as {
      kind?: unknown;
      percent?: unknown;
      resets_at?: unknown;
      scope?: { model?: { display_name?: unknown } } | null;
    };
    if (r.kind !== "weekly_scoped" || typeof r.percent !== "number") continue;
    const label = r.scope?.model?.display_name;
    if (typeof label !== "string" || !label) continue;
    out.push({ label, utilization: r.percent, resetsAtMs: parseResetMs(r.resets_at) });
  }
  return out;
}

export async function fetchRealUsage(claudeDir: string): Promise<RealUsage | null> {
  const cred = readToken(claudeDir);
  if (!cred) return null;
  // 期限切れトークンは叩かない（無駄な401を避ける。CLI 利用で自動更新される）
  if (cred.expiresAt && cred.expiresAt < Date.now()) return null;
  let j: Record<string, unknown>;
  try {
    j = await getUsage(cred.token);
  } catch {
    return null; // ネットワーク/認証エラーは静かに自動推定へフォールバック
  }
  return {
    fiveHour: parseWindow(j.five_hour),
    sevenDay: parseWindow(j.seven_day),
    weeklyScoped: parseWeeklyScoped(j.limits),
    fetchedAt: Date.now(),
  };
}
