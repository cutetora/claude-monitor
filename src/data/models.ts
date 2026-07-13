/**
 * モデルの文脈窓(コンテキスト上限)の推定。vscode 非依存の純関数。
 *
 * モデル名だけでは 1M モード(Opusのbeta等)か標準200kかを確実に判別できないため、
 *   ① 実際に観測した文脈サイズが20万を超えていれば 1M 確定
 *   ② モデル名に "1m" / "[1m]" 表記があれば 1M
 *   ③ それ以外は標準の 20万
 * とする。①があるので、1Mモードでも文脈が育てば自動で上限が補正される。
 */
export const CTX_DEFAULT = 200_000;
export const CTX_ONE_M = 1_000_000;

export function autoContextWindow(model: string | undefined, observedTokens: number): number {
  if (observedTokens > CTX_DEFAULT) return CTX_ONE_M;
  if (model && /1m|\[1m\]/i.test(model)) return CTX_ONE_M;
  return CTX_DEFAULT;
}
