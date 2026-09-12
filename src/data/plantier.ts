/**
 * プラン階層（Pro / Max 5x / Max 20x）の定義と、実績の「別プラン換算」。
 *
 * なぜ API従量換算では Pro/Max を選べないのか:
 *   API換算$ は「トークン単価で払ったらいくらか」であって、プランの枠とは別物。
 *   プランは単価ではなく「枠の倍率」で売られている（Max 5x = Pro の5倍、
 *   Max 20x = Pro の20倍。Codex も Pro 5x/20x = Plus の5倍/20倍）。
 *   よって「Proで足りたか」を知るには、金額ではなく枠の倍率で換算する必要がある。
 *
 * 換算の原理:
 *   使用率APIが返す utilization は「今契約しているプランの上限に対する%」。
 *   上限が倍率に比例するなら、別プランでの使用率は単純なスケール変換で出せる。
 *     util_target = util_current × (mult_current / mult_target)
 *   例: Max 5x で 40% 使った → Pro なら 40 × 5/1 = 200%（＝上限の2倍でアウト）
 *
 * 注意: 5x/20x はベンダーの公称値で、厳密に5.00倍である保証はない。
 *   境界線上（90〜110%あたり）の判定は参考程度に見ること。
 */

export type ProviderKey = "claude" | "codex";

export interface PlanTier {
  key: string;
  label: string;
  /** 最小プランを1とした枠の倍率 */
  multiplier: number;
  /** 月額($・税抜の公式定価) */
  monthlyUsd: number;
}

/** Claude: Pro を1として Max 5x=5倍 / Max 20x=20倍。 */
const CLAUDE_TIERS: PlanTier[] = [
  { key: "pro", label: "Pro", multiplier: 1, monthlyUsd: 20 },
  { key: "max5", label: "Max 5x", multiplier: 5, monthlyUsd: 100 },
  { key: "max20", label: "Max 20x", multiplier: 20, monthlyUsd: 200 },
];

/** Codex(ChatGPT): Plus を1として Pro 5x=5倍 / Pro 20x=20倍。 */
const CODEX_TIERS: PlanTier[] = [
  { key: "plus", label: "Plus", multiplier: 1, monthlyUsd: 20 },
  { key: "pro5", label: "Pro 5x", multiplier: 5, monthlyUsd: 100 },
  { key: "pro20", label: "Pro 20x", multiplier: 20, monthlyUsd: 200 },
];

export function tiersFor(provider: ProviderKey): PlanTier[] {
  return provider === "claude" ? CLAUDE_TIERS : CODEX_TIERS;
}

/**
 * 契約プランの生文字列から階層を判定する。
 *   Claude: rateLimitTier 例 "default_claude_max_5x" / "max_20x" / "pro"
 *   Codex : plan_type 例 "plus" / "pro" / "business"
 * 判定できなければ null（UI 側で「不明」として倍率換算を出さない）。
 *
 * Codex の "pro" は 5x/20x の区別が付かない。ここでは null を返さず pro20 とみなす
 * （高いほうに倒すと「足りている」と誤判定しにくい）が、設定で明示指定できる。
 */
export function detectTier(provider: ProviderKey, raw: string): PlanTier | null {
  const s = (raw || "").toLowerCase();
  if (!s) return null;
  const tiers = tiersFor(provider);
  const byKey = (k: string) => tiers.find((t) => t.key === k) ?? null;

  if (s.includes("20x") || s.includes("20_x")) return byKey(provider === "claude" ? "max20" : "pro20");
  if (s.includes("5x") || s.includes("5_x")) return byKey(provider === "claude" ? "max5" : "pro5");

  if (provider === "claude") {
    // 倍率表記なしの "max" は 5x を既定にする（Anthropic の Max 既定は 5x）
    if (s.includes("max")) return byKey("max5");
    if (s.includes("pro")) return byKey("pro");
    return null;
  }
  // Codex 側
  if (s.includes("business") || s.includes("team") || s.includes("enterprise")) return byKey("pro5");
  if (s.includes("pro")) return byKey("pro20");
  if (s.includes("plus")) return byKey("plus");
  return null;
}

