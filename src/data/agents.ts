import * as fs from "fs";
import * as path from "path";

/**
 * サブエージェント（Agent ツールで起動した子タスク）の一覧と進捗。
 *
 * データ源（実地調査で確定）:
 *   単発エージェント
 *     ~/.claude/projects/<proj>/<session>/subagents/agent-<id>.jsonl       会話ログ
 *     ~/.claude/projects/<proj>/<session>/subagents/agent-<id>.meta.json   {agentType, description, toolUseId, spawnDepth}
 *   ワークフロー配下のエージェント
 *     ~/.claude/projects/<proj>/<session>/subagents/workflows/<wfId>/agent-<id>.jsonl
 *
 * 完了判定:
 *   meta.json の toolUseId に対する tool_result が親セッション
 *   (~/.claude/projects/<proj>/<session>.jsonl) に現れたら完了。これが権威。
 *   親に無い場合は実行中だが、落ちた場合も同じ見た目になるので、
 *   一定時間 更新が無いものは "stalled"（停止？）として分けて出す。
 */

export type AgentStatus = "running" | "stalled" | "done";

export interface AgentInfo {
  id: string; // agent-xxxx
  project: string; // プロジェクトディレクトリ名
  session: string; // 親セッションID
  workflowId: string | null; // ワークフロー配下ならその runId
  agentType: string; // "general-purpose" / "Explore" など
  description: string; // 起動時の短い説明（meta.json 由来。無いことがある）
  /**
   * 表示に使う名前。description があればそれ、無ければ最初のプロンプトから推定する。
   * ワークフロー配下のエージェントは meta.json が {agentType:"workflow-subagent"} だけで
   * description を持たないため、推定が無いと全部同じ名前に見えてしまう。
   */
  label: string;
  /** label が推定由来か（UI で控えめに出すため） */
  labelDerived: boolean;
  model: string | null;
  effort: string | null;
  status: AgentStatus;
  startedAt: number;
  lastAt: number;
  durationMs: number;
  turns: number; // アシスタント応答の回数
  toolCalls: number;
  toolNames: string[]; // 使ったツール（多い順・上位）
  lastTool: string | null; // 直近に呼んだツール＝今やっていること
  lastText: string; // 直近のアシスタントテキスト（進捗の手がかり）
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; effective: number };
}

/** 実行中とみなす最大の無更新時間。これを超えたら stalled 扱い。 */
const STALL_MS = 10 * 60 * 1000;

interface Meta {
  agentType?: string;
  description?: string;
  toolUseId?: string;
  spawnDepth?: number;
}

interface RawUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
}

/** 親セッションから「結果が返ったツール呼び出しID」を集める。mtime でキャッシュする。 */
class ResultIndex {
  private cache = new Map<string, { mtime: number; ids: Set<string> }>();

  /** 親セッションに tool_result が入っている tool_use_id の集合。 */
  get(sessionFile: string): Set<string> {
    let mtime = 0;
    try {
      mtime = fs.statSync(sessionFile).mtimeMs;
    } catch {
      return new Set();
    }
    const hit = this.cache.get(sessionFile);
    if (hit && hit.mtime === mtime) return hit.ids;

    const ids = new Set<string>();
    try {
      const txt = fs.readFileSync(sessionFile, "utf8");
      // 行ごとに JSON.parse すると数MBで重いので、必要な部分だけ正規表現で拾う
      const re = /"tool_use_id"\s*:\s*"([^"]+)"/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(txt))) ids.add(m[1]);
    } catch {
      /* 読めなければ空（＝全部 running 判定になるが stalled で救う） */
    }
    this.cache.set(sessionFile, { mtime, ids });
    return ids;
  }
}

const resultIndex = new ResultIndex();

