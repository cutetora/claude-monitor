import * as fs from "fs";
import * as path from "path";

import { resolveCodexDir } from "./codexplan";

/**
 * Codex セッションの「今なにをしているか」をライブで拾う。
 *
 * データ源: ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl
 *   CLI と VS Code 拡張（openai.chatgpt）は同じ ~/.codex を共有するので、
 *   拡張側で走っているセッションもここに追記される。ファイルは進行中も
 *   逐次追記されるため、末尾を読めば現在地が分かる。
 *
 * 実データで確認したイベント（2026-09-13 / codex 0.154.0）:
 *   event_msg/task_started    turn 開始。model_context_window もここ
 *   event_msg/task_complete   turn 終了。last_agent_message に最終回答
 *   event_msg/user_message    ユーザーの依頼
 *   event_msg/agent_message   Codex の発話（phase:"commentary" は途中経過）
 *   event_msg/web_search_end  検索クエリ
 *   response_item/custom_tool_call  ツール呼び出し
 *   event_msg/token_count     累計トークン
 *   session_meta              cwd など
 *
 * 状態判定: 最後の task_started より後に task_complete が無ければ実行中。
 *   落ちた場合も同じ見た目になるので、一定時間更新が無ければ stalled にする。
 */

export type CodexSessionStatus = "running" | "stalled" | "idle";

export interface CodexSessionInfo {
  id: string;
  /** セッション名（session_index.jsonl 由来。無ければ最初の依頼から作る） */
  name: string;
  cwd: string;
  /**
   * セッションを作った側（session_meta の originator）。
   * "codex_vscode" = VS Code 拡張が開いているセッション、"codex_exec" = CLI。
   * 拡張のセッションは CLI から resume できない（active writer 衝突）が、
   * `queue --thread` なら投げ込める＝拡張の画面にこちらの依頼を流せる。
   */
  originator: string;
  status: CodexSessionStatus;
  startedAt: number;
  lastAt: number;
  /** 直近のユーザー依頼 */
  lastUser: string;
  /** 直近の Codex 発話（途中経過 or 最終回答） */
  lastAgent: string;
  /** 直近のツール呼び出し／検索クエリ＝今やっていること */
  lastAction: string;
  turns: number;
  toolCalls: number;
  /** 累計トークン（そのセッションの total_token_usage の最新値） */
  tokens: { input: number; cachedInput: number; output: number; total: number };
  /** モデルの文脈窓（task_started 由来） */
  contextWindow: number | null;
}

/** 実行中とみなす最大の無更新時間。 */
const STALL_MS = 5 * 60 * 1000;

interface Totals {
  input_tokens?: number;
  cached_input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
}

/** session_index.jsonl から id→名前 を引く。 */
function loadNames(codexDir: string): Map<string, string> {
  const out = new Map<string, string>();
  try {
    const txt = fs.readFileSync(path.join(codexDir, "session_index.jsonl"), "utf8");
    for (const line of txt.split("\n")) {
      if (!line.trim()) continue;
      try {
        const o = JSON.parse(line) as { id?: string; thread_name?: string };
        if (o.id && o.thread_name) out.set(o.id, o.thread_name);
      } catch {
        /* 壊れた行は捨てる */
      }
    }
  } catch {
    /* 無くても名前が空になるだけ */
  }
  return out;
}

/** 直近 windowMs に更新された rollout を新しい順に列挙する。 */
function recentRollouts(codexDir: string, fromMs: number, limit: number): string[] {
  const root = path.join(codexDir, "sessions");
  const found: Array<{ file: string; mtime: number }> = [];

  const walk = (dir: string, depth: number) => {
    if (depth > 3) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        walk(full, depth + 1);
      } else if (e.isFile() && e.name.startsWith("rollout-") && e.name.endsWith(".jsonl")) {
        try {
          const m = fs.statSync(full).mtimeMs;
          if (m >= fromMs) found.push({ file: full, mtime: m });
        } catch {
          /* ignore */
        }
      }
    }
  };
  walk(root, 0);

  // アーカイブも見る（拡張から閉じたセッションが移ることがある）
  const archived = path.join(codexDir, "archived_sessions");
  try {
    for (const f of fs.readdirSync(archived, { withFileTypes: true })) {
      if (!f.isFile() || !f.name.endsWith(".jsonl")) continue;
      const full = path.join(archived, f.name);
      const m = fs.statSync(full).mtimeMs;
      if (m >= fromMs) found.push({ file: full, mtime: m });
    }
  } catch {
    /* 無いのが正常 */
  }

  found.sort((a, b) => b.mtime - a.mtime);
  return found.slice(0, limit).map((x) => x.file);
}

/** テキストを1行に畳んで頭を取る。 */
function brief(s: string, n = 160): string {
  return s.replace(/\s+/g, " ").trim().slice(0, n);
}