/** 設定で明示指定された階層キーを引く。"auto"/空は null。 */
export function tierByKey(provider: ProviderKey, key: string): PlanTier | null {
  if (!key || key === "auto") return null;
  return tiersFor(provider).find((t) => t.key === key) ?? null;
}

/** 使用率を別プランへ換算する。100 を超えたら「そのプランでは上限超過」。 */
export function convertUtil(util: number, from: PlanTier, to: PlanTier): number {
  if (to.multiplier <= 0) return util;
  return (util * from.multiplier) / to.multiplier;
}

export interface TierVerdict {
  key: string;
  label: string;
  multiplier: number;
  /** 月額($・税込に整えた表示用) */
  monthlyUsd: number;
  /** このプランに換算した平均消化率(%) */
  avgUtil: number | null;
  /** 換算した最大消化率(%) */
  maxUtil: number | null;
  /** 上限(100%)を超えていた時間の割合(0..1)。ヒストグラムが無ければ null */
  blockedRatio: number | null;
  /** 今契約しているプランか */
  current: boolean;
  /** この期間の実績なら足りていた（最大でも100%以下） */
  sufficient: boolean | null;
}

/**
 * バケット番号の代表値(%)。刻み幅はヒストグラムの長さから逆算するので、
 * quotahistory 側が分解能を変えてもここは追従する（最後の1個は「100%超」）。
 * 超過バケットは 100 とみなす＝控えめに見積もる。
 */
function bucketMid(i: number, buckets: number): number {
  if (buckets <= 1 || i >= buckets - 1) return 100;
  const step = 100 / (buckets - 1);
  return i * step + step / 2;
}

/**
 * 期間の実績（平均・最大・ヒストグラム）を、各プランへ換算して判定する。
 *
 * blockedRatio は「換算後に100%を超えていたサンプルの割合」。サンプルは時間に
 * ほぼ等間隔で打たれるので、「そのプランだったら何割の時間 上限に張り付いていたか」
 * と読める。ヒストグラムが無い（古いデータ）期間は null。
 */
export function evaluateTiers(
  provider: ProviderKey,
  current: PlanTier | null,
  stats: { avgUtil: number | null; maxUtil: number | null; hist: number[] | null },
  currentMonthlyUsd: number,
  taxRate: number
): TierVerdict[] {
  const tiers = tiersFor(provider);
  const total = stats.hist ? stats.hist.reduce((a, b) => a + b, 0) : 0;

  return tiers.map((t) => {
    const isCur = !!current && current.key === t.key;
    // 実額は「今のプランだけ」ユーザー指定を尊重。他プランは定価＋税で見積もる。
    const usd = isCur && currentMonthlyUsd > 0 ? currentMonthlyUsd : Math.round(t.monthlyUsd * (1 + taxRate));

    if (!current) {
      return {
        key: t.key,
        label: t.label,
        multiplier: t.multiplier,
        monthlyUsd: usd,
        avgUtil: null,
        maxUtil: null,
        blockedRatio: null,
        current: isCur,
        sufficient: null,
      };
    }

    const scale = current.multiplier / t.multiplier;
    const avg = stats.avgUtil === null ? null : stats.avgUtil * scale;
    const max = stats.maxUtil === null ? null : stats.maxUtil * scale;

    let blocked: number | null = null;
    if (stats.hist && total > 0) {
      // 換算後に100%を超える元の使用率のしきい値
      const threshold = 100 / scale;
      let over = 0;
      for (let i = 0; i < stats.hist.length; i++) {
        if (bucketMid(i, stats.hist.length) > threshold) over += stats.hist[i];
      }
      blocked = over / total;
    }

    return {
      key: t.key,
      label: t.label,
      multiplier: t.multiplier,
      monthlyUsd: usd,
      avgUtil: avg,
      maxUtil: max,
      blockedRatio: blocked,
      current: isCur,
      sufficient: max === null ? null : max <= 100,
    };
  });
}

