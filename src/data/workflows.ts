import * as fs from "fs";
import * as path from "path";

/**
 * ワークフロー進捗の集計。
 *
 * データ源（実地調査で確認済み）:
 *   ~/.claude/projects/<proj>/<session>/subagents/workflows/<wf_id>/
 *     ├ journal.jsonl   各行 {type:"started"|"result", key, agentId, result?}
 *     ├ agent-<id>.jsonl       各サブエージェントの会話ログ
 *     └ agent-<id>.meta.json   {agentType:"workflow-subagent"}
 *
 * journal の started 件数 = 起動したエージェント数、
 * result 件数 = 完了したエージェント数。
 * running = started - result（まだ result が来ていないもの）。
 * ワークフロー全体が「実行中」かどうかは running>0 で判定する。
 */

export interface AgentResult {
  agentId: string;
  ran: boolean;
  refused: boolean;
  error: string;
}

export interface WorkflowInfo {
  id: string;            // wf_xxxx
  projectDir: string;    // プロジェクト名（表示用）
  started: number;
  finished: number;
  running: number;
  refused: number;
  errored: number;
  percent: number;       // 0..100（started=0 のときは 0）
  mtimeMs: number;       // journal.jsonl の最終更新時刻
  status: "running" | "done" | "empty";
}

interface JournalLine {
  type?: string;
  agentId?: string;
  result?: {
    ran?: boolean;
    refused?: boolean;
    error?: string;
  };
}

function readJournal(journalPath: string): WorkflowInfo | null {
  let text: string;
  let mtimeMs = 0;
  try {
    const stat = fs.statSync(journalPath);
    mtimeMs = stat.mtimeMs;
    text = fs.readFileSync(journalPath, "utf8");
  } catch {
    return null;
  }

  const startedIds = new Set<string>();
  const finishedIds = new Set<string>();
  let refused = 0;
  let errored = 0;

  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    let obj: JournalLine;
    try {
      obj = JSON.parse(line);
    } catch {
      continue; // 壊れた行（書き込み途中など）はスキップ
    }
    if (obj.type === "started" && obj.agentId) {
      startedIds.add(obj.agentId);
    } else if (obj.type === "result" && obj.agentId) {
      finishedIds.add(obj.agentId);
      if (obj.result?.refused) refused++;
      if (obj.result?.error) errored++;
    }
  }

  const started = startedIds.size;
  const finished = finishedIds.size;
  const running = Math.max(0, started - finished);
  const percent = started === 0 ? 0 : Math.round((finished / started) * 100);

  const wfDir = path.dirname(journalPath);
  const id = path.basename(wfDir);
  // .../<proj>/<session>/subagents/workflows/<wf_id>/journal.jsonl
  // proj 名は subagents の2つ上
  const parts = journalPath.split(path.sep);
  const subIdx = parts.lastIndexOf("subagents");
  const proj = subIdx >= 2 ? parts[subIdx - 2] : "";

  let status: WorkflowInfo["status"];
  if (started === 0) status = "empty";
  else if (running > 0) status = "running";
  else status = "done";

  return {
    id,
    projectDir: proj,
    started,
    finished,
    running,
    refused,
    errored,
    percent,
    mtimeMs,
    status,
  };
}

/** projects ルート配下の全 workflows/journal.jsonl を探して集計する。 */
export function collectWorkflows(claudeDir: string): WorkflowInfo[] {
  const projectsRoot = path.join(claudeDir, "projects");
  const journals: string[] = [];

  function walkForWorkflows(dir: string, depth: number) {
    if (depth > 8) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const full = path.join(dir, e.name);
      if (e.name === "workflows" && path.basename(dir) === "subagents") {
        // workflows 配下の各 wf_* に journal.jsonl
        let wfDirs: fs.Dirent[] = [];
        try {
          wfDirs = fs.readdirSync(full, { withFileTypes: true });
        } catch {
          /* ignore */
        }
        for (const wf of wfDirs) {
          if (wf.isDirectory()) {
            const j = path.join(full, wf.name, "journal.jsonl");
            if (fs.existsSync(j)) journals.push(j);
          }
        }
      } else {
        walkForWorkflows(full, depth + 1);
      }
    }
  }

  walkForWorkflows(projectsRoot, 0);

  const infos = journals
    .map(readJournal)
    .filter((w): w is WorkflowInfo => w !== null);

  // 新しい（直近に動いた）ものを上に
  infos.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return infos;
}
