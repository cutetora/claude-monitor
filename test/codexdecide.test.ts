import { test } from "node:test";
import assert from "node:assert/strict";
import {
  decide,
  buildArgs,
  normalizePath,
  topicOverlap,
  CODEX_CONTEXT_WINDOW,
  STALE_MINUTES,
  isWriterConflict,
  fallbackToNew,
  type SessionCandidate,
} from "../src/data/codexdecide.ts";

const CWD = "I:/AI_Claud/claude-monitor";
const NOW = Date.parse("2026-09-13T02:00:00Z");

function ses(over: Partial<SessionCandidate> = {}): SessionCandidate {
  return {
    id: "s1",
    name: "claude-monitor の使用量パネル改修",
    cwd: CWD,
    status: "idle",
    lastAt: NOW - 10 * 60 * 1000,
    lastUser: "claude-monitor の使用量パネルを直して",
    inputTokens: 20_000,
    contextWindow: CODEX_CONTEXT_WINDOW,
    ...over,
  };
}

/* ---- パス正規化 ---- */

test("パスは区切り・大文字小文字・末尾スラッシュを無視して比較する", () => {
  assert.equal(normalizePath("I:\\AI_Claud\\X\\"), "i:/ai_claud/x");
  assert.equal(normalizePath("I:/AI_Claud/X"), normalizePath("i:\\ai_claud\\x\\"));
});

/* ---- 話題の近さ ---- */

test("同じ話題は高く、無関係は低く出る", () => {
  const a = topicOverlap("使用量パネルのゲージを直して", "claude-monitor の使用量パネルを直して");
  const b = topicOverlap("使用量パネルのゲージを直して", "Unity のシェーダを書いて");
  assert.ok(a > b, `同話題(${a.toFixed(2)}) が別話題(${b.toFixed(2)}) より高いはず`);
  assert.ok(a > 0.15);
  assert.ok(b < 0.15);
});

test("空文字は 0（判定を壊さない）", () => {
  assert.equal(topicOverlap("", "なにか"), 0);
  assert.equal(topicOverlap("なにか", ""), 0);
});

test("英数字の語も拾う", () => {
  assert.ok(topicOverlap("routing.ts を直す", "routing.ts のテストを追加") > 0.15);
});

/* ---- 判定 ---- */

test("並列指定なら必ず新規 + worktree（衝突回避が最優先）", () => {
  const d = decide({ task: "x", cwd: CWD, sessions: [ses()], needResult: true, parallel: true, nowMs: NOW });
  assert.equal(d.action, "new");
  assert.equal(d.worktree, true);
  assert.match(d.reason, /並列/);
});

test("同じ cwd のセッションが無ければ新規", () => {
  const d = decide({
    task: "x",
    cwd: CWD,
    sessions: [ses({ cwd: "I:/AI_Claud/Iris" })],
    needResult: true,
    nowMs: NOW,
  });
  assert.equal(d.action, "new");
  assert.equal(d.sessionId, null);
});

test("同じ cwd の待機セッションがあり話題も近ければ継続", () => {
  const d = decide({
    task: "使用量パネルのゲージがずれてるのを直して",
    cwd: CWD,
    sessions: [ses()],
    needResult: true,
    nowMs: NOW,
  });
  assert.equal(d.action, "resume");
  assert.equal(d.sessionId, "s1");
  assert.equal(d.worktree, false);
});

test("文脈が8割を超えていたら新規に切る（圧縮で前提が壊れるため）", () => {
  const d = decide({
    task: "使用量パネルを直して",
    cwd: CWD,
    sessions: [ses({ inputTokens: Math.floor(CODEX_CONTEXT_WINDOW * 0.85) })],
    needResult: true,
    nowMs: NOW,
  });
  assert.equal(d.action, "new");
  assert.match(d.reason, /文脈が 85%/);
});

test("話題が離れていれば新規（文脈を汚さない）", () => {
  const d = decide({
    task: "Unity のシェーダを書いて",
    cwd: CWD,
    sessions: [ses()],
    needResult: true,
    nowMs: NOW,
  });
  assert.equal(d.action, "new");
  assert.match(d.reason, /話題が離れている/);
});

