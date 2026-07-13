/**
 * プロジェクト横断（フラット）ビューの並び順。vscode 非依存の純関数。
 *
 * 規則（設計 §4）:
 *   - 採点済み(score あり)を先、未採点(score なし)を末尾。
 *   - 採点済みは score 昇順（1=最優先）。
 *   - 同 score / 未採点どうしのタイブレーク: 期日昇順(超過が先・期日無しは最後)
 *     → priority ランク(high>med>low>none) → createdMs 昇順。
 */

export interface SortableTodo {
  id: string;
  score?: number;
  due?: string | null;
  priority: string;
  importance?: string; // 同着タイブレークに使う（high/med/low/none）
  createdMs: number;
}

const PRI_RANK: Record<string, number> = { high: 3, med: 2, low: 1, none: 0 };
const rank = (v: string | undefined) => PRI_RANK[v || "none"] || 0;

function dueMs(due: string | null | undefined): number {
  if (!due) return Number.POSITIVE_INFINITY; // 期日無しは最後
  const t = Date.parse(due);
  return Number.isNaN(t) ? Number.POSITIVE_INFINITY : t;
}

/**
 * 緊急度タイブレーク: 期日昇順 → priority高い順 → importance高い順 → 作成古い順。
 * ※設計メモの「同着規則」の 手間/依存 はデータモデルに無いので、拡張側では
 *   importance と createdMs(先入れ先出し=塩漬け防止) で近似する。手間/依存の
 *   加味は内容を読める相談スキル側が担当する。
 */
function urgencyCmp(a: SortableTodo, b: SortableTodo): number {
  const ad = dueMs(a.due);
  const bd = dueMs(b.due);
  if (ad !== bd) return ad - bd;
  const pr = rank(b.priority) - rank(a.priority);
  if (pr !== 0) return pr;
  const im = rank(b.importance) - rank(a.importance);
  if (im !== 0) return im;
  return a.createdMs - b.createdMs;
}

export function flatCompare(a: SortableTodo, b: SortableTodo): number {
  const aS = typeof a.score === "number";
  const bS = typeof b.score === "number";
  if (aS !== bS) return aS ? -1 : 1; // 採点済みが先
  if (aS && bS && a.score !== b.score) return (a.score as number) - (b.score as number); // score 昇順
  return urgencyCmp(a, b); // 同 score / 未採点どうし
}

/** 横断ビューの並び順に整列した配列を返す（非破壊）。 */
export function flatOrder<T extends SortableTodo>(todos: T[]): T[] {
  return todos.slice().sort(flatCompare);
}

/** 並び順の id 配列（webview へ渡す用）。 */
export function flatOrderIds(todos: SortableTodo[]): string[] {
  return flatOrder(todos).map((t) => t.id);
}
