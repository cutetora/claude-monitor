/**
 * MCP プローブ結果の状態遷移分類。vscode 非依存の純関数。
 * "ok以外→ok" を復帰(up)、"ok→ok以外" をダウン(down)、それ以外(初出・同値・
 * fail↔timeout など)を none とする。
 */
export type Transition = "up" | "down" | "none";

export function classifyTransition(prev: string | undefined, next: string): Transition {
  if (prev === undefined || prev === next) return "none";
  if (next === "ok" && prev !== "ok") return "up";
  if (prev === "ok" && next !== "ok") return "down";
  return "none";
}
