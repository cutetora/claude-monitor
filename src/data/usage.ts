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

export interface SessionFile {
  file: string;
  project: string;
  /** サブエージェント（Agent ツールの子タスク）のログか */
  isAgent: boolean;
}

/**
 * 集計対象のログを列挙する。
 *
 * 親セッション   projects/<proj>/<session>.jsonl
 * サブエージェント projects/<proj>/<session>/subagents/**\/agent-*.jsonl
 *
 * 実測（親に isSidechain 行が1件も無いこと）から、両者に重複は無い。
 * サブエージェントの消費もプラン枠を食うので、既定では合算する。
 */
export function listSessionFiles(
  projectsRoot: string,
  fromMs: number,
  includeSubagents: boolean
): SessionFile[] {
  const out: SessionFile[] = [];
  let projDirs: fs.Dirent[] = [];
  try {
    projDirs = fs.readdirSync(projectsRoot, { withFileTypes: true });
  } catch {
    return out;
  }

  const pushIfFresh = (full: string, project: string, isAgent: boolean) => {
    try {
      if (fs.statSync(full).mtimeMs >= fromMs) out.push({ file: full, project, isAgent });
    } catch {
      /* ignore */
    }
  };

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
      if (f.isFile() && f.name.endsWith(".jsonl")) {
        pushIfFresh(path.join(pdir, f.name), p.name, false);
      } else if (includeSubagents && f.isDirectory()) {
        // <session>/subagents 配下（直下＝単発、workflows/<runId>/＝ワークフロー配下）
        const subRoot = path.join(pdir, f.name, "subagents");
        let entries: fs.Dirent[] = [];
        try {
          entries = fs.readdirSync(subRoot, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const e of entries) {
          if (e.isFile() && e.name.endsWith(".jsonl")) {
            pushIfFresh(path.join(subRoot, e.name), p.name, true);
          } else if (e.isDirectory() && e.name === "workflows") {
            const wfRoot = path.join(subRoot, "workflows");
            let runs: fs.Dirent[] = [];
            try {
              runs = fs.readdirSync(wfRoot, { withFileTypes: true });
            } catch {
              continue;
            }
            for (const r of runs) {
              if (!r.isDirectory()) continue;
              let files: fs.Dirent[] = [];
              try {
                files = fs.readdirSync(path.join(wfRoot, r.name), { withFileTypes: true });
              } catch {
                continue;
              }
              for (const g of files) {
                if (g.isFile() && g.name.endsWith(".jsonl")) {
                  pushIfFresh(path.join(wfRoot, r.name, g.name), p.name, true);
                }
              }
            }
          }
        }
      }
    }
  }
  return out;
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
  /** サブエージェント由来の実効トークン（内訳表示用。合算値の一部であって追加ではない） */
  agentEffective: { window5h: number; weekly: number; today: number };
  /** サブエージェントを合算したか */
  includedSubagents: boolean;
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

export function collectUsage(claudeDir: string, includeSubagents = true): UsageSummary {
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

  const agentEffective = { window5h: 0, weekly: 0, today: 0 };

  // 直近7日に更新されたログだけを対象にする（サブエージェント込み）
  const files = listSessionFiles(projectsRoot, win7d, includeSubagents);
  if (files.length === 0) {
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
      agentEffective,
      includedSubagents: includeSubagents,
      generatedAt: now,
    };
  }

  for (const { file, project: proj, isAgent } of files) {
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
      if (isAgent) {
        agentEffective.weekly += eff;
        if (t >= win5h) agentEffective.window5h += eff;
        if (t >= todayMs) agentEffective.today += eff;
      }
      if (oldestWeeklyMs === null || t < oldestWeeklyMs) oldestWeeklyMs = t;
      if (t >= win5h) {
        addLine(window5h, model, u);
        if (oldestInWindowMs === null || t < oldestInWindowMs) {
          oldestInWindowMs = t;
        }
      }
      if (t >= win1h) addLine(last1h, model, u);
      if (t >= todayMs) addLine(today, model, u);

      // 最新メッセージ＝現在の文脈サイズ。サブエージェントは別コンテキストなので除く。
      if (!isAgent && (!context || t > context.atMs)) {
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
    agentEffective,
    includedSubagents: includeSubagents,
    generatedAt: now,
  };
}

/**
 * fromMs 以降の日別トークン集計（ローカル日付）。履歴の後追い補完に使う。
 * 内訳まで持つ TokenBucket を返すのは、estimateCost が in/out/cache 別の
 * 単価を要るため（effective だけでは$換算できない）。
 *
 * 注意: 過去に遡れるのはログが残っている範囲だけ。Claude Code は
 *   settings.json の cleanupPeriodDays を過ぎた transcript を消すので、
 *   そこより前は復元できない。
 */
export function collectDaily(
  claudeDir: string,
  fromMs: number,
  includeSubagents = true
): Record<string, TokenBucket> {
  const projectsRoot = path.join(claudeDir, "projects");
  const out: Record<string, TokenBucket> = {};
  const p2 = (n: number) => String(n).padStart(2, "0");
  const dayKey = (ms: number) => {
    const d = new Date(ms);
    return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
  };

  // fromMs の当日0時より後に触られたファイルだけ読む
  const fromDay = new Date(fromMs);
  fromDay.setHours(0, 0, 0, 0);
  const fromDayMs = fromDay.getTime();

  // 走査範囲は collectUsage と必ず揃える。片方だけサブエージェントを含めると
  // 「今日」(collectUsage由来)と過去日(この関数由来)で段差が出てグラフが嘘になる。
  const files = listSessionFiles(projectsRoot, fromDayMs, includeSubagents).map((f) => f.file);

  for (const file of files) {
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const raw of text.split("\n")) {
      if (raw.indexOf('"usage"') === -1) continue;
      let obj: { timestamp?: string; message?: { model?: string; usage?: RawUsage } };
      try {
        obj = JSON.parse(raw);
      } catch {
        continue;
      }
      const u = obj.message?.usage;
      if (!u || !obj.timestamp) continue;
      const t = Date.parse(obj.timestamp);
      if (Number.isNaN(t) || t < fromMs) continue;
      const model = obj.message?.model || "unknown";
      const k = dayKey(t);
      const e = (out[k] ||= emptyBucket());
      addLine(e, model, u);
    }
  }
  return out;
}