test("古い待機セッションは継続対象から外す", () => {
  const d = decide({
    task: "使用量パネルを直して",
    cwd: CWD,
    sessions: [ses({ lastAt: NOW - (STALE_MINUTES + 1) * 60 * 1000 })],
    needResult: true,
    nowMs: NOW,
  });
  assert.equal(d.action, "new");
  assert.match(d.reason, /分以内/);
});

test("実行中 & 結果待ち不要なら queue で割り込む", () => {
  const d = decide({
    task: "その方針は危ないから止めて",
    cwd: CWD,
    sessions: [ses({ status: "running" })],
    needResult: false,
    nowMs: NOW,
  });
  assert.equal(d.action, "queue");
  assert.equal(d.sessionId, "s1");
});

test("実行中 & 結果が必要なら新規（実行中への resume はしない）", () => {
  const d = decide({
    task: "使用量パネルを直して",
    cwd: CWD,
    sessions: [ses({ status: "running" })],
    needResult: true,
    nowMs: NOW,
  });
  assert.equal(d.action, "new");
  assert.match(d.reason, /実行中/);
});

test("stalled は待機扱いで継続候補になる", () => {
  const d = decide({
    task: "使用量パネルを直して",
    cwd: CWD,
    sessions: [ses({ status: "stalled" })],
    needResult: true,
    nowMs: NOW,
  });
  assert.equal(d.action, "resume");
});

test("候補が複数なら最後に使われたものを選ぶ", () => {
  const d = decide({
    task: "使用量パネルを直して",
    cwd: CWD,
    sessions: [
      ses({ id: "old", lastAt: NOW - 60 * 60 * 1000 }),
      ses({ id: "new", lastAt: NOW - 5 * 60 * 1000 }),
    ],
    needResult: true,
    nowMs: NOW,
  });
  assert.equal(d.sessionId, "new");
});

test("contextWindow が null でも既定値で判定できる", () => {
  const d = decide({
    task: "使用量パネルを直して",
    cwd: CWD,
    sessions: [ses({ contextWindow: null, inputTokens: Math.floor(CODEX_CONTEXT_WINDOW * 0.9) })],
    needResult: true,
    nowMs: NOW,
  });
  assert.equal(d.action, "new");
});

/* ---- コマンド組み立て ---- */

test("new はサンドボックスを外すフラグを付けない", () => {
  const args = buildArgs(
    { action: "new", sessionId: null, worktree: false, reason: "" },
    "やって",
    CWD
  );
  assert.deepEqual(args, ["exec", "-C", CWD, "--json", "やって"]);
  assert.ok(!args.some((a) => a.includes("dangerously")));
});

test("worktree 指定はフラグに出る", () => {
  const args = buildArgs({ action: "new", sessionId: null, worktree: true, reason: "" }, "やって", CWD);
  assert.ok(args.includes("--worktree"));
});

test("resume は セッションID とプロンプトを渡す（フラグは PROMPT より前）", () => {
  const args = buildArgs({ action: "resume", sessionId: "abc", worktree: false, reason: "" }, "続き", CWD);
  assert.deepEqual(args, ["exec", "resume", "abc", "--json", "続き"]);
});

test("queue は --thread と --message（--json は付けない）", () => {
  const args = buildArgs({ action: "queue", sessionId: "abc", worktree: false, reason: "" }, "割り込み", CWD);
  assert.deepEqual(args, ["queue", "--thread", "abc", "--message", "割り込み"]);
});

test("参照画像は -i で PROMPT より前に入る（キャラの一貫性用）", () => {
  const args = buildArgs(
    { action: "new", sessionId: null, worktree: false, reason: "" },
    "同じキャラで4面図",
    CWD,
    undefined,
    ["a.png", "b.png"]
  );
  assert.deepEqual(args, [
    "exec", "-C", CWD, "--json", "-i", "a.png", "-i", "b.png", "--", "同じキャラで4面図",
  ]);
  // プロンプトが最後であること（フラグが後ろに来ると引数として誤解釈される）
  assert.equal(args[args.length - 1], "同じキャラで4面図");
});

