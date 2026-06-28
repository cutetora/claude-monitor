import * as fs from "fs";
import * as path from "path";

/**
 * ワークフロー情報の集計。2つのデータ源を併用する（実地調査で確定）:
 *
 *  A) 完了/失敗/中断（終了済み）= 権威ファイル
 *     ~/.claude/projects/<proj>/<session>/workflows/wf_<id>.json
 *     workflowName / summary / status(completed|failed|killed) / agentCount /
 *     durationMs / totalTokens / totalToolCalls / defaultModel / phases / timestamp
 *     ※このファイルは「終了時にのみ」書かれる。実行中は存在しない。
 *
 *  B) 実行中（ライブ）= ジャーナル
 *     ~/.claude/projects/<proj>/<session>/subagents/workflows/<id>/journal.jsonl
 *     各行 {type:"started"|"result", agentId, ...}。started数/result数で進捗を出す。
 *     名前は起動時に作られるスクリプト名から取る:
 *     ~/.claude/projects/<proj>/<session>/workflows/scripts/<name>-<id>.js
 *
 *  判定: ある runId に A) があれば終了扱い、無くて B) があれば実行中扱い。
 */

export type WorkflowStatus =
  | "running"
  | "completed"
  | "failed"
  | "killed"
  | "unknown";

export interface WorkflowInfo {
  id: string;
  name: string;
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
  timeMs: number;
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

// ---- A) 終了済み: wf_<id>.json ----
function readTerminal(file: string): WorkflowInfo | null {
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

  let total = raw.agentCount ?? 0;
  const prog = raw.workflowProgress;
  if (Array.isArray(prog)) {
    const agents = prog.filter((p) => p.type === "workflow_agent");
    if (agents.length > 0) total = agents.length;
  }
  const finished = total; // 終了済みは全完了扱い
  const percent = total > 0 ? 100 : 100;

  const parts = file.split(path.sep);
  const wfIdx = parts.lastIndexOf("workflows");
  const projectDir = wfIdx >= 2 ? parts[wfIdx - 2] : "";

  return {
    id,
    name: raw.workflowName || id,
    summary: raw.summary || "",
    projectDir,
    status,
    isRunning: false,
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

// ---- B) 実行中: journal.jsonl ----
function readRunning(
  journalPath: string,
  nameById: Map<string, string>
): WorkflowInfo | null {
  let text: string;
  let mtimeMs = 0;
  try {
    mtimeMs = fs.statSync(journalPath).mtimeMs;
    text = fs.readFileSync(journalPath, "utf8");
  } catch {
    return null;
  }
  const id = path.basename(path.dirname(journalPath)); // <id>
  const started = new Set<string>();
  const finishedIds = new Set<string>();
  for (const line of text.split("\n")) {
    const s = line.trim();
    if (!s) continue;
    let o: { type?: string; agentId?: string };
    try {
      o = JSON.parse(s);
    } catch {
      continue;
    }
    if (o.type === "started" && o.agentId) started.add(o.agentId);
    else if (o.type === "result" && o.agentId) finishedIds.add(o.agentId);
  }
  const total = started.size;
  const finished = finishedIds.size;
  const percent = total > 0 ? Math.round((finished / total) * 100) : 0;

  // path: <proj>/<session>/subagents/workflows/<id>/journal.jsonl
  const parts = journalPath.split(path.sep);
  const subIdx = parts.lastIndexOf("subagents");
  const projectDir = subIdx >= 2 ? parts[subIdx - 2] : "";

  return {
    id,
    name: nameById.get(id) || id,
    summary: "",
    projectDir,
    status: "running",
    isRunning: true,
    agentCount: total,
    finished,
    total,
    percent,
    durationMs: 0,
    totalTokens: 0,
    totalToolCalls: 0,
    model: "",
    phases: [],
    timeMs: mtimeMs,
  };
}

export function collectWorkflows(claudeDir: string): WorkflowInfo[] {
  const projectsRoot = path.join(claudeDir, "projects");

  const terminalFiles: string[] = []; // <session>/workflows/wf_*.json
  const journalFiles: string[] = []; // <session>/subagents/workflows/<id>/journal.jsonl
  const scriptFiles: string[] = []; // <session>/workflows/scripts/<name>-<id>.js

  function walk(dir: string, depth: number) {
    if (depth > 8) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        walk(full, depth + 1);
      } else if (e.isFile()) {
        if (e.name === "journal.jsonl" && full.includes(path.join("subagents", "workflows"))) {
          journalFiles.push(full);
        } else if (
          e.name.startsWith("wf_") &&
          e.name.endsWith(".json") &&
          path.basename(dir) === "workflows"
        ) {
          terminalFiles.push(full);
        } else if (
          e.name.endsWith(".js") &&
          path.basename(dir) === "scripts" &&
          path.basename(path.dirname(dir)) === "workflows"
        ) {
          scriptFiles.push(full);
        }
      }
    }
  }
  walk(projectsRoot, 0);

  // スクリプト名マップ: "<name>-<runId>.js" → runId => name
  const nameById = new Map<string, string>();
  for (const sf of scriptFiles) {
    const base = path.basename(sf).replace(/\.js$/, "");
    const m = base.match(/^(.*)-(wf_[^-]+(?:-[^-]+)?)$/);
    if (m) nameById.set(m[2], m[1]);
  }

  // A) 終了済みを集め runId 集合を作る
  const terminal = terminalFiles
    .map(readTerminal)
    .filter((w): w is WorkflowInfo => w !== null);
  const terminalIds = new Set(terminal.map((w) => w.id));

  // B) 終了ファイルが無い journal = 実行中
  const running = journalFiles
    .map((jf) => {
      const id = path.basename(path.dirname(jf));
      if (terminalIds.has(id)) return null; // 既に終了
      return readRunning(jf, nameById);
    })
    .filter((w): w is WorkflowInfo => w !== null);

  const all = [...running, ...terminal];
  // 実行中を最優先 → その中で新しい順
  all.sort((a, b) => {
    if (a.isRunning !== b.isRunning) return a.isRunning ? -1 : 1;
    return b.timeMs - a.timeMs;
  });
  return all;
}
