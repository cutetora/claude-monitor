import * as fs from "fs";
import * as path from "path";

// 型だけの取り込みにしておく（実行時に解決されないので単体テストから直接読める）
import type { TokenBucket } from "./usage";

/**
 * Codex のローカル利用ログ（rollout JSONL）からトークン量を集計する。
 *
 * データ源: ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl
 *           ~/.codex/archived_sessions/*.jsonl
 *   各行: {"timestamp":..., "type":"event_msg",
 *          "payload":{"type":"token_count",
 *                     "info":{"total_token_usage":{input_tokens, cached_input_tokens,
 *                              output_tokens, reasoning_output_tokens, total_tokens},
 *                             "last_token_usage":{...}},
 *                     "rate_limits":null}}
 *
 * 重要な性質が2つある。
 *  1) total_token_usage は「そのセッションの累計」。last_token_usage は直前ターン分だが、
 *     レート制限だけの更新でも再送されることがある(openai/codex#14489)ので、単純に
 *     合計すると二重計上になる。よって累計の増分(delta)を取る。減った/同じなら0。
 *  2) ここで出る数はプランのメーターとは一致しない（モデル重み付け・キャッシュ・
 *     クラウド実行・他端末・遅延精算）。使用率%には絶対に使わないこと。
 *     用途は「内訳の把握」と「API単価での換算」だけ。%は codexreal.ts が取る。
 */

export interface CodexUsageSummary {
  window5h: TokenBucket;
  weekly: TokenBucket;
  last1h: TokenBucket;
  today: TokenBucket;
  ratePerHour: number;
  sessions: number; // 週内に動いたセッション数
  generatedAt: number;
}

function emptyBucket(): TokenBucket {
  return {
    input: 0,
    output: 0,
    cacheWrite: 0,
    cacheRead: 0,
    total: 0,
    effective: 0,
    byModel: {},
  };
}

interface RawTotals {
  input_tokens?: number;
  cached_input_tokens?: number;
  output_tokens?: number;
  reasoning_output_tokens?: number;
  total_tokens?: number;
}

/** 累計の差分。Codex の input_tokens はキャッシュ分を含むので、実入力は引き算で出す。 */
interface Delta {
  input: number; // キャッシュを除いた入力
  cacheRead: number;
  output: number;
  total: number;
}

function diff(prev: RawTotals | null, cur: RawTotals): Delta | null {
  const ci = cur.cached_input_tokens || 0;
  const cin = Math.max(0, (cur.input_tokens || 0) - ci);
  const co = cur.output_tokens || 0;
  const ct = cur.total_tokens || cin + ci + co;
  if (!prev) {
    return { input: cin, cacheRead: ci, output: co, total: ct };
  }
  const pi = prev.cached_input_tokens || 0;
  const pin = Math.max(0, (prev.input_tokens || 0) - pi);
  const po = prev.output_tokens || 0;
  const pt = prev.total_tokens || pin + pi + po;
  const d = {
    input: cin - pin,
    cacheRead: ci - pi,
    output: co - po,
    total: ct - pt,
  };
  // 再送・巻き戻しは無視する（累計は単調増加のはず）
  if (d.total <= 0 && d.input <= 0 && d.output <= 0) return null;
  return {
    input: Math.max(0, d.input),
    cacheRead: Math.max(0, d.cacheRead),
    output: Math.max(0, d.output),
    total: Math.max(0, d.total),
  };
}

function addDelta(b: TokenBucket, model: string, d: Delta) {
  b.input += d.input;
  b.cacheRead += d.cacheRead;
  b.output += d.output;
  b.total += d.total;
  b.effective += d.input + d.output; // Codex に cache 書き込み概念は無い
  if (d.total > 0) b.byModel[model] = (b.byModel[model] || 0) + d.total;
}

