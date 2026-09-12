/**
 * Codex の使用率レスポンスを解釈する純粋パーサ。
 *
 * 取得経路（HTTP / app-server）でキー名が違ううえ、非公開APIなので将来も動く。
 * そこで「キー名の候補集合」で寛容に拾い、既知の形が無ければ深さ優先で探す。
 * I/O を持たないので単体テストできる。
 */

export interface CodexWindow {
  utilization: number; // 0..100
  resetsAtMs: number | null;
  windowMinutes: number | null;
}

/* ------------------------------------------------------------------ */
/* 寛容パーサ                                                          */
/* ------------------------------------------------------------------ */

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** 候補キーのどれかから数値を拾う。 */
function pickNum(o: Obj, keys: string[]): number | null {
  for (const k of keys) {
    const v = o[k];
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  }
  return null;
}

/** ISO文字列 / epoch秒 / epochミリ秒 のどれでも ms に正規化する。 */
function toMs(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) {
    // 10桁なら秒、13桁ならミリ秒とみなす
    return v < 1e11 ? Math.round(v * 1000) : Math.round(v);
  }
  if (typeof v === "string" && v.trim()) {
    const t = Date.parse(v);
    if (!Number.isNaN(t)) return t;
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) return n < 1e11 ? Math.round(n * 1000) : Math.round(n);
  }
  return null;
}

const PCT_KEYS = ["used_percent", "usedPercent", "utilization", "percent", "percent_used", "percentUsed"];
const RESET_AT_KEYS = ["resets_at", "resetsAt", "reset_at", "resetAt", "resets_at_ms"];
const RESET_IN_KEYS = [
  "resets_in_seconds",
  "resetsInSeconds",
  "reset_after_seconds",
  "resetAfterSeconds",
  "seconds_until_reset",
];
const WINDOW_MIN_KEYS = [
  "window_minutes",
  "windowMinutes",
  "window_duration_mins",
  "windowDurationMins",
  "window_size_minutes",
  "windowSizeMinutes",
];

/** 窓オブジェクト1個を正規化する。%が取れなければ null。 */
function parseWindow(v: unknown, nowMs: number): CodexWindow | null {
  if (!isObj(v)) return null;
  const pct = pickNum(v, PCT_KEYS);
  if (pct === null) return null;
  let resetsAtMs: number | null = null;
  for (const k of RESET_AT_KEYS) {
    if (k in v) {
      resetsAtMs = toMs(v[k]);
      if (resetsAtMs !== null) break;
    }
  }
  if (resetsAtMs === null) {
    const sec = pickNum(v, RESET_IN_KEYS);
    if (sec !== null && sec >= 0) resetsAtMs = nowMs + sec * 1000;
  }
  return {
    utilization: Math.max(0, Math.min(100, pct)),
    resetsAtMs,
    windowMinutes: pickNum(v, WINDOW_MIN_KEYS),
  };
}

const PRIMARY_KEYS = ["primary", "primary_window", "primaryWindow", "five_hour", "fiveHour", "session"];
const SECONDARY_KEYS = [
  "secondary",
  "secondary_window",
  "secondaryWindow",
  "weekly",
  "seven_day",
  "sevenDay",
];

/** 1つのオブジェクトから primary/secondary の両窓を取り出す。 */
function parsePair(o: Obj, nowMs: number): { primary: CodexWindow | null; secondary: CodexWindow | null } | null {
  let primary: CodexWindow | null = null;
  let secondary: CodexWindow | null = null;
  for (const k of PRIMARY_KEYS) {
    if (k in o) {
      primary = parseWindow(o[k], nowMs);
      if (primary) break;
    }
  }
  for (const k of SECONDARY_KEYS) {
    if (k in o) {
      secondary = parseWindow(o[k], nowMs);
      if (secondary) break;
    }
  }
  if (!primary && !secondary) return null;
  return { primary, secondary };
}

/**
 * レスポンス全体から rate limit の2窓を探す。
 * 既知のコンテナ名を先に見て、見つからなければ全体を深さ優先で探索する。
 * スキーマ変更でキー名が動いても壊れにくくするための保険。
 */
export function extractCodexWindows(
  root: unknown,
  nowMs = Date.now()
): { primary: CodexWindow | null; secondary: CodexWindow | null } | null {
  if (!isObj(root)) return null;
  const containers = ["rate_limits", "rateLimits", "rate_limit", "rateLimit", "limits", "usage"];
  for (const c of containers) {
    const v = root[c];
    if (isObj(v)) {
      const hit = parsePair(v, nowMs);
      if (hit) return hit;
    }
  }
  // ルート直下に primary/secondary がぶら下がっているケース
  const direct = parsePair(root, nowMs);
  if (direct) return direct;

  // 深さ優先（循環は無い前提。深さは念のため制限する）
  const seen = new Set<unknown>();
  const walk = (v: unknown, depth: number): ReturnType<typeof parsePair> => {
    if (depth > 6 || !isObj(v) || seen.has(v)) return null;
    seen.add(v);
    const hit = parsePair(v, nowMs);
    if (hit) return hit;
    for (const key of Object.keys(v)) {
      const child = v[key];
      if (isObj(child)) {
        const r = walk(child, depth + 1);
        if (r) return r;
      } else if (Array.isArray(child)) {
        for (const el of child) {
          const r = walk(el, depth + 1);
          if (r) return r;
        }
      }
    }
    return null;
  };
  return walk(root, 0);
}

