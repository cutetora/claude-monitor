import * as fs from "fs";
import * as path from "path";

/**
 * トークン使用量の集計（5時間ローリング窓 / 週間ローリング7日 / モデル別）。
 *
 * データ源: ~/.claude/projects/<proj>/<session>.jsonl の各行。
 *   assistant 応答行に message.usage があり:
 *     input_tokens / output_tokens /
 *     cache_creation_input_tokens / cache_read_input_tokens
 *   行トップに timestamp(ISO/UTC)、message.model にモデル名。
 *
 * 性能: 全体は数百MBになり得るが、5h/7d 窓には「ファイル mtime が窓内」の
 *   ファイルだけ読めば十分。古いファイルは丸ごとスキップする。
 *   各行も timestamp で窓外を捨てる（毎回ログから再集計＝ドリフトしない）。
 */

export interface TokenBucket {
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
  total: number; // 全部込み（cache読含む）。内訳表示・コスト用
  effective: number; // 実効 = input+output+cacheWrite（cache読を除く）。ゲージ/レート/較正用
  byModel: Record<string, number>; // モデル別 合計トークン
}

export interface ContextInfo {
  tokens: number; // 直近メッセージの文脈サイズ(input+cacheRead+cacheCreate)
  model: string;
  atMs: number;
  project: string;
}

export interface UsageSummary {
  window5h: TokenBucket;
  weekly: TokenBucket;
  last1h: TokenBucket; // 直近1時間（消費レート算出用）
  today: TokenBucket; // 今日（ローカル0時以降）
  byProject: Record<string, number>; // プロジェクト別 実効トークン(週間)
  context: ContextInfo | null; // 現在の文脈使用量(最新メッセージ)
  ratePerHour: number; // 直近1時間の実効トークン = effective tokens/h
  oldestInWindowMs: number | null; // 5h窓内の最古エントリ（リセット目安に使う）
  oldestWeeklyMs: number | null; // 7d窓内の最古エントリ（週間リセット目安）
  ccVersion: string | null; // 最新ログ行の Claude Code バージョン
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

interface RawUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
}

function addLine(
  bucket: TokenBucket,
  model: string,
  u: RawUsage
) {
  const inp = u.input_tokens || 0;
  const out = u.output_tokens || 0;
  const cw = u.cache_creation_input_tokens || 0;
  const cr = u.cache_read_input_tokens || 0;
  bucket.input += inp;
  bucket.output += out;
  bucket.cacheWrite += cw;
  bucket.cacheRead += cr;
  const sum = inp + out + cw + cr;
  bucket.total += sum;
  bucket.effective += inp + out + cw; // cache読を除く実効トークン
  // 合成メッセージや 0 トークン行はモデル別内訳に出さない
  if (sum > 0 && model !== "<synthetic>") {
    bucket.byModel[model] = (bucket.byModel[model] || 0) + sum;
  }
}

export function collectUsage(claudeDir: string): UsageSummary {
  const projectsRoot = path.join(claudeDir, "projects");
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
  const byProject: Record<string, number> = {};
  let context: ContextInfo | null = null;
  let oldestInWindowMs: number | null = null;
  let oldestWeeklyMs: number | null = null;
  let ccVersion: string | null = null;
  let ccVersionMs = 0;

  // 直近7日に更新された *.jsonl だけを対象にする
  const files: string[] = [];
  let projDirs: fs.Dirent[] = [];
  try {
    projDirs = fs.readdirSync(projectsRoot, { withFileTypes: true });
  } catch {
    return {
      window5h,
      weekly,
      last1h,
      today,
      byProject,
      context,
      ratePerHour: 0,
      oldestInWindowMs,
      oldestWeeklyMs,
      ccVersion,
      generatedAt: now,
    };
  }
  for (const p of projDirs) {
    if (!p.isDirectory()) continue;
    const pdir = path.join(projectsRoot, p.name);
    let inner: fs.Dirent[] = [];
    try {
      inner = fs.readdirSync(pdir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const f of inner) {
      if (!f.isFile() || !f.name.endsWith(".jsonl")) continue;
      const full = path.join(pdir, f.name);
      try {
        if (fs.statSync(full).mtimeMs >= win7d) files.push(full);
      } catch {
        /* ignore */
      }
    }
  }

  for (const file of files) {
    const proj = path.basename(path.dirname(file));
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const raw of text.split("\n")) {
      // usage を含む行だけ JSON パース（軽量フィルタ）
      if (raw.indexOf('"usage"') === -1) continue;
      let obj: {
        timestamp?: string;
        version?: string;
        message?: { model?: string; usage?: RawUsage };
      };
      try {
        obj = JSON.parse(raw);
      } catch {
        continue;
      }
      const u = obj.message?.usage;
      if (!u || !obj.timestamp) continue;
      const t = Date.parse(obj.timestamp);
      if (Number.isNaN(t) || t < win7d) continue;
      const model = obj.message?.model || "unknown";
      // 最新行の Claude Code バージョンを拾う
      if (t > ccVersionMs && typeof obj.version === "string") {
        ccVersionMs = t;
        ccVersion = obj.version;
      }

      addLine(weekly, model, u);
      const eff =
        (u.input_tokens || 0) + (u.output_tokens || 0) + (u.cache_creation_input_tokens || 0);
      if (eff > 0) byProject[proj] = (byProject[proj] || 0) + eff;
      if (oldestWeeklyMs === null || t < oldestWeeklyMs) oldestWeeklyMs = t;
      if (t >= win5h) {
        addLine(window5h, model, u);
        if (oldestInWindowMs === null || t < oldestInWindowMs) {
          oldestInWindowMs = t;
        }
      }
      if (t >= win1h) addLine(last1h, model, u);
      if (t >= todayMs) addLine(today, model, u);

      // 最新メッセージ＝現在の文脈サイズ
      if (!context || t > context.atMs) {
        const ctx =
          (u.input_tokens || 0) +
          (u.cache_read_input_tokens || 0) +
          (u.cache_creation_input_tokens || 0);
        if (ctx > 0) context = { tokens: ctx, model, atMs: t, project: proj };
      }
    }
  }

  return {
    window5h,
    weekly,
    last1h,
    today,
    byProject,
    context,
    ratePerHour: last1h.effective,
    oldestInWindowMs,
    oldestWeeklyMs,
    ccVersion,
    generatedAt: now,
  };
}