function parseSession(file: string, names: Map<string, string>, nowMs: number): CodexSessionInfo | null {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }

  let id = "";
  let cwd = "";
  let originator = "";
  let startedAt = 0;
  let lastAt = 0;
  let lastUser = "";
  let lastAgent = "";
  let lastAction = "";
  let turns = 0;
  let toolCalls = 0;
  let contextWindow: number | null = null;
  let startedTurn: string | null = null;
  let completedTurn: string | null = null;
  const tokens = { input: 0, cachedInput: 0, output: 0, total: 0 };

  for (const raw of text.split("\n")) {
    if (!raw) continue;
    let o: { timestamp?: string; type?: string; payload?: Record<string, unknown> };
    try {
      o = JSON.parse(raw);
    } catch {
      continue;
    }
    const t = o.timestamp ? Date.parse(o.timestamp) : NaN;
    if (!Number.isNaN(t)) {
      if (startedAt === 0 || t < startedAt) startedAt = t;
      if (t > lastAt) lastAt = t;
    }
    const p = o.payload;
    if (!p) continue;

    if (o.type === "session_meta") {
      if (typeof p.session_id === "string") id = p.session_id;
      if (typeof p.cwd === "string") cwd = p.cwd;
      if (typeof p.originator === "string") originator = p.originator;
      continue;
    }
    if (o.type === "response_item" && p.type === "custom_tool_call") {
      toolCalls++;
      const n = typeof p.name === "string" ? p.name : "tool";
      lastAction = n;
      continue;
    }
    if (o.type !== "event_msg") continue;

    switch (p.type) {
      case "task_started":
        turns++;
        if (typeof p.turn_id === "string") startedTurn = p.turn_id;
        if (typeof p.model_context_window === "number") contextWindow = p.model_context_window;
        break;
      case "task_complete":
        if (typeof p.turn_id === "string") completedTurn = p.turn_id;
        if (typeof p.last_agent_message === "string" && p.last_agent_message.trim()) {
          lastAgent = brief(p.last_agent_message, 300);
        }
        break;
      case "user_message":
        if (typeof p.message === "string" && p.message.trim()) lastUser = brief(p.message);
        break;
      case "agent_message":
        // 途中経過(commentary)も最終回答も、直近のものを「今言っていること」として出す
        if (typeof p.message === "string" && p.message.trim()) lastAgent = brief(p.message, 300);
        break;
      case "web_search_end":
        if (typeof p.query === "string" && p.query.trim()) lastAction = `検索: ${brief(p.query, 60)}`;
        break;
      case "token_count": {
        const info = p.info as { total_token_usage?: Totals } | undefined;
        const tt = info?.total_token_usage;
        if (tt) {
          tokens.input = tt.input_tokens || 0;
          tokens.cachedInput = tt.cached_input_tokens || 0;
          tokens.output = tt.output_tokens || 0;
          tokens.total = tt.total_tokens || 0;
        }
        break;
      }
    }
  }

  if (startedAt === 0) return null;
  if (!id) id = path.basename(file).replace(/^rollout-.*?-/, "").replace(/\.jsonl$/, "");

  const busy = !!startedTurn && startedTurn !== completedTurn;
  const status: CodexSessionStatus = !busy
    ? "idle"
    : nowMs - lastAt > STALL_MS
    ? "stalled"
    : "running";

  return {
    id,
    name: names.get(id) || (lastUser ? brief(lastUser, 40) : "(無題)"),
    cwd,
    originator,
    status,
    startedAt,
    lastAt,
    lastUser,
    lastAgent,
    lastAction,
    turns,
    toolCalls,
    tokens,
    contextWindow,
  };
}

export interface CollectCodexSessionsOptions {
  /** 何時間前までを対象にするか（既定12h） */
  windowHours?: number;
  /** 返す最大件数（既定5） */
  limit?: number;
}

/** 直近の Codex セッションを新しい順に返す。実行中が先頭に来る。 */
export function collectCodexSessions(
  codexDir = resolveCodexDir(),
  opts: CollectCodexSessionsOptions = {}
): CodexSessionInfo[] {
  const now = Date.now();
  const from = now - (opts.windowHours ?? 12) * 3600 * 1000;
  const limit = opts.limit ?? 5;
  const names = loadNames(codexDir);

  const out: CodexSessionInfo[] = [];
  // 走査本数は limit の倍を上限にする（古いものを読んでも表示しないので無駄）
  for (const f of recentRollouts(codexDir, from, limit * 2)) {
    const s = parseSession(f, names, now);
    if (s) out.push(s);
  }
  // 実行中を先に、その中では新しい順
  out.sort((a, b) => {
    const ra = a.status === "running" ? 0 : 1;
    const rb = b.status === "running" ? 0 : 1;
    return ra !== rb ? ra - rb : b.lastAt - a.lastAt;
  });
  return out.slice(0, limit);
}