export interface UtilStats {
  avgUtil: number | null;
  maxUtil: number | null;
  hist: number[] | null;
}

export interface Projection extends UtilStats {
  /** 観測できた日数 */
  observedDays: number;
  /** 観測サンプル数 */
  samples: number;
  /** 推定の確からしさ。日数が少ないと当てにならない */
  confidence: "none" | "weak" | "fair" | "good";
}

/**
 * 観測した分布から「1ヶ月まわしたらピークはどこまで行くか」を推定する。
 *
 * なぜ実測ピークのままでは駄目か:
 *   5時間窓の使用率は蓄積量ではなく「その時の混み具合」。3日しか観測していなければ、
 *   1ヶ月のうちに起きる重い日をまだ見ていない可能性が高い。実測ピークをそのまま
 *   「1ヶ月の最大」とみなすと、安いプランで足りると誤判定する。
 *
 * 推定方法（極値の外挿）:
 *   上側の裾が指数的に減衰すると仮定する。観測サンプル N 個での最大値は
 *   超過確率 1/N の水準にあたる。1ヶ月では M = N × (30/観測日数) 個とれるので、
 *   狙う超過確率は 1/M。両者の差は ln(M/N) = ln(30/観測日数)。
 *     予測ピーク = 実測ピーク + b × ln(30 / 観測日数)
 *   裾の傾き b は「上位k個の水準」と実測ピークの差から出す。
 *   観測日数が30日以上なら ln(1)=0 で実測ピークに一致する（外挿しない）。
 */
export function projectMonthly(stats: UtilStats, observedDays: number): Projection {
  const hist = stats.hist;
  const samples = hist ? hist.reduce((a, b) => a + b, 0) : 0;
  const base: Projection = {
    avgUtil: stats.avgUtil,
    maxUtil: stats.maxUtil,
    hist,
    observedDays,
    samples,
    confidence: "none",
  };
  if (stats.maxUtil === null || observedDays <= 0 || samples < 2 || !hist) return base;

  const confidence: Projection["confidence"] =
    observedDays >= 14 ? "good" : observedDays >= 7 ? "fair" : observedDays >= 3 ? "weak" : "none";

  // 観測日数が1ヶ月以上あるなら外挿しない（実測がそのまま答え）
  const stretch = Math.log(30 / Math.min(30, observedDays));
  if (stretch <= 0) return { ...base, confidence };

  // 裾の傾き: 上位 k 個の水準と最大値の差 ÷ ln(k)
  const k = Math.max(2, Math.round(samples * 0.1));
  const buckets = hist.length;
  let seen = 0;
  let levelK = stats.maxUtil;
  for (let i = buckets - 1; i >= 0; i--) {
    seen += hist[i];
    if (seen >= k) {
      levelK = bucketMid(i, buckets);
      break;
    }
  }
  const b = Math.max(0, (stats.maxUtil - levelK) / Math.log(k));
  // 裾が平らでも「もっと重い日が来る」余地は残す（実測ピークの1割を下限にする）
  const slope = Math.max(b, stats.maxUtil * 0.1);
  const projected = Math.min(1000, stats.maxUtil + slope * stretch);

  return { ...base, maxUtil: projected, confidence };
}

/** トークン/金額は蓄積量なので日割りで素直に1ヶ月へ伸ばす。 */
export function projectLinear(value: number, observedDays: number): number | null {
  if (observedDays <= 0) return null;
  return (value / observedDays) * 30;
}

/**
 * 推奨プラン＝「足りていた中で一番安いもの」。
 * 判定材料が無ければ null。全部足りなければ一番大きいものを返す。
 */
export function recommendTier(verdicts: TierVerdict[]): TierVerdict | null {
  const known = verdicts.filter((v) => v.sufficient !== null);
  if (known.length === 0) return null;
  const ok = known.filter((v) => v.sufficient);
  if (ok.length === 0) return known[known.length - 1];
  return ok.reduce((a, b) => (a.monthlyUsd <= b.monthlyUsd ? a : b));
}
