// テストを素の node（型の削除だけ）で動かすため、兄弟モジュールは型でしか import しない。
// 単価の引き方（rateFor）は呼び出し側から渡してもらう。
import type { ModelRate } from "./cost";
import type { Family } from "./flow";

export type RateOf = (model: string) => ModelRate | null;

/** flow.ts の familyOf と同じ分け方（循環 import を避けて、ここに小さく持つ） */
function famOf(model: string): Family {
  const m = model.toLowerCase();
  if (m.includes("sonnet")) return "sonnet";
  if (m.includes("haiku")) return "haiku";
  if (m.includes("opus")) return "opus";
  if (m.includes("fable")) return "fable";
  return "other";
}

/**
 * 「構成を分けて得した分」の概算。
 * 全部を baseline のモデル（既定: Opus 5.5）だけでやった場合の費用と、実際の費用の差。
 * 実測の節約ではなく仮定に基づく目安（baseline のモデルなら同じトークン数で済む、と置いている）。
 * effort（考える量）はトークン数に出るだけで単価には無いので、ここでは扱えない。
 */

export interface Tok {
  in: number;
  out: number;
  cacheRead: number;
  cacheWrite: number;
}

export const zeroTok = (): Tok => ({ in: 0, out: 0, cacheRead: 0, cacheWrite: 0 });

export function addTok(a: Tok, b: Partial<Tok>): void {
  a.in += b.in || 0;
  a.out += b.out || 0;
  a.cacheRead += b.cacheRead || 0;
  a.cacheWrite += b.cacheWrite || 0;
}

export function totalTok(t: Tok): number {
  return t.in + t.out + t.cacheRead + t.cacheWrite;
}

/**
 * model: ログの model 名。
 * advisor: 相談役（advisor tool・opus-advisor サブエージェント）の分。全部 baseline でやるなら要らない作業なので、
 *          baseline 側には入れず、実費にだけ入れる（＝相談役を呼ぶほど節約は減る）。
 */
export interface UsageRow {
  model: string;
  tok: Tok;
  advisor?: boolean;
}

export function costOf(t: Tok, r: ModelRate): number {
  return (t.in * r.in + t.out * r.out + t.cacheRead * r.cacheRead + t.cacheWrite * r.cacheWrite) / 1e6;
}

export type PartKey = Family | "advisor";

export interface SavingsPart {
  family: PartKey;
  tokens: number;
  /** その分を baseline のモデルでやった場合の費用 */
  baselineUsd: number;
  actualUsd: number;
}

export interface Savings {
  baselineModel: string;
  baselineUsd: number;
  actualUsd: number;
  /** baselineUsd - actualUsd。マイナスなら、相談役などで baseline より高くついている */
  savedUsd: number;
  /** savedUsd / baselineUsd（0〜1）。baselineUsd が 0 なら 0 */
  savedRatio: number;
  parts: SavingsPart[];
  /** 単価表に無くて数えられなかった行の数 */
  unpriced: number;
}

/** baseline の単価が引けなければ null（呼ぶ側は「単価表を確認」と出す）。 */
export function computeSavings(rows: UsageRow[], rateOf: RateOf, baselineModel: string): Savings | null {
  const base = rateOf(baselineModel);
  if (!base) return null;
  const parts = new Map<PartKey, SavingsPart>();
  let baselineUsd = 0;
  let actualUsd = 0;
  let unpriced = 0;
  for (const row of rows) {
    const toks = totalTok(row.tok);
    if (toks <= 0) continue;
    const r = rateOf(row.model);
    if (!r) {
      unpriced++;
      continue;
    }
    const actual = costOf(row.tok, r);
    const baseline = row.advisor ? 0 : costOf(row.tok, base);
    baselineUsd += baseline;
    actualUsd += actual;
    const key: PartKey = row.advisor ? "advisor" : famOf(row.model);
    const p = parts.get(key) || { family: key, tokens: 0, baselineUsd: 0, actualUsd: 0 };
    p.tokens += toks;
    p.baselineUsd += baseline;
    p.actualUsd += actual;
    parts.set(key, p);
  }
  const savedUsd = baselineUsd - actualUsd;
  return {
    baselineModel,
    baselineUsd,
    actualUsd,
    savedUsd,
    savedRatio: baselineUsd > 0 ? savedUsd / baselineUsd : 0,
    parts: [...parts.values()].sort((a, b) => b.baselineUsd - b.actualUsd - (a.baselineUsd - a.actualUsd)),
    unpriced,
  };
}

/** セッション単位の行を作る。メイン・サブエージェント・相談役（advisor tool と opus-advisor）を1つの表にまとめる。 */
export function sessionRows(
  usage: Map<string, Tok>,
  subs: Array<{ advisor: boolean; model: string | null; tokens: Tok }>,
  advisorCalls: Array<{ model: string; inputTokens: number; outputTokens: number }>
): UsageRow[] {
  const rows: UsageRow[] = [];
  for (const [model, tok] of usage) rows.push({ model, tok });
  for (const s of subs) if (s.model) rows.push({ model: s.model, tok: s.tokens, advisor: s.advisor });
  for (const c of advisorCalls) if (c.model) rows.push({ model: c.model, tok: { in: c.inputTokens, out: c.outputTokens, cacheRead: 0, cacheWrite: 0 }, advisor: true });
  return rows;
}
