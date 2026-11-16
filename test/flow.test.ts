import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { SessionState, TailReader, ModelWindow, encodeProjectDir, familyOf, describeTool } from "../src/data/flow.ts";

const T0 = "2026-11-04T14:08:30.000Z";
const T1 = "2026-11-04T14:08:40.000Z";

const user = (text: string, ts = T0) => JSON.stringify({ type: "user", timestamp: ts, message: { role: "user", content: text } });

// 実測した advisor 付きの応答（2.1.312）: 同じ message.id でブロックごとに4行、全行に同じ usage
const advUsage = {
  input_tokens: 4,
  output_tokens: 603,
  cache_read_input_tokens: 66667,
  cache_creation_input_tokens: 23239,
  iterations: [
    { type: "message", input_tokens: 2, output_tokens: 26, cache_creation_input_tokens: 22349 },
    { type: "advisor_message", model: "claude-opus-5-5", input_tokens: 46091, output_tokens: 2305, cache_creation_input_tokens: 0 },
    { type: "message", input_tokens: 2, output_tokens: 577, cache_creation_input_tokens: 890 },
  ],
};
const advLine = (content: unknown) =>
  JSON.stringify({
    type: "assistant",
    timestamp: T1,
    message: { id: "msg_A", model: "claude-sonnet-5-5", stop_reason: "end_turn", usage: advUsage, content: [content] },
  });
const advLines = [
  advLine({ type: "server_tool_use", id: "srvtoolu_1", name: "advisor", input: {} }),
  advLine({ type: "advisor_tool_result", tool_use_id: "srvtoolu_1", content: { type: "advisor_redacted_result", encrypted_content: "xxx" } }),
  advLine({ type: "thinking", thinking: "" }),
  advLine({ type: "text", text: "結論" }),
];

test("advisor の呼び出しを1回として拾い、Opus のトークンを iterations から取る", () => {
  const s = new SessionState();
  s.apply([user("相談して"), ...advLines]);
  assert.equal(s.advisorCalls.length, 1);
  assert.equal(s.advisorCalls[0].inputTokens, 46091);
  assert.equal(s.advisorCalls[0].outputTokens, 2305);
  assert.equal(s.advisorCalls[0].model, "claude-opus-5-5");
  assert.equal(s.model, "claude-sonnet-5-5");
});

test("end_turn で作業終了になり、終了イベントは応答1つにつき1回だけ", () => {
  const s = new SessionState();
  s.apply([user("やって"), ...advLines]);
  assert.equal(s.turn, "end");
  assert.equal(s.events.filter((e) => e.kind === "end").length, 1);
  assert.equal(s.endedAt, Date.parse(T1));
});

test("同じ行を流し直しても advisor とツールを二重に数えない", () => {
  const s = new SessionState();
  s.apply([user("x"), ...advLines, ...advLines]);
  assert.equal(s.advisorCalls.length, 1);
});

test("Agent の起動を spawn として拾い、エラーの tool_result で失敗にする", () => {
  const s = new SessionState();
  const spawn = JSON.stringify({
    type: "assistant",
    timestamp: T0,
    message: {
      id: "msg_B",
      model: "claude-opus-5-5",
      stop_reason: "tool_use",
      content: [{ type: "tool_use", id: "toolu_X", name: "Agent", input: { subagent_type: "Explore", description: "呼び出し元を探す", prompt: "..." } }],
    },
  });
  const result = JSON.stringify({
    type: "user",
    timestamp: T1,
    message: { content: [{ type: "tool_result", tool_use_id: "toolu_X", is_error: true, content: "boom" }] },
  });
  s.apply([user("go"), spawn]);
  assert.equal(s.turn, "run");
  assert.equal(s.spawns.get("toolu_X")?.type, "Explore");
  assert.ok(s.events.some((e) => e.kind === "spawn" && e.ref === "toolu_X"));
  s.apply([result]);
  assert.equal(s.spawns.get("toolu_X")?.error, true);
  assert.ok(s.events.some((e) => e.kind === "subfail"));
});

