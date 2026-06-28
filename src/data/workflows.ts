import * as fs from "fs";
import * as path from "path";

/**
 * ワークフロー情報の集計。
 *
 * データ源（実地調査で確認済み・最良の一次情報）:
 *   ~/.claude/projects/<proj>/<session>/workflows/wf_*.json
 *     1ワークフロー1ファイルの記録。人間可読な名前・要約・状態・規模を含む:
 *       workflowName  例 "rp-refusal-isolation"  ← タイルに出す識別名
 *       summary       例 "/rp が露骨指示を拒否する原因を切り分ける"
 *       status        "running" | "completed" | "failed" | "killed"
 *       agentCount, durationMs, totalTokens, totalToolCalls, defaultModel
 *       timestamp(ISO) / startTime(ms)
 *       phases: [{title, detail}]
 *       workflowProgress: [{type:"workflow_agent", state:"done"|"running"|...}]
 *
 * 注意: 同じ <session> 配下に subagents/workflows/<wf_id>/journal.jsonl もあるが、
 *       そちらは「ディレクトリ」。ここで読むのは workflows 直下の .json ファイル。
 */

export type WorkflowStatus =
  | "running"
  | "completed"
  | "failed"
  | "killed"
  | "unknown";

export interface WorkflowInfo {
  id: string; // runId (wf_xxxx)
  name: string; // workflowName（無ければ id）
  summary: string;
  projectDir: string;
  status: WorkflowStatus;
  isRunning: boolean;
  agentCount: number;
  finished: number;
  total: number;
  percent: number;
  durationMs: number;
  totalTokens: number;
  totalToolCalls: number;
  model: string;
  phases: { title: string; detail?: string }[];
  timeMs: number; // 並び替え用（完了/更新時刻）
}

interface RawWorkflow {
  runId?: string;
  workflowName?: string;
  summary?: string;
  status?: string;
  agentCount?: number;
  durationMs?: number;
  totalTokens?: number;
  totalToolCalls?: number;
  defaultModel?: string;
  timestamp?: string;
  startTime?: number;
  phases?: { title: string; detail?: string }[];
  workflowProgress?: Array<{ type?: string; state?: string }>;
}

function normStatus(s: string | undefined): WorkflowStatus {
  switch (s) {
    case "running":
    case "completed":
    case "failed":
    case "killed":
      return s;
    default:
      return "unknown";
  }
}

function parseTimeMs(d: RawWorkflow, fallbackMtime: number): number {
  if (typeof d.timestamp === "string") {
    const t = Date.parse(d.timestamp);
    if (!Number.isNaN(t)) return t;
  }
  if (typeof d.startTime === "number") return d.startTime;
  return fallbackMtime;
}

function readWorkflowFile(file: string): WorkflowInfo | null {
  let raw: RawWorkflow;
  let mtimeMs = 0;
  try {
    mtimeMs = fs.statSync(file).mtimeMs;
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }

  const id = raw.runId || path.basename(file).replace(/\.json$/, "");
  const status = normStatus(raw.status);
  const isRunning = status === "running";

  // 進捗: workflowProgress の workflow_agent エントリから done 数を数える
  let total = raw.agentCount ?? 0;
  let finished = 0;
  const prog = raw.workflowProgress;
  if (Array.isArray(prog)) {
    const agents = prog.filter((p) => p.type === "workflow_agent");
    if (agents.length > 0) total = agents.length;
    finished = agents.filter((p) => p.state === "done").length;
  }
  if (!isRunning && status !== "unknown") {
    // 完了系は 100% 扱い（agentCount=0 の failed は 0/0）
    finished = total;
  }
  const percent =
    total > 0 ? Math.round((finished / total) * 100) : isRunning ? 0 : 100;

  // path: projects/<proj>/<session>/workflows/<file>.json
  const parts = file.split(path.sep);
  const wfIdx = parts.lastIndexOf("workflows");
  const projectDir = wfIdx >= 2 ? parts[wfIdx - 2] : "";

  return {
    id,
    name: raw.workflowName || id,
    summary: raw.summary || "",
    projectDir,
    status,
    isRunning,
    agentCount: raw.agentCount ?? total,
    finished,
    total,
    percent,
    durationMs: raw.durationMs ?? 0,
    totalTokens: raw.totalTokens ?? 0,
    totalToolCalls: raw.totalToolCalls ?? 0,
    model: raw.defaultModel || "",
    phases: Array.isArray(raw.phases) ? raw.phases : [],
    timeMs: parseTimeMs(raw, mtimeMs),
  };
}

/** projects ルート配下の全 workflows/wf_*.json を集計する。 */
export function collectWorkflows(claudeDir: string): WorkflowInfo[] {
  const projectsRoot = path.join(claudeDir, "projects");
  const files: string[] = [];

  function walk(dir: string, depth: number) {
    if (depth > 7) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const full = path.join(dir, e.name);
      if (e.name === "workflows") {
        // workflows 直下の *.json ファイルのみ（subagents/workflows は dir なので除外される）
        let inner: fs.Dirent[] = [];
        try {
          inner = fs.readdirSync(full, { withFileTypes: true });
        } catch {
          /* ignore */
        }
        for (const f of inner) {
          if (f.isFile() && f.name.endsWith(".json")) {
            files.push(path.join(full, f.name));
          }
        }
      } else {
        walk(full, depth + 1);
      }
    }
  }

  walk(projectsRoot, 0);

  const infos = files
    .map(readWorkflowFile)
    .filter((w): w is WorkflowInfo => w !== null);

  // 新しい順
  infos.sort((a, b) => b.timeMs - a.timeMs);
  return infos;
}
