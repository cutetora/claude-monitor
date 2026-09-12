import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/**
 * Codex(ChatGPT) の契約プランを ~/.codex/auth.json から読む（ローカルのみ・外部送信なし）。
 *
 *   auth.json の tokens.id_token は JWT。ペイロードの
 *     ["https://api.openai.com/auth"].chatgpt_plan_type   例 "plus" / "pro" / "business"
 *     ["https://api.openai.com/auth"].chatgpt_account_id
 *   に契約種別が入る。署名検証はしない（自分の端末の自分のトークンを表示に使うだけで、
 *   偽装しても損をするのは本人だけ）。期限切れでも plan は読める。
 *
 * 注意: 2026 時点の Pro は 5x($100) / 20x($200) の2段だが、plan_type は両方 "pro" に
 *   なることがある。区別が付かない時は既定を返すので、実額は設定で上書きできるようにする。
 */

export interface CodexPlanInfo {
  name: string; // 表示用 例 "Pro"
  raw: string; // 生の plan_type
  monthlyUsd: number; // 推定月額($・税抜)。不明は0
  accountId: string | null;
}

export interface CodexAuth {
  accessToken: string | null;
  accountId: string | null;
  planType: string;
  /** id_token の exp(ms)。0=不明 */
  expiresAtMs: number;
}

interface CodexPriceTable {
  free?: number;
  plus?: number;
  pro?: number;
  pro5?: number;
  pro20?: number;
  business?: number;
  team?: number;
  enterprise?: number;
  updatedAt?: string;
}

/** $CODEX_HOME > ~/.codex の順で Codex のホームを解決する。 */
export function resolveCodexDir(): string {
  const env = process.env.CODEX_HOME;
  if (env && env.trim()) return env.replace(/^~(?=$|[\\/])/, os.homedir());
  return path.join(os.homedir(), ".codex");
}

/** JWT のペイロード部だけを base64url デコードする（署名検証はしない）。 */
function decodeJwtPayload(jwt: string): Record<string, unknown> | null {
  try {
    const parts = jwt.split(".");
    if (parts.length < 2) return null;
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const pad = b64.length % 4 === 0 ? "" : "=".repeat(4 - (b64.length % 4));
    return JSON.parse(Buffer.from(b64 + pad, "base64").toString("utf8"));
  } catch {
    return null;
  }
}

/**
 * ~/.codex/auth.json を読む。未ログインなら null。
 * トークンは返すだけで、送信先は codexreal.ts が OpenAI 公式ドメインに限定する。
 */
export function readCodexAuth(codexDir = resolveCodexDir()): CodexAuth | null {
  let d: {
    tokens?: { access_token?: string; id_token?: string; account_id?: string };
    OPENAI_API_KEY?: string | null;
  };
  try {
    let txt = fs.readFileSync(path.join(codexDir, "auth.json"), "utf8");
    if (txt.charCodeAt(0) === 0xfeff) txt = txt.slice(1);
    d = JSON.parse(txt);
  } catch {
    return null; // 未ログイン or 読めない
  }
  const t = d.tokens || {};
  const claims = t.id_token ? decodeJwtPayload(t.id_token) : null;
  const authClaim = (claims?.["https://api.openai.com/auth"] ?? {}) as Record<string, unknown>;
  const planType = String(authClaim.chatgpt_plan_type ?? "");
  const accountId = String(authClaim.chatgpt_account_id ?? t.account_id ?? "") || null;
  const exp = Number(claims?.["exp"] ?? 0);
  return {
    accessToken: t.access_token || null,
    accountId,
    planType,
    expiresAtMs: exp > 0 ? exp * 1000 : 0,
  };
}

/**
 * 料金表を ~/.claude/claude-monitor-codex-pricing.json から読む（あれば優先）。
 * 既存の claude-monitor-pricing.json と同じ運用で、価格改定に追従できるようにしている。
 */
function loadPriceTable(): CodexPriceTable {
  try {
    let txt = fs.readFileSync(
      path.join(os.homedir(), ".claude", "claude-monitor-codex-pricing.json"),
      "utf8"
    );
    if (txt.charCodeAt(0) === 0xfeff) txt = txt.slice(1);
    return JSON.parse(txt);
  } catch {
    return {};
  }
}

/** plan_type から月額の目安($・税抜の公式定価)を推定。外部JSON > 既定値。 */
function estimateMonthlyUsd(raw: string): number {
  const s = raw.toLowerCase();
  const p = loadPriceTable();
  if (!s) return 0;
  // 明示的に 5x / 20x が付いている場合を先に拾う
  if (s.includes("20x")) return p.pro20 ?? 200;
  if (s.includes("5x")) return p.pro5 ?? 100;
  if (s.includes("enterprise")) return p.enterprise ?? 0;
  if (s.includes("business")) return p.business ?? 25;
  if (s.includes("team")) return p.team ?? 25;
  // Pro は 5x/20x の区別が付かないことがある。既定は 20x($200)。設定で上書き可。
  if (s.includes("pro")) return p.pro ?? p.pro20 ?? 200;
  if (s.includes("plus")) return p.plus ?? 20;
  if (s.includes("free")) return p.free ?? 0;
  return 0;
}

function format(raw: string): string {
  if (!raw) return "";
  return raw
    .split(/[_\-\s]+/)
    .map((tok) => (/^\d/.test(tok) ? tok : tok.charAt(0).toUpperCase() + tok.slice(1)))
    .join(" ");
}

/** 契約プランを返す。未ログイン・plan_type 不明なら null。 */
export function collectCodexPlan(codexDir = resolveCodexDir()): CodexPlanInfo | null {
  const auth = readCodexAuth(codexDir);
  if (!auth) return null;
  const name = format(auth.planType);
  if (!name) return null;
  return {
    name,
    raw: auth.planType,
    monthlyUsd: estimateMonthlyUsd(auth.planType),
    accountId: auth.accountId,
  };
}
