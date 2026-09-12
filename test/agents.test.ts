import { test } from "node:test";
import assert from "node:assert/strict";
import { deriveLabel } from "../src/data/agents.ts";

test("役割行があればそれを表示名にする", () => {
  const p = [
    "Iris = Windowsデスクトップの秘書アプリ。前提の長い説明…",
    "必ずReadせよ: i:/x/y.html",
    "あなたは操作性/アクセシビリティの専門家。当たり判定44px・状態表現を見よ。",
    "出力: 1)良い点 2)問題点 3)改善案",
  ].join("\n");
  assert.match(deriveLabel(p), /^あなたは操作性\/アクセシビリティの専門家/);
});

test("先頭行は使わない（並列エージェントが全部同じ名前になるため）", () => {
  const shared = "共通の前置き。ここは全エージェントで同一。";
  const a = deriveLabel(`${shared}\nあなたは可読性の審査員。`);
  const b = deriveLabel(`${shared}\nあなたは実装容易性の審査員。`);
  assert.notEqual(a, b);
});

test("役割行が無ければ最後の非空行を使う", () => {
  const p = "前置き\n\n参照: foo.md\n\nこのファイルのバグを直せ\n\n";
  assert.equal(deriveLabel(p), "このファイルのバグを直せ");
});

test("英語の You are / Role: も拾う", () => {
  assert.match(deriveLabel("preamble\nYou are a security reviewer.\ndo it"), /^You are a security reviewer/);
  assert.match(deriveLabel("preamble\nRole: perf auditor\ndo it"), /^Role: perf auditor/);
  assert.match(deriveLabel("前置き\n役割：レビュー担当\n実行"), /^役割：レビュー担当/);
});

test("空白は畳んで60字で切る", () => {
  const long = "あなたは" + "あ".repeat(100);
  assert.equal(deriveLabel(long).length, 60);
  assert.equal(deriveLabel("a   b\tc"), "a b c");
});

test("空プロンプトは空文字（呼び出し側が agentType にフォールバックする）", () => {
  assert.equal(deriveLabel(""), "");
  assert.equal(deriveLabel("\n\n  \n"), "");
});
