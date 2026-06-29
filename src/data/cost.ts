import { TokenBucket } from "./usage";

/**
 * コスト$換算（API従量換算の目安）。
 *
 * 重要な注記: Max等の定額プランでは実支払いは定額。ここで出す$は
 *   「API単価で換算したらいくら相当か」の目安であって実請求額ではない。
 *
 * 単価はハードコードしない（価格は変動する）。settings の可変表
 *   claudeMonitor.pricing: { "<modelMatch>": {in,out,cacheWrite,cacheRead} }  ($/Mtok)
 * を渡してもらい、モデル名へ部分一致でマッチする。"default" は全モデルの既定。
 */

export interface ModelRate {
  in: number; // $/Mtok
  out: number;
  cacheWrite: number;
  cacheRead: number;
}

export type PricingTable = Record<string, ModelRate>;

/** モデル名に最も合う単価を選ぶ（完全一致 > 部分一致 > default）。 */
export function rateFor(model: string, pricing: PricingTable): ModelRate | null {
  if (pricing[model]) return pricing[model];
  let best: ModelRate | null = null;
  let bestLen = -1;
  for (const key of Object.keys(pricing)) {
    if (key === "default") continue;
    if (model.includes(key) && key.length > bestLen) {
      best = pricing[key];
      bestLen = key.length;
    }
  }
  if (best) return best;
  return pricing["default"] || null;
}

/**
 * バケットのコストを概算する。バケットは合計しか持たないため、内訳(in/out/
 * cacheWrite/cacheRead)に、モデル別の重みを掛けられない。よって「バケット全体の
 * 内訳 × 主要モデルの単価」で概算する。byModel が1モデルに偏る一般的ケースで十分。
 * 複数モデル混在時は byModel 比率で in/out 等を按分する。
 */
export function estimateCost(b: TokenBucket, pricing: PricingTable): number | null {
  if (!pricing || Object.keys(pricing).length === 0) return null;
  const models = Object.entries(b.byModel || {});
  if (models.length === 0) {
    // モデル不明: default 単価があれば全体に適用
    const r = pricing["default"];
    if (!r) return null;
    return cost(b.input, b.output, b.cacheWrite, b.cacheRead, r);
  }
  // モデル別トークン比率で内訳を按分してから各単価を適用
  const grand = models.reduce((s, [, v]) => s + v, 0) || 1;
  let total = 0;
  let matched = false;
  for (const [model, share] of models) {
    const r = rateFor(model, pricing);
    if (!r) continue;
    matched = true;
    const w = share / grand;
    total += cost(b.input * w, b.output * w, b.cacheWrite * w, b.cacheRead * w, r);
  }
  return matched ? total : null;
}

function cost(
  inp: number,
  out: number,
  cw: number,
  cr: number,
  r: ModelRate
): number {
  const M = 1_000_000;
  return (
    (inp / M) * r.in +
    (out / M) * r.out +
    (cw / M) * r.cacheWrite +
    (cr / M) * r.cacheRead
  );
}