/** ローカル日付の YYYY-MM-DD。 */
export function dayKey(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * fromMs 以降に更新された rollout ファイルを列挙する。
 * sessions/ は YYYY/MM/DD の階層なので、日付ディレクトリ単位で足切りできる。
 */
function listRollouts(codexDir: string, fromMs: number): string[] {
  const out: string[] = [];
  const fromDay = new Date(fromMs);
  fromDay.setHours(0, 0, 0, 0);
  const fromDayMs = fromDay.getTime();

  const pushFile = (full: string) => {
    try {
      if (fs.statSync(full).mtimeMs >= fromDayMs) out.push(full);
    } catch {
      /* ignore */
    }
  };

  const sessions = path.join(codexDir, "sessions");
  let years: fs.Dirent[] = [];
  try {
    years = fs.readdirSync(sessions, { withFileTypes: true });
  } catch {
    years = [];
  }
  for (const y of years) {
    if (!y.isDirectory() || !/^\d{4}$/.test(y.name)) continue;
    const yn = Number(y.name);
    if (yn < fromDay.getFullYear()) continue;
    const ydir = path.join(sessions, y.name);
    let months: fs.Dirent[] = [];
    try {
      months = fs.readdirSync(ydir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const m of months) {
      if (!m.isDirectory()) continue;
      const mdir = path.join(ydir, m.name);
      let days: fs.Dirent[] = [];
      try {
        days = fs.readdirSync(mdir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const dd of days) {
        if (!dd.isDirectory()) continue;
        // YYYY/MM/DD をローカル日付として比較（時刻はファイル側で再確認する）
        const dayMs = new Date(yn, Number(m.name) - 1, Number(dd.name)).getTime();
        if (Number.isFinite(dayMs) && dayMs + 24 * 3600 * 1000 < fromDayMs) continue;
        const ddir = path.join(mdir, dd.name);
        let files: fs.Dirent[] = [];
        try {
          files = fs.readdirSync(ddir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const f of files) {
          if (f.isFile() && f.name.endsWith(".jsonl")) pushFile(path.join(ddir, f.name));
        }
      }
    }
  }

  // アーカイブは平置き。mtime だけで足切りする。
  const archived = path.join(codexDir, "archived_sessions");
  try {
    for (const f of fs.readdirSync(archived, { withFileTypes: true })) {
      if (f.isFile() && f.name.endsWith(".jsonl")) pushFile(path.join(archived, f.name));
    }
  } catch {
    /* ディレクトリが無いのは正常 */
  }
  return out;
}

/** 1ファイルを走査して (時刻, モデル, 増分) を順に渡す。 */
function scanRollout(file: string, onDelta: (t: number, model: string, d: Delta) => void) {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return;
  }
  let prev: RawTotals | null = null;
  let model = "unknown";
  for (const raw of text.split("\n")) {
    if (!raw) continue;
    // モデル名は session_meta / turn_context にしか無いので、軽量に拾っておく
    const hasToken = raw.indexOf('"token_count"') !== -1;
    const hasModel = raw.indexOf('"model"') !== -1;
    if (!hasToken && !hasModel) continue;
    let obj: {
      timestamp?: string;
      payload?: {
        type?: string;
        model?: string;
        info?: { total_token_usage?: RawTotals };
        // session_meta などモデルが入り得る場所
        [k: string]: unknown;
      };
    };
    try {
      obj = JSON.parse(raw);
    } catch {
      continue;
    }
    const p = obj.payload;
    if (!p) continue;
    if (hasModel) {
      const m = findModel(p);
      if (m) model = m;
    }
    if (p.type !== "token_count") continue;
    const cur = p.info?.total_token_usage;
    if (!cur) continue;
    const d = diff(prev, cur);
    prev = cur;
    if (!d) continue;
    const t = obj.timestamp ? Date.parse(obj.timestamp) : NaN;
    if (Number.isNaN(t)) continue;
    onDelta(t, model, d);
  }
}

/** payload のどこかにある model 文字列を1段だけ探す。 */
function findModel(p: Record<string, unknown>): string | null {
  if (typeof p.model === "string" && p.model) return p.model;
  for (const k of Object.keys(p)) {
    const v = p[k];
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const m = (v as Record<string, unknown>).model;
      if (typeof m === "string" && m) return m;
    }
  }
  return null;
}

/** 直近7日ぶんの窓別集計。Claude 側の collectUsage と対になる。 */
export function collectCodexUsage(codexDir: string): CodexUsageSummary {
  const now = Date.now();
  const win1h = now - 1 * 3600 * 1000;
  const win5h = now - 5 * 3600 * 1000;
  const win7d = now - 7 * 24 * 3600 * 1000;
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);
  const todayMs = todayStart.getTime();

  const window5h = emptyBucket();
  const weekly = emptyBucket();
  const last1h = emptyBucket();
  const today = emptyBucket();
  let sessions = 0;

  for (const file of listRollouts(codexDir, win7d)) {
    let touched = false;
    scanRollout(file, (t, model, d) => {
      if (t < win7d) return;
      touched = true;
      addDelta(weekly, model, d);
      if (t >= win5h) addDelta(window5h, model, d);
      if (t >= win1h) addDelta(last1h, model, d);
      if (t >= todayMs) addDelta(today, model, d);
    });
    if (touched) sessions++;
  }

  return {
    window5h,
    weekly,
    last1h,
    today,
    ratePerHour: last1h.effective,
    sessions,
    generatedAt: now,
  };
}

/**
 * fromMs 以降の日別集計。履歴の後追い補完（バックフィル）用。
 * 全期間を毎回舐めると重いので、呼ぶ側でキャッシュすること。
 */
export function collectCodexDaily(fromMs: number, codexDir: string): Record<string, TokenBucket> {
  const out: Record<string, TokenBucket> = {};
  for (const file of listRollouts(codexDir, fromMs)) {
    scanRollout(file, (t, model, d) => {
      if (t < fromMs) return;
      const k = dayKey(t);
      const e = (out[k] ||= emptyBucket());
      addDelta(e, model, d);
    });
  }
  return out;
}
