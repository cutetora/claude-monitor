import { test } from "node:test";
import assert from "node:assert/strict";
import { decideMode, resumeTime, buildRegisterScript, buildUnregisterScript, DEFAULT_CONFIG, taskNameFor, type FlowJob } from "../src/data/flowjobs.ts";

test("メモか resume かの判定: 小さい会話は resume、大きい会話は文脈重視の時だけ resume", () => {
  const cfg = { ...DEFAULT_CONFIG };
  assert.equal(decideMode(cfg, 80_000).mode, "resume");
  assert.equal(decideMode(cfg, 550_000).mode, "memo");
  assert.equal(decideMode({ ...cfg, contextImportant: true }, 550_000).mode, "resume");
  assert.equal(resumeTime(1_000_000), 1_000_000 + 3 * 60_000);
});

const job = {
  id: "j1", kind: "limit-resume", status: "approved", createdAt: 0, runAt: Date.parse("2026-11-06T02:13:00"), mode: "memo",
  cwd: "I:\\proj's", sessionId: null, handoffPath: null, prompt: "x", reason: "95%超え", budgetUsd: 2, maxTurns: 40,
  claudePath: "C:\\c.cmd", nodePath: "C:\\Program Files\\nodejs\\node.exe", taskName: taskNameFor("j1"), daily: null, everyHours: null, result: null,
} as FlowJob;

test("タスク登録のスクリプトは、起こして実行・ログオン中のみ・通常権限で、引用符を壊さない", () => {
  const sc = buildRegisterScript(job, "C:\\Users\\a b\\.claude\\flow\\flow-run.mjs", "C:\\Users\\a b\\.claude\\flow\\jobs\\j1.json");
  assert.match(sc, /-WakeToRun/);
  assert.match(sc, /-StartWhenAvailable/);
  assert.match(sc, /-LogonType Interactive -RunLevel Limited/);
  assert.match(sc, /\[datetime\]'2026-11-06T02:13:00'/);
  assert.match(sc, /-WorkingDirectory 'I:\\proj''s'/);
  assert.match(sc, /-Argument '"C:\\Users\\a b\\.claude\\flow\\flow-run\.mjs" "C:\\Users\\a b\\.claude\\flow\\jobs\\j1\.json"'/);
  assert.match(sc, /ClaudeFlow-j1/);
  assert.doesNotMatch(sc, /RunLevel Highest/);
  assert.match(buildUnregisterScript("ClaudeFlow-j1"), /Unregister-ScheduledTask -TaskName 'ClaudeFlow-j1'/);
});

test("毎日・おきのトリガー", () => {
  const d = buildRegisterScript({ ...job, kind: "daily", daily: "09:30" }, "r", "j");
  assert.match(d, /-Daily -At .*AddHours\(9\)\.AddMinutes\(30\)/);
  const i = buildRegisterScript({ ...job, kind: "interval", everyHours: 6 }, "r", "j");
  assert.match(i, /-RepetitionInterval \(New-TimeSpan -Hours 6\)/);
});
