import * as fs from "fs";
import * as path from "path";

/**
 * 手入力式の TODO（完全ローカル・ネット送信ゼロ）。
 * 保存先: <claudeDir>/claude-monitor-todos.json
 * プロジェクト(cwdパス)ごとにグルーピングして表示する。
 */

export type Priority = "high" | "med" | "low" | "none";

export interface Todo {
  id: string;
  project: string; // cwd パス（所属プロジェクト）
  title: string;
  detail: string; // 展開で見える詳細メモ
  done: boolean;
  priority: Priority; // 優先度（着手順）
  importance: Priority; // 重要性（本質的な重み）
  due: string | null; // ISO日付(YYYY-MM-DD) or null
  order: number; // プロジェクト内の並び順
  createdMs: number;
  score?: number; // 本当の優先度 1–100（1=最優先）。未設定=未採点
  scoredAt?: number; // 採点時刻(ms)。相談の鮮度表示・任意
  doneAt?: number; // 完了(アーカイブ)にした時刻(ms)。未完了なら無し
}

interface TodoFile {
  version: number;
  todos: Todo[];
}

function filePath(claudeDir: string): string {
  return path.join(claudeDir, "claude-monitor-todos.json");
}

export function loadTodos(claudeDir: string): Todo[] {
  try {
    const raw = JSON.parse(fs.readFileSync(filePath(claudeDir), "utf8")) as TodoFile;
    if (Array.isArray(raw.todos)) return raw.todos.map(normalize);
  } catch {
    /* 無ければ空 */
  }
  return [];
}

function pri(v: unknown): Priority {
  return (["high", "med", "low", "none"] as Priority[]).includes(v as Priority)
    ? (v as Priority)
    : "none";
}

/** score を 1–100 の整数に丸める。範囲外/非数は undefined（未採点）。 */
export function clampScore(v: unknown): number | undefined {
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) return undefined;
  const i = Math.round(n);
  if (i < 1 || i > 100) return undefined;
  return i;
}

function normalize(t: Partial<Todo>): Todo {
  const out: Todo = {
    id: String(t.id || ""),
    project: String(t.project || ""),
    title: String(t.title || ""),
    detail: String(t.detail || ""),
    done: !!t.done,
    priority: pri(t.priority),
    importance: pri(t.importance),
    due: t.due ? String(t.due) : null,
    order: typeof t.order === "number" ? t.order : 0,
    createdMs: typeof t.createdMs === "number" ? t.createdMs : 0,
  };
  const s = clampScore(t.score);
  if (s !== undefined) {
    out.score = s;
    if (typeof t.scoredAt === "number") out.scoredAt = t.scoredAt;
  }
  if (out.done && typeof t.doneAt === "number") out.doneAt = t.doneAt;
  return out;
}

export function saveTodos(claudeDir: string, todos: Todo[]): void {
  const data: TodoFile = { version: 1, todos };
  fs.writeFileSync(filePath(claudeDir), JSON.stringify(data, null, 2), "utf8");
}

// ---- ミューテーション（呼び出し側で load → 変更 → save） ----

export function addTodo(
  todos: Todo[],
  project: string,
  title: string,
  nowMs: number,
  id: string
): Todo[] {
  const orders = todos.filter((t) => t.project === project).map((t) => t.order);
  const nextOrder = orders.length ? Math.max(...orders) + 1 : 0;
  todos.push({
    id,
    project,
    title: title.trim(),
    detail: "",
    done: false,
    priority: "none",
    importance: "none",
    due: null,
    order: nextOrder,
    createdMs: nowMs,
  });
  return todos;
}

export function patchTodo(
  todos: Todo[],
  id: string,
  patch: Partial<Todo>
): Todo[] {
  const t = todos.find((x) => x.id === id);
  if (!t) return todos;
  if (typeof patch.title === "string") t.title = patch.title;
  if (typeof patch.detail === "string") t.detail = patch.detail;
  if (typeof patch.done === "boolean") {
    t.done = patch.done;
    if (patch.done) {
      if (!t.doneAt) t.doneAt = Date.now(); // 完了時刻を記録
    } else {
      delete t.doneAt; // 未完了に戻したら消す
    }
  }
  if (patch.priority) t.priority = pri(patch.priority);
  if (patch.importance) t.importance = pri(patch.importance);
  if (patch.due !== undefined) t.due = patch.due ? String(patch.due) : null;
  if (patch.score !== undefined) {
    const s = clampScore(patch.score);
    if (s === undefined) {
      delete t.score; // null や範囲外 = 未採点に戻す
      delete t.scoredAt;
    } else {
      t.score = s;
      t.scoredAt = typeof patch.scoredAt === "number" ? patch.scoredAt : Date.now();
    }
  }
  return todos;
}

export function deleteTodo(todos: Todo[], id: string): Todo[] {
  return todos.filter((t) => t.id !== id);
}

/**
 * ドラッグ&ドロップ用: 指定プロジェクトの並びを orderedIds の順に再設定する。
 * 別グループからドロップされた TODO は project を付け替えて取り込む。
 */
export function reorderTodos(
  todos: Todo[],
  project: string,
  orderedIds: string[]
): Todo[] {
  orderedIds.forEach((id, i) => {
    const t = todos.find((x) => x.id === id);
    if (t) {
      t.project = project;
      t.order = i;
    }
  });
  return todos;
}

/** 同一プロジェクト内で上下に並べ替え（dir = -1 上 / +1 下）。 */
export function moveTodo(todos: Todo[], id: string, dir: number): Todo[] {
  const t = todos.find((x) => x.id === id);
  if (!t) return todos;
  const group = todos
    .filter((x) => x.project === t.project)
    .sort((a, b) => a.order - b.order);
  const idx = group.findIndex((x) => x.id === id);
  const swapIdx = idx + (dir < 0 ? -1 : 1);
  if (swapIdx < 0 || swapIdx >= group.length) return todos;
  const a = group[idx];
  const b = group[swapIdx];
  const tmp = a.order;
  a.order = b.order;
  b.order = tmp;
  return todos;
}