function readMeta(jsonlPath: string): Meta {
  try {
    let txt = fs.readFileSync(jsonlPath.replace(/\.jsonl$/, ".meta.json"), "utf8");
    if (txt.charCodeAt(0) === 0xfeff) txt = txt.slice(1);
    return JSON.parse(txt);
  } catch {
    return {};
  }
}

/**
 * 最初のプロンプトから表示名を推定する。
 *
 * ワークフローで並列に投げるエージェントは、前置き（前提・参照ファイル）が全員同じで、
 * 役割の指定だけが末尾で違う、という形になりやすい。そこで
 *   1) 「あなたは〜」「You are 〜」のような役割行を最優先で拾う
 *   2) 無ければ最後の非空行（＝具体的な指示であることが多い）
 * の順で選ぶ。先頭行を使うと全員同じ名前になってしまうので使わない。
 */
export function deriveLabel(prompt: string): string {
  const lines = prompt
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return "";
  const role = lines.find((l) => /^(あなたは|君は|You are|Role\s*[:：]|役割\s*[:：])/i.test(l));
  const pick = role || lines[lines.length - 1];
  return pick.replace(/\s+/g, " ").slice(0, 60);
}

/** メッセージ content（文字列 or ブロック配列）からテキストだけ取り出す。 */
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const b of content as Array<Record<string, unknown>>) {
    if (b && b.type === "text" && typeof b.text === "string") parts.push(b.text);
  }
  return parts.join("\n");
}

/** 1本のエージェントログを読んで進捗を作る。 */
function parseAgent(
  file: string,
  project: string,
  session: string,
  workflowId: string | null,
  doneIds: Set<string>,
  nowMs: number
): AgentInfo | null {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  const meta = readMeta(file);
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, effective: 0 };
  const toolCount = new Map<string, number>();
  let turns = 0;
  let toolCalls = 0;
  let lastTool: string | null = null;
  let lastText = "";
  let model: string | null = null;
  let effort: string | null = null;
  let startedAt = 0;
  let lastAt = 0;
  let firstPrompt = "";

  for (const raw of text.split("\n")) {
    if (!raw) continue;
    let o: {
      type?: string;
      timestamp?: string;
      effort?: string;
      message?: { model?: string; usage?: RawUsage; content?: unknown };
    };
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
    const m = o.message;
    if (!m) continue;
    if (typeof o.effort === "string") effort = o.effort;
    const u = m.usage;
    if (u) {
      tokens.input += u.input_tokens || 0;
      tokens.output += u.output_tokens || 0;
      tokens.cacheRead += u.cache_read_input_tokens || 0;
      tokens.cacheWrite += u.cache_creation_input_tokens || 0;
      if (typeof m.model === "string") model = m.model;
    }
    if (o.type === "assistant") turns++;
    // 最初のユーザーメッセージ＝起動プロンプト。表示名の推定に使う。
    else if (o.type === "user" && !firstPrompt) firstPrompt = textOf(m.content);
    if (Array.isArray(m.content)) {
      for (const b of m.content as Array<Record<string, unknown>>) {
        if (!b || typeof b !== "object") continue;
        if (b.type === "tool_use" && typeof b.name === "string") {
          toolCalls++;
          lastTool = b.name;
          toolCount.set(b.name, (toolCount.get(b.name) || 0) + 1);
        } else if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
          lastText = b.text.trim();
        }
      }
    }
  }
  if (startedAt === 0) return null;

  tokens.effective = tokens.input + tokens.output + tokens.cacheWrite;

  const finished = !!meta.toolUseId && doneIds.has(meta.toolUseId);
  const status: AgentStatus = finished
    ? "done"
    : nowMs - lastAt > STALL_MS
    ? "stalled"
    : "running";

  const derived = meta.description ? "" : deriveLabel(firstPrompt);

  const toolNames = [...toolCount.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([n, c]) => (c > 1 ? `${n}×${c}` : n));

  return {
    id: path.basename(file).replace(/\.jsonl$/, ""),
    project,
    session,
    workflowId,
    agentType: meta.agentType || "unknown",
    description: meta.description || "",
    label: meta.description || derived || meta.agentType || "unknown",
    labelDerived: !meta.description && !!derived,
    model,
    effort,
    status,
    startedAt,
    lastAt,
    durationMs: Math.max(0, lastAt - startedAt),
    turns,
    toolCalls,
    toolNames,
    lastTool,
    // 進捗として見せるのは頭だけで十分（全文は重い）
    lastText: lastText.replace(/\s+/g, " ").slice(0, 300),
    tokens,
  };
}

