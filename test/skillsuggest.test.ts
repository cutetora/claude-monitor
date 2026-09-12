import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { normalizeCommand, detectSkillCandidates } from "../src/data/skillsuggest.ts";

test("2語目まで見ないと分からないコマンドは2語に正規化", () => {
  assert.equal(normalizeCommand("npm run build"), "npm run");
  assert.equal(normalizeCommand("git commit -m 'x'"), "git commit");
  assert.equal(normalizeCommand("npx @vscode/vsce package --allow-missing-repository"), "npx vsce");
  // ファイル名は毎回変わるので署名に混ぜない。代わりにフラグで特徴づける
  assert.equal(normalizeCommand("code --install-extension foo-0.6.0.vsix"), "code --install-extension");
});

test("パス・拡張子・環境変数プレフィックスを落とす", () => {
  assert.equal(normalizeCommand("I:\\\\AI_Claud\\\\npm-global\\\\codex.cmd login"), "codex");
  assert.equal(normalizeCommand("/usr/bin/python script.py"), "python");
  assert.equal(normalizeCommand("DEBUG=1 node app.js"), "node");
});

test("複合コマンドは先頭だけ見る", () => {
  assert.equal(normalizeCommand("npm test && npm run build"), "npm test");
  assert.equal(normalizeCommand("cat x | grep y"), null); // cat はノイズ
});

test("足回りコマンドは数えない", () => {
  for (const c of ["cd /tmp", "ls -la", "echo hi", "grep foo bar", "mkdir -p x", "rm -rf y"]) {
    assert.equal(normalizeCommand(c), null, c);
  }
});

test("空・壊れた入力は null", () => {
  assert.equal(normalizeCommand(""), null);
  assert.equal(normalizeCommand("   "), null);
});

/* ---- 検出 ---- */

function writeSession(dir: string, project: string, session: string, cmds: string[], atMs: number) {
  const pdir = path.join(dir, "projects", project);
  fs.mkdirSync(pdir, { recursive: true });
  const lines = cmds.map((c, i) =>
    JSON.stringify({
      timestamp: new Date(atMs + i * 1000).toISOString(),
      type: "assistant",
      message: {
        content: [{ type: "tool_use", name: "Bash", input: { command: c } }],
      },
    })
  );
  fs.writeFileSync(path.join(pdir, `${session}.jsonl`), lines.join("\n") + "\n", "utf8");
}

function tmpClaude(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "cm-skill-"));
}

const SEQ = ["npm test", "npm run build", "npx vsce package", "code --install-extension x.vsix"];

test("3セッションで繰り返した手順を候補に出す", () => {
  const d = tmpClaude();
  const now = Date.now();
  for (let i = 0; i < 3; i++) writeSession(d, "projA", `s${i}`, SEQ, now - i * 3600_000);
  const c = detectSkillCandidates(d, { minSessions: 3 });
  assert.ok(c.length > 0, "候補が出るはず");
  assert.ok(c[0].sessions >= 3);
  assert.ok(c[0].steps.length === 3);
  assert.equal(c[0].covered, false);
  assert.deepEqual(c[0].projects, ["projA"]);
});

test("2セッションしか無ければ既定では候補にしない", () => {
  const d = tmpClaude();
  const now = Date.now();
  for (let i = 0; i < 2; i++) writeSession(d, "projA", `s${i}`, SEQ, now);
  assert.equal(detectSkillCandidates(d, { minSessions: 3 }).length, 0);
});

test("同一セッション内の繰り返しは1回と数える（試行錯誤は手順ではない）", () => {
  const d = tmpClaude();
  const now = Date.now();
  // 1セッションで同じ並びを3回やっても、セッション数は1のまま
  writeSession(d, "projA", "s0", [...SEQ, ...SEQ, ...SEQ], now);
  assert.equal(detectSkillCandidates(d, { minSessions: 3 }).length, 0);
});

test("直前と同じコマンドの連打は畳む", () => {
  const d = tmpClaude();
  const now = Date.now();
  for (let i = 0; i < 3; i++) {
    writeSession(d, "projA", `s${i}`, ["npm test", "npm test", "npm test", "npm run build", "npx vsce package"], now);
  }
  const c = detectSkillCandidates(d, { minSessions: 3 });
  assert.ok(c.length > 0);
  assert.deepEqual(c[0].steps, ["npm test", "npm run", "npx vsce"]);
});

test("同じコマンドだけの並びは手順とみなさない", () => {
  const d = tmpClaude();
  const now = Date.now();
  for (let i = 0; i < 3; i++) writeSession(d, "projA", `s${i}`, ["npm test"], now);
  assert.equal(detectSkillCandidates(d, { minSessions: 3 }).length, 0);
});

test("既存 skill がカバーしていれば covered が立ち、順位が下がる", () => {
  const d = tmpClaude();
  const now = Date.now();
  for (let i = 0; i < 3; i++) writeSession(d, "projA", `s${i}`, SEQ, now);
  const c = detectSkillCandidates(d, {
    minSessions: 3,
    skillText: "npm test / npm run / npx vsce / code --install-extension",
  });
  assert.ok(c.length > 0);
  assert.equal(c[0].covered, true);
});

test("期間外のログは見ない", () => {
  const d = tmpClaude();
  const old = Date.now() - 60 * 24 * 3600_000;
  for (let i = 0; i < 3; i++) {
    writeSession(d, "projA", `s${i}`, SEQ, old);
    const f = path.join(d, "projects", "projA", `s${i}.jsonl`);
    fs.utimesSync(f, new Date(old), new Date(old));
  }
  assert.equal(detectSkillCandidates(d, { minSessions: 3, days: 14 }).length, 0);
});

test("ログが無くても落ちない", () => {
  assert.deepEqual(detectSkillCandidates(tmpClaude()), []);
  assert.deepEqual(detectSkillCandidates(path.join(os.tmpdir(), "no-such-dir-xyz")), []);
});

test("コマンド名として成立しない断片は数えない（ヒアドキュメントの残骸など）", () => {
  for (const c of ["-c 'x'", "-t 5", "2>&1", "123", "&& npm test"]) {
    assert.equal(normalizeCommand(c), null, c);
  }
});

test("シェルの制御構文は数えない", () => {
  for (const c of ["for d in a b; do", "while true; do", "if [ -f x ]; then", "source ~/.bashrc"]) {
    assert.equal(normalizeCommand(c), null, c);
  }
});

test("sudo / timeout / PowerShellの& は剥がして実体を見る", () => {
  assert.equal(normalizeCommand("sudo npm install -g x"), "npm install");
  assert.equal(normalizeCommand("timeout 30 node app.js"), "node");
  assert.equal(normalizeCommand('& "C:\\Program Files\\app\\tool.exe" run'), "tool");
});
