import type { SessionState } from "./flow";

/**
 * 続きメモ。会話ログに残っている事実だけを集める（Claude に要約させない＝枠を使わない・手がかりを落とさない）。
 * 「ユーザーが決めたこと」を自動で判定する方法は無いので、直近の依頼の原文をそのまま載せる。
 */
export interface HandoffMeta {
  sessionId: string | null;
  cwd: string | null;
  branch: string | null;
  createdAt: number;
  reason: string;
}

export function buildHandoff(st: SessionState, meta: HandoffMeta): string {
  const L: string[] = [];
  L.push("# 続きメモ（機械的に作成。要約ではなく、会話ログの事実を並べたもの）");
  L.push("");
  L.push(`- 作成: ${new Date(meta.createdAt).toLocaleString("ja-JP")}`);
  L.push(`- 理由: ${meta.reason}`);
  L.push(`- 元の会話: ${meta.sessionId ?? "不明"}`);
  L.push(`- 作業フォルダ: ${meta.cwd ?? "不明"}`);
  L.push(`- ブランチ: ${meta.branch ?? "不明"}`);
  L.push("");
  L.push("## ユーザーの直近の依頼（原文・古い順）");
  if (st.prompts.length === 0) L.push("（取れなかった）");
  st.prompts.forEach((p, i) => L.push(`${i + 1}. ${p.replace(/\r?\n/g, "\n   ")}`));
  L.push("");
  L.push("## タスク一覧（最後の TodoWrite）");
  if (st.todos.length === 0) L.push("（無し）");
  for (const t of st.todos) L.push(`- [${t.status === "completed" ? "x" : t.status === "in_progress" ? "~" : " "}] ${t.content}`);
  L.push("");
  L.push("## 編集したファイル（新しい順）");
  if (st.edited.length === 0) L.push("（無し）");
  for (const f of st.edited.slice().reverse().slice(0, 20)) L.push(`- ${f}`);
  L.push("");
  L.push("## 直近に実行したコマンド（古い順）");
  if (st.commands.length === 0) L.push("（無し）");
  for (const c of st.commands) L.push(`- ${c}`);
  L.push("");
  L.push("## 最後の Claude の発言");
  L.push(st.lastText ? st.lastText : "（取れなかった）");
  L.push("");
  L.push("## 次にやること");
  const open = st.todos.filter((t) => t.status !== "completed");
  if (open.length) for (const t of open) L.push(`- ${t.content}`);
  else L.push("- 上の「直近の依頼」と「最後の Claude の発言」から、未完了の作業を確かめて続ける");
  L.push("");
  return L.join("\n");
}