test("resume でも参照画像を渡せる", () => {
  const args = buildArgs(
    { action: "resume", sessionId: "abc", worktree: false, reason: "" },
    "続き",
    CWD,
    undefined,
    ["ref.png"]
  );
  assert.deepEqual(args, ["exec", "resume", "abc", "--json", "-i", "ref.png", "--", "続き"]);
});

test("queue は画像を渡しても -i を付けない（queue が受け付けないため）", () => {
  const args = buildArgs(
    { action: "queue", sessionId: "abc", worktree: false, reason: "" },
    "割り込み",
    CWD,
    undefined,
    ["ref.png"]
  );
  assert.deepEqual(args, ["queue", "--thread", "abc", "--message", "割り込み"]);
  assert.ok(!args.includes("-i"));
});

test("スキーマを渡すと --output-schema が入る", () => {
  const args = buildArgs(
    { action: "new", sessionId: null, worktree: false, reason: "" },
    "やって",
    CWD,
    "C:/tmp/s.json"
  );
  assert.ok(args.includes("--output-schema"));
  assert.ok(args.includes("C:/tmp/s.json"));
});

test("直近の依頼が逸れていても、セッション名が近ければ継続する", () => {
  // 実測で踏んだケース: 名前は「R-18フィルターの負荷を確認」でも
  // 直近発言は「じゃあZカップのビキニの女性」だった。名前も見ないと誤判定する。
  const d = decide({
    task: "R-18フィルターの負荷をもう少し詰めて",
    cwd: CWD,
    sessions: [ses({ name: "R-18フィルターの負荷を確認", lastUser: "じゃあZカップのビキニの女性" })],
    needResult: true,
    nowMs: NOW,
  });
  assert.equal(d.action, "resume");
});

test("名前も直近も離れていれば新規のまま", () => {
  const d = decide({
    task: "Unity のシェーダを書いて",
    cwd: CWD,
    sessions: [ses({ name: "R-18フィルターの負荷を確認", lastUser: "じゃあZカップのビキニの女性" })],
    needResult: true,
    nowMs: NOW,
  });
  assert.equal(d.action, "new");
});

/* ---- 実測で踏んだ2つの不具合への回帰テスト ---- */

test("フラグは PROMPT より前に置く（後置するとプロンプトが引数として解釈される）", () => {
  // 実測: `exec resume <id> "package.json の…" --json` で
  // `unexpected argument 'package.json' found` になった
  const args = buildArgs({ action: "resume", sessionId: "abc", worktree: false, reason: "" }, "a b c", CWD);
  assert.ok(args.indexOf("--json") < args.indexOf("a b c"), "--json が PROMPT より後ろにある");
  assert.equal(args[args.length - 1], "a b c", "PROMPT が末尾であるべき");
});

test("new / resume どちらもフラグが PROMPT より前", () => {
  for (const d of [
    { action: "new", sessionId: null, worktree: true, reason: "" },
    { action: "resume", sessionId: "x", worktree: false, reason: "" },
  ] as const) {
    const args = buildArgs(d, "タスク文", CWD, "C:/tmp/s.json");
    assert.equal(args[args.length - 1], "タスク文", `${d.action}: PROMPT が末尾でない`);
    assert.ok(args.indexOf("--output-schema") < args.length - 1);
  }
});

test("writer競合は検出して新規にフォールバックする", () => {
  const d = { action: "resume", sessionId: "abc", worktree: false, reason: "継続" } as const;
  const stderr = "Error: thread/resume failed: thread abc already has an active writer (code -32600)";
  assert.equal(isWriterConflict(stderr), true);
  const fb = fallbackToNew(d, stderr)!;
  assert.equal(fb.action, "new");
  assert.equal(fb.sessionId, null);
  assert.match(fb.reason, /新規に切り替え/);
});

test("関係ないエラーではフォールバックしない", () => {
  const d = { action: "resume", sessionId: "abc", worktree: false, reason: "" } as const;
  assert.equal(isWriterConflict("Error: network unreachable"), false);
  assert.equal(fallbackToNew(d, "Error: network unreachable"), null);
  // new の失敗はフォールバック対象外（無限に新規を作らない）
  assert.equal(fallbackToNew({ action: "new", sessionId: null, worktree: false, reason: "" }, "active writer"), null);
});
