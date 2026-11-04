// Windows タスクスケジューラから呼ばれる実行スクリプト。拡張が閉じていても動く。
// 使い方: node flow-run.mjs <job.json> [--dry-run]
// 拡張は承認時にこのファイルを ~/.claude/flow/flow-run.mjs へコピーする（拡張を更新してもタスクが壊れないように）。
//
// 守ること:
//  - 実行の直前に job を読み直し、status が approved でなければ何もしない（取り消しとの競合を防ぐ）
//  - 無人で動くので、git の commit / push は拒否する。変更は残すだけにして、承認は Git カードで人が行う
//  - 認証情報には触らない。使用率の確認もしない（予約時刻で動く）
import { readFileSync, writeFileSync, renameSync, mkdirSync, appendFileSync, existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";

const jobFile = process.argv[2];
const dry = process.argv.includes("--dry-run");
if (!jobFile) {
  console.error("usage: node flow-run.mjs <job.json> [--dry-run]");
  process.exit(2);
}

const flowRoot = join(dirname(jobFile), "..");
const logDir = join(flowRoot, "logs");
mkdirSync(logDir, { recursive: true });
const read = () => JSON.parse(readFileSync(jobFile, "utf8").replace(/^﻿/, ""));
const save = (j) => {
  const tmp = jobFile + ".tmp";
  writeFileSync(tmp, JSON.stringify(j, null, 2), "utf8");
  renameSync(tmp, jobFile);
};

let job = read();
const logPath = join(logDir, `${job.id}.log`);
const log = (s) => appendFileSync(logPath, `[${new Date().toLocaleString("ja-JP")}] ${s}\n`, "utf8");

if (job.status !== "approved") {
  log(`実行しない（status=${job.status}）`);
  process.exit(0);
}

export function buildPrompt(j) {
  const rules = [
    "これは Claude Monitor Flow の定期実施による無人の実行。次を守ること:",
    `- 編集してよいのは、このフォルダの現在のブランチ（${j.cwd}）だけ。`,
    "- git commit / git push はしない（変更は残すだけ。承認は人が行う）。",
    "- 確認が要る操作・削除・外部への送信はしない。やりたかった場合は、最後の報告に「承認待ち」として書く。",
    "- 最後に、やったこと・残したこと・承認待ちを日本語で簡潔に報告する。",
  ].join("\n");
  if (j.mode === "memo" && j.handoffPath) return `次の続きメモを読んで、「次にやること」から作業を再開して。メモ: ${j.handoffPath}\n\n${rules}`;
  return `${j.prompt || "前回の続きから作業を再開して。"}\n\n${rules}`;
}

export function buildArgs(j) {
  const a = ["-p", buildPrompt(j), "--output-format", "json", "--max-budget-usd", String(j.budgetUsd), "--permission-mode", "dontAsk",
    "--disallowedTools", "Bash(git push:*)", "Bash(git commit:*)", "PowerShell(git push:*)", "PowerShell(git commit:*)"];
  if (j.mode === "resume" && j.sessionId) a.push("--resume", j.sessionId, "--fork-session");
  return a;
}

const args = buildArgs(job);
log(`開始 mode=${job.mode} cwd=${job.cwd} budget=$${job.budgetUsd}`);
if (dry) {
  console.log(JSON.stringify({ claude: job.claudePath, args }, null, 2));
  process.exit(0);
}

job.status = "running";
save(job);

const isCmd = /\.(cmd|bat)$/i.test(job.claudePath);
const child = isCmd
  ? spawn("cmd.exe", ["/c", job.claudePath, ...args], { cwd: job.cwd, windowsHide: true })
  : spawn(job.claudePath, args, { cwd: job.cwd, windowsHide: true });

let out = "";
let err = "";
child.stdout.on("data", (d) => (out += d));
child.stderr.on("data", (d) => (err += d));
const killer = setTimeout(() => {
  log("時間切れ（90分）。止める");
  child.kill();
}, 90 * 60_000);

child.on("close", (code) => {
  clearTimeout(killer);
  let text = "";
  let cost = null;
  let denials = 0;
  try {
    const o = JSON.parse(out.slice(out.indexOf("{")));
    text = String(o.result || "").slice(0, 4000);
    cost = typeof o.total_cost_usd === "number" ? o.total_cost_usd : null;
    denials = Array.isArray(o.permission_denials) ? o.permission_denials.length : 0;
  } catch {
    text = (out || err).slice(0, 2000);
  }
  // 取り消しや停止が実行中に入っていたら、その状態を尊重する
  const now = read();
  const cancelled = now.status === "cancelled";
  const recurring = job.kind !== "limit-resume";
  now.result = { finishedAt: Date.now(), exitCode: code, costUsd: cost, text, denials, logPath };
  now.status = cancelled ? "cancelled" : code !== 0 ? "failed" : denials > 0 ? "needs-approval" : recurring ? "approved" : "done";
  save(now);
  log(`終了 exit=${code} status=${now.status} cost=${cost} denials=${denials}`);
  if (err) log("stderr: " + err.slice(0, 1000));
  process.exit(code === 0 ? 0 : 1);
});
child.on("error", (e) => {
  clearTimeout(killer);
  const now = read();
  now.status = "failed";
  now.result = { finishedAt: Date.now(), exitCode: null, costUsd: null, text: "起動できなかった: " + e.message, denials: 0, logPath };
  save(now);
  log("起動失敗: " + e.message);
  process.exit(1);
});
