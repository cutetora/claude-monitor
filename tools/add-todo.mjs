#!/usr/bin/env node
// Claude（開発中のアシスタント）が「TODOに追加して」と言われたら実行する追記ツール。
// Claude Monitor 拡張と同じグローバルファイル ~/.claude/claude-monitor-todos.json に
// 追記するので、拡張のサイドバーにそのまま現れる（プロジェクト別グループに入る）。
//
// 使い方:
//   node add-todo.mjs "タイトル" \
//     [--project <cwdパス>] [--detail "詳細"] \
//     [--due YYYY-MM-DD] [--priority high|med|low|none] \
//     [--importance high|med|low|none]
//   --project 省略時は process.cwd()（その時いるプロジェクト）を使う。
//   一覧表示: node add-todo.mjs --list
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const FILE = path.join(os.homedir(), ".claude", "claude-monitor-todos.json");
const PRI = ["high", "med", "low", "none"];

function load() {
  try {
    const d = JSON.parse(fs.readFileSync(FILE, "utf8"));
    if (Array.isArray(d.todos)) return d.todos;
  } catch {}
  return [];
}
function save(todos) {
  fs.writeFileSync(FILE, JSON.stringify({ version: 1, todos }, null, 2), "utf8");
}
function pri(v) {
  return PRI.includes(v) ? v : "none";
}

const argv = process.argv.slice(2);
const BOOL = new Set(["list"]); // 値を取らないフラグ
const opt = { _: [] };
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith("--")) {
    const k = a.slice(2);
    opt[k] = BOOL.has(k) ? true : argv[++i];
  } else opt._.push(a);
}

const todos = load();

if (opt.list || opt._[0] === "list") {
  for (const t of todos) {
    console.log(
      `${t.done ? "[x]" : "[ ]"} (${path.basename(String(t.project || "-"))}) ` +
        `${t.title}  pri=${t.priority} imp=${t.importance || "none"}${t.due ? " due=" + t.due : ""}`
    );
  }
  process.exit(0);
}

const title = (opt._[0] || "").trim();
if (!title) {
  console.error('タイトルが必要: node add-todo.mjs "やること" [--project ...]');
  process.exit(1);
}

const project = opt.project || process.cwd();
const orders = todos.filter((t) => t.project === project).map((t) => t.order || 0);
const nextOrder = orders.length ? Math.max(...orders) + 1 : 0;

const todo = {
  id: Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
  project,
  title,
  detail: opt.detail || "",
  done: false,
  priority: pri(opt.priority),
  importance: pri(opt.importance),
  due: opt.due || null,
  order: nextOrder,
  createdMs: Date.now(),
};
todos.push(todo);
save(todos);
console.log(`追加: "${title}"  → ${project}  (pri=${todo.priority} imp=${todo.importance}${todo.due ? " due=" + todo.due : ""})`);