export interface CollectAgentsOptions {
  /** 何時間前までのエージェントを拾うか（既定24h） */
  windowHours?: number;
  /** 返す最大件数（既定30） */
  limit?: number;
}

/**
 * 直近のサブエージェントを新しい順に返す。
 * 親セッションが数MBあるので、subagents ディレクトリを持つセッションだけを対象にし、
 * 親の走査結果は mtime でキャッシュする。
 */
export function collectAgents(claudeDir: string, opts: CollectAgentsOptions = {}): AgentInfo[] {
  const windowMs = (opts.windowHours ?? 24) * 3600 * 1000;
  const limit = opts.limit ?? 30;
  const now = Date.now();
  const from = now - windowMs;
  const projectsRoot = path.join(claudeDir, "projects");

  let projDirs: fs.Dirent[] = [];
  try {
    projDirs = fs.readdirSync(projectsRoot, { withFileTypes: true });
  } catch {
    return [];
  }

  const out: AgentInfo[] = [];

  for (const p of projDirs) {
    if (!p.isDirectory()) continue;
    const pdir = path.join(projectsRoot, p.name);
    let sessions: fs.Dirent[] = [];
    try {
      sessions = fs.readdirSync(pdir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const s of sessions) {
      if (!s.isDirectory()) continue;
      const subRoot = path.join(pdir, s.name, "subagents");
      let entries: fs.Dirent[] = [];
      try {
        entries = fs.readdirSync(subRoot, { withFileTypes: true });
      } catch {
        continue; // subagents が無いセッションは飛ばす
      }

      // 対象ファイルを先に絞ってから親セッションを読む（重い処理を無駄打ちしない）
      const targets: Array<{ file: string; wf: string | null }> = [];
      for (const e of entries) {
        if (e.isFile() && /^agent-.*\.jsonl$/.test(e.name)) {
          const f = path.join(subRoot, e.name);
          try {
            if (fs.statSync(f).mtimeMs >= from) targets.push({ file: f, wf: null });
          } catch {
            /* ignore */
          }
        } else if (e.isDirectory() && e.name === "workflows") {
          const wfRoot = path.join(subRoot, "workflows");
          let runs: fs.Dirent[] = [];
          try {
            runs = fs.readdirSync(wfRoot, { withFileTypes: true });
          } catch {
            continue;
          }
          for (const r of runs) {
            if (!r.isDirectory()) continue;
            let files: fs.Dirent[] = [];
            try {
              files = fs.readdirSync(path.join(wfRoot, r.name), { withFileTypes: true });
            } catch {
              continue;
            }
            for (const f of files) {
              if (!f.isFile() || !/^agent-.*\.jsonl$/.test(f.name)) continue;
              const full = path.join(wfRoot, r.name, f.name);
              try {
                if (fs.statSync(full).mtimeMs >= from) targets.push({ file: full, wf: r.name });
              } catch {
                /* ignore */
              }
            }
          }
        }
      }
      if (targets.length === 0) continue;

      const doneIds = resultIndex.get(path.join(pdir, `${s.name}.jsonl`));
      for (const t of targets) {
        const info = parseAgent(t.file, p.name, s.name, t.wf, doneIds, now);
        if (info) out.push(info);
      }
    }
  }

  out.sort((a, b) => b.lastAt - a.lastAt);
  return out.slice(0, limit);
}
