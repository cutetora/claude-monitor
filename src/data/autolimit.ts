import * as fs from "fs";
import * as path from "path";

/**
 * 上限ラインの「自動推定」。サーバーの本物の上限はローカルに無いため、
 * ccusage 等と同様に「過去ログ上、これまで最も使った量（実効トークンの
 * 5h窓 / 7d窓の最大）」を上限の目安として自動検出する（較正不要）。
 *
 * 重い処理（数万行スキャン）なので呼び出し側でキャッシュすること。
 */

export interface MonthlyBucket {
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
  total: number;
  effective: number;
  byModel: Record<string, number>;
}

export interface AutoLimits {
  auto5h: number;
  autoWeekly: number;
  monthly: MonthlyBucket; // 直近 days 日の使用量（同じスキャンで算出）
}

function emptyMonthly(): MonthlyBucket {
  return { input: 0, output: 0, cacheWrite: 0, cacheRead: 0, total: 0, effective: 0, byModel: {} };
}

export function computeAutoLimits(claudeDir: string, days = 30): AutoLimits {
  const root = path.join(claudeDir, "projects");
  const now = Date.now();
  const since = now - days * 24 * 3600 * 1000;

  // (timestamp, effectiveTokens) を収集（直近 days 日に更新されたファイルのみ）
  const entries: Array<[number, number]> = [];
  const monthly = emptyMonthly();
  let dirs: fs.Dirent[] = [];
  try {
    dirs = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return { auto5h: 0, autoWeekly: 0, monthly };
  }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const pdir = path.join(root, d.name);
    let files: fs.Dirent[] = [];
    try {
      files = fs.readdirSync(pdir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const f of files) {
      if (!f.isFile() || !f.name.endsWith(".jsonl")) continue;
      const full = path.join(pdir, f.name);
      try {
        if (fs.statSync(full).mtimeMs < since) continue;
      } catch {
        continue;
      }
      let text: string;
      try {
        text = fs.readFileSync(full, "utf8");
      } catch {
        continue;
      }
      for (const raw of text.split("\n")) {
        if (raw.indexOf('"usage"') === -1) continue;
        let o: { timestamp?: string; message?: { usage?: Record<string, number> } };
        try {
          o = JSON.parse(raw);
        } catch {
          continue;
        }
        const u = o.message?.usage;
        if (!u || !o.timestamp) continue;
        const t = Date.parse(o.timestamp);
        if (Number.isNaN(t) || t < since) continue;
        const inp = u.input_tokens || 0;
        const out = u.output_tokens || 0;
        const cw = u.cache_creation_input_tokens || 0;
        const cr = u.cache_read_input_tokens || 0;
        const eff = inp + out + cw;
        entries.push([t, eff]);
        // 月間使用量も同じスキャンで積算
        monthly.input += inp;
        monthly.output += out;
        monthly.cacheWrite += cw;
        monthly.cacheRead += cr;
        monthly.total += inp + out + cw + cr;
        monthly.effective += eff;
        const model = o.message && (o.message as { model?: string }).model;
        if (eff > 0 && model && model !== "<synthetic>") {
          monthly.byModel[model] = (monthly.byModel[model] || 0) + inp + out + cw + cr;
        }
      }
    }
  }

  entries.sort((a, b) => a[0] - b[0]);

  const maxWindow = (hours: number): number => {
    const W = hours * 3600 * 1000;
    let max = 0;
    let sum = 0;
    let i = 0;
    for (let j = 0; j < entries.length; j++) {
      sum += entries[j][1];
      while (entries[j][0] - entries[i][0] > W) {
        sum -= entries[i][1];
        i++;
      }
      if (sum > max) max = sum;
    }
    return max;
  };

  return { auto5h: maxWindow(5), autoWeekly: maxWindow(7 * 24), monthly };
}