test("通知（<task-notification> 等）は指示と分けて notice にする", () => {
  const s = new SessionState();
  s.apply([user("<system-reminder>\n<task-notification>done</task-notification>")]);
  assert.equal(s.events.at(-1)?.kind, "notice");
});

test("壊れた行・知らない行は無視する", () => {
  const s = new SessionState();
  s.apply(['{"type":"assistant", broken', '{"type":"queue-operation"}', "not json"]);
  assert.equal(s.events.length, 0);
});

test("TailReader は書きかけの最終行を次回に回し、縮んだら読み直す", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flow-"));
  const f = path.join(dir, "a.jsonl");
  fs.writeFileSync(f, '{"a":1}\n{"b":');
  const tr = new TailReader();
  assert.deepEqual(tr.readNew(f).lines, ['{"a":1}']);
  fs.appendFileSync(f, '2}\n{"c":"日本語"}\n');
  assert.deepEqual(tr.readNew(f).lines, ['{"b":2}', '{"c":"日本語"}']);
  assert.deepEqual(tr.readNew(f).lines, []);
  fs.writeFileSync(f, '{"z":0}\n');
  const r = tr.readNew(f);
  assert.equal(r.reset, true);
  assert.deepEqual(r.lines, ['{"z":0}']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("ModelWindow は message.id で重複を除き、advisor の Opus 分を足す", () => {
  const w = new ModelWindow();
  for (const l of advLines) w.addLine(l, 0);
  const t = w.totals();
  assert.equal(t.sonnet, 4 + 603 + 23239);
  assert.equal(t.opus, 46091 + 2305);
});

test("プロジェクトのフォルダ名の形と、モデル系統の判定", () => {
  assert.equal(encodeProjectDir("i:\\AutoJust"), "i--AutoJust");
  assert.equal(familyOf("claude-haiku-5-5"), "haiku");
  assert.equal(familyOf(undefined), "other");
  assert.equal(describeTool("Edit", { file_path: "C:\\x\\src\\auth.ts" }), "Edit auth.ts");
});

test("Unity MCP の呼び出しを拾い、結果が返るまで pending にする", () => {
  const s = new SessionState();
  const call = JSON.stringify({
    type: "assistant", timestamp: T0,
    message: { id: "msg_U", model: "claude-sonnet-5-5", stop_reason: "tool_use",
      content: [{ type: "tool_use", id: "toolu_U1", name: "mcp__ai-game-developer__screenshot-game-view", input: {} }] },
  });
  const res = (err: boolean) => JSON.stringify({
    type: "user", timestamp: T1,
    message: { content: [{ type: "tool_result", tool_use_id: "toolu_U1", is_error: err, content: "x" }] },
  });
  s.apply([user("撮って"), call]);
  assert.equal(s.unity.calls, 1);
  assert.equal(s.unity.lastTool, "screenshot-game-view");
  assert.equal(s.unity.pending.size, 1);
  s.apply([res(true)]);
  assert.equal(s.unity.pending.size, 0);
  assert.equal(s.unity.errors, 1);
  assert.equal(s.unity.lastError, true);
  assert.ok(s.events.some((e) => e.kind === "unity" && e.text === "screenshot-game-view"));
});

test("Unity 以外の MCP は Unity として数えない", () => {
  const s = new SessionState();
  s.apply([JSON.stringify({ type: "assistant", timestamp: T0, message: { id: "m", content: [{ type: "tool_use", id: "t", name: "mcp__claude-in-chrome__navigate", input: {} }] } })]);
  assert.equal(s.unity.calls, 0);
});

import { readAdvisorModel, writeAdvisorModel } from "../src/data/advisorsetting.ts";

test("advisorModel の追加・変更・削除は該当の1行だけを変え、他の行は1文字も変えない", () => {
  const raw = '{\r\n    "a": 1,\r\n    "permissions": { "allow": ["x"] }, // keep\r\n    "z": [1,2]\r\n}\r\n';
  // コメント付きは JSON として読めないので、まず普通の JSON で確かめる
  const plain = '{\r\n    "a": 1,\r\n    "permissions": { "allow": ["x"] },\r\n    "z": [1,2]\r\n}\r\n';
  const added = writeAdvisorModel(plain, "opus");
  assert.equal(readAdvisorModel(added), "opus");
  assert.equal(added.replace('    "advisorModel": "opus",\r\n', ""), plain);
  const changed = writeAdvisorModel(added, "fable");
  assert.equal(readAdvisorModel(changed), "fable");
  assert.equal(changed.replace("fable", "opus"), added);
  const removed = writeAdvisorModel(changed, null);
  assert.equal(removed, plain);
  assert.throws(() => writeAdvisorModel(raw, "opus"));
});

test("advisorModel が最後のキーでも、削除後の JSON が壊れない", () => {
  const raw = '{\n  "a": 1,\n  "advisorModel": "opus"\n}\n';
  const out = writeAdvisorModel(raw, null);
  assert.equal(readAdvisorModel(out), null);
  assert.equal(JSON.parse(out).a, 1);
});

test("JSON として読めない設定は例外にして書き込まない", () => {
  assert.throws(() => writeAdvisorModel('{ // comment\n "a": 1 }', "opus"));
  assert.throws(() => writeAdvisorModel("[]", "opus"));
});

import { readEffort, setEffort, readModel, setModel } from "../src/data/advisoragent.ts";
import { splitConsult, CONSULT_AGENT } from "../src/data/flow.ts";

test("相談役の effort は frontmatter の1行だけを書き換え、本文は変えない", () => {
  const raw = "---\r\nname: opus-advisor\r\nmodel: opus\r\neffort: medium\r\ntools: Read\r\n---\r\n\r\n本文 effort: low\r\n";
  assert.equal(readEffort(raw), "medium");
  const out = setEffort(raw, "high");
  assert.equal(readEffort(out), "high");
  assert.equal(out, raw.replace("effort: medium", "effort: high"));
  assert.throws(() => setEffort(raw, "ultra" as never));
});

test("effort が無い frontmatter には model の次の行へ足す", () => {
  const raw = "---\nname: x\nmodel: opus\ntools: Read\n---\n本文\n";
  const out = setEffort(raw, "low");
  assert.equal(out, "---\nname: x\nmodel: opus\neffort: low\ntools: Read\n---\n本文\n");
  assert.equal(readEffort("本文だけ"), null);
});

test("相談役の model は frontmatter の1行だけを書き換え、本文・effort は変えない", () => {
  const raw = "---\r\nname: opus-advisor\r\nmodel: opus\r\neffort: xhigh\r\ntools: Read\r\n---\r\n\r\n本文 model: sonnet\r\n";
  assert.equal(readModel(raw), "opus");
  const out = setModel(raw, "fable");
  assert.equal(readModel(out), "fable");
  assert.equal(out, raw.replace("model: opus", "model: fable"));
  assert.equal(readEffort(out), "xhigh");
  assert.throws(() => setModel(raw, "gpt" as never));
});

test("model がフルIDでも読め、行が無ければ name の次へ足す", () => {
  assert.equal(readModel("---\nname: x\nmodel: claude-opus-5-5\n---\n"), "claude-opus-5-5");
  assert.equal(readModel("本文だけ"), null);
  assert.equal(setModel("---\nname: x\ntools: Read\n---\n本文\n", "opus"), "---\nname: x\nmodel: opus\ntools: Read\n---\n本文\n");
  assert.equal(setModel("﻿---\nname: x\nmodel: claude-opus-5-5\n---\n", "fable"), "﻿---\nname: x\nmodel: fable\n---\n");
});

test("相談役のエージェントはサブの枠から分ける", () => {
  const mk = (agentType: string) => ({ agentType }) as never;
  const r = splitConsult([mk("Explore"), mk(CONSULT_AGENT), mk("web-fetch")]);
  assert.equal(r.subs.length, 2);
  assert.equal(r.consult.length, 1);
});

import { parseApiRequest } from "../src/data/flow.ts";

test("api-request 行からモデルと effort を抜き、メインのモデルの effort を出す", () => {
  const req = (model: string, effort: string) =>
    `{"type":"api-request","sessionId":"s","params":{"model":"${model}","betas":["x"],"max_tokens":1,"output_config":{"effort":"${effort}"}}}`;
  assert.deepEqual(parseApiRequest(req("claude-opus-5-5", "xhigh")), { model: "claude-opus-5-5", effort: "xhigh" });
  assert.equal(parseApiRequest('{"type":"assistant"}'), null);
  const s = new SessionState();
  s.apply([req("claude-haiku-5-5", "low"), req("claude-opus-5-5", "high"), user("x"),
    JSON.stringify({ type: "assistant", timestamp: T0, message: { id: "m1", model: "claude-opus-5-5", content: [{ type: "text", text: "a" }] } })]);
  assert.equal(s.effort, "high");
});

import { parseGitStatus, gitWait } from "../src/data/gitstate.ts";

test("git status v2 を読み、承認待ちの種類を決める", () => {
  const out = [
    "# branch.oid abc",
    "# branch.head feat/flow-panel",
    "# branch.upstream origin/feat/flow-panel",
    "# branch.ab +2 -0",
    "1 .M N... 100644 100644 100644 aaa bbb src/a b.ts",
    "1 M. N... 100644 100644 100644 aaa bbb src/c.ts",
    "? new.txt",
  ].join("\n");
  const s = parseGitStatus(out);
  assert.equal(s.branch, "feat/flow-panel");
  assert.equal(s.ahead, 2);
  assert.equal(s.staged, 1);
  assert.equal(s.unstaged, 1);
  assert.equal(s.untracked, 1);
  assert.equal(s.files[0].path, "src/a b.ts");
  assert.equal(gitWait(s), "commit");
});

test("変更なしで先行コミットがあれば push 待ち、上流なしも push 待ち、衝突は最優先", () => {
  const base = "# branch.oid a\n# branch.head main\n";
  assert.equal(gitWait(parseGitStatus(base + "# branch.upstream origin/main\n# branch.ab +0 -0\n")), "clean");
  assert.equal(gitWait(parseGitStatus(base + "# branch.upstream origin/main\n# branch.ab +3 -0\n")), "push");
  assert.equal(gitWait(parseGitStatus(base)), "push");
  assert.equal(gitWait(parseGitStatus("# branch.head (detached)\n")), "detached");
  assert.equal(gitWait(parseGitStatus(base + "u UU N... 1 2 3 4 aaa bbb ccc x.ts\n1 .M N... 1 1 1 a b y.ts\n")), "conflict");
});

import { buildHandoff } from "../src/data/handoff.ts";

test("続きメモは会話ログの事実（依頼・TODO・編集ファイル・コマンド・最後の発言）を並べる", () => {
  const s = new SessionState();
  const a = (content: unknown[], id = "m1") => JSON.stringify({ type: "assistant", timestamp: T0, cwd: "I:\proj", gitBranch: "feat/x", sessionId: "sess-1", message: { id, model: "claude-opus-5-5", content } });
  s.apply([
    user("認証を直して"),
    a([{ type: "tool_use", id: "t1", name: "TodoWrite", input: { todos: [{ content: "認証を直す", status: "completed" }, { content: "テストを足す", status: "in_progress" }] } }]),
    a([{ type: "tool_use", id: "t2", name: "Edit", input: { file_path: "I:\proj\src\auth.ts" } }], "m2"),
    a([{ type: "tool_use", id: "t3", name: "Bash", input: { command: "npm test", description: "テストを走らせる" } }], "m3"),
    a([{ type: "text", text: "テストを足すところです" }], "m4"),
  ]);
  const md = buildHandoff(s, { sessionId: s.sessionId, cwd: s.cwd, branch: s.gitBranch, createdAt: Date.parse(T1), reason: "95%超え" });
  assert.match(md, /1\. 認証を直して/);
  assert.match(md, /\[x\] 認証を直す/);
  assert.match(md, /\[~\] テストを足す/);
  assert.match(md, /auth\.ts/);
  assert.match(md, /テストを走らせる/);
  assert.match(md, /テストを足すところです/);
  assert.match(md, /feat\/x/);
  assert.match(md, /## 次にやること\n- テストを足す/);
});
