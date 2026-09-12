import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { RoutingLog, DEFAULT_RULES, routeFor, MIN_SAMPLES } from "../src/data/routing.ts";

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "cm-route-"));
}
const RULES = DEFAULT_RULES;

test("分野キーから推奨と根拠を引ける", () => {
  const r = routeFor("security", RULES)!;
  assert.equal(r.recommend, "codex");
  assert.equal(r.confidence, "high");
  assert.match(r.basis, /ExploitBench/);
  assert.equal(routeFor("そんな分野ない", RULES), null);
});

test("全ルールに根拠と確度が入っている（「なんとなく」を混ぜない）", () => {
  for (const r of RULES) {
    assert.ok(r.basis.length > 5, `${r.key} に根拠が無い`);
    assert.ok(["high", "medium", "low"].includes(r.confidence), r.key);
    assert.ok(["claude", "codex"].includes(r.recommend), r.key);
  }
});

test("記録して読み戻せる", () => {
  const l = new RoutingLog(tmp());
  const e = l.add("bugfix", "ログインが落ちる件", "claude", "table:bugfix");
  const back = l.read();
  assert.equal(back.length, 1);
  assert.equal(back[0].id, e.id);
  assert.equal(back[0].verdict, null);
});

test("評価は追記で上書きされる（同じidは後勝ち）", () => {
  const l = new RoutingLog(tmp());
  const e = l.add("math", "計算量を詰める", "codex", "table:math");
  assert.equal(l.evaluate(e.id, "win"), true);
  const back = l.read();
  assert.equal(back.length, 1, "同じidが2件に増えてはいけない");
  assert.equal(back[0].verdict, "win");
  assert.ok(back[0].verdictAt);
});

test("存在しないidの評価は false", () => {
  const l = new RoutingLog(tmp());
  assert.equal(l.evaluate("nope", "win"), false);
});

test("的中率は win / 評価済み", () => {
  const l = new RoutingLog(tmp());
  const a = l.add("bugfix", "t1", "claude", "x");
  const b = l.add("bugfix", "t2", "claude", "x");
  const c = l.add("bugfix", "t3", "claude", "x");
  l.evaluate(a.id, "win");
  l.evaluate(b.id, "win");
  l.evaluate(c.id, "lose");
  const s = l.summarize(RULES);
  const d = s.rules.find((r) => r.key === "bugfix")!;
  assert.equal(d.evaluated, 3);
  assert.equal(d.win, 2);
  assert.equal(d.lose, 1);
  assert.equal(Math.round(d.hitRate! * 100), 67);
});

test("lose は「もう片方が良かった」として実測に効く", () => {
  const l = new RoutingLog(tmp());
  // bugfix の表推奨は claude。claude に振って全部 lose なら実測は codex
  for (let i = 0; i < MIN_SAMPLES; i++) {
    const e = l.add("bugfix", `t${i}`, "claude", "x");
    l.evaluate(e.id, "lose");
  }
  const d = l.summarize(RULES).rules.find((r) => r.key === "bugfix")!;
  assert.equal(d.measured, "codex");
  assert.equal(d.conflict, true, "表(claude)と実測(codex)が食い違っているはず");
});

test("件数が足りなければ実測は確定しない（偶然で表を覆さない）", () => {
  const l = new RoutingLog(tmp());
  for (let i = 0; i < MIN_SAMPLES - 1; i++) {
    const e = l.add("bugfix", `t${i}`, "claude", "x");
    l.evaluate(e.id, "lose");
  }
  const d = l.summarize(RULES).rules.find((r) => r.key === "bugfix")!;
  assert.equal(d.measured, null);
  assert.equal(d.conflict, false);
});

test("実測が表と一致していれば conflict は立たない", () => {
  const l = new RoutingLog(tmp());
  for (let i = 0; i < MIN_SAMPLES; i++) {
    const e = l.add("bugfix", `t${i}`, "claude", "x");
    l.evaluate(e.id, "win");
  }
  const d = l.summarize(RULES).rules.find((r) => r.key === "bugfix")!;
  assert.equal(d.measured, "claude");
  assert.equal(d.conflict, false);
});

test("draw はどちらの点にもならない", () => {
  const l = new RoutingLog(tmp());
  for (let i = 0; i < 10; i++) {
    const e = l.add("docs", `t${i}`, "claude", "x");
    l.evaluate(e.id, "draw");
  }
  const d = l.summarize(RULES).rules.find((r) => r.key === "docs")!;
  assert.equal(d.draw, 10);
  assert.equal(d.measured, null, "引き分けだけでは推奨を決められない");
  assert.equal(d.hitRate, 0);
});

test("引き分けで拮抗した時も実測は確定しない", () => {
  const l = new RoutingLog(tmp());
  for (let i = 0; i < 3; i++) {
    const w = l.add("webapp", `w${i}`, "codex", "x");
    l.evaluate(w.id, "win");
  }
  for (let i = 0; i < 3; i++) {
    const x = l.add("webapp", `l${i}`, "codex", "x");
    l.evaluate(x.id, "lose");
  }
  const d = l.summarize(RULES).rules.find((r) => r.key === "webapp")!;
  assert.equal(d.measured, null, "3対3なら決められない");
});

test("未評価は pending に出る（新しい順）", () => {
  const l = new RoutingLog(tmp());
  const a = l.add("bugfix", "古い", "claude", "x", 1000);
  const b = l.add("bugfix", "新しい", "claude", "x", 2000);
  l.evaluate(a.id, "win");
  const s = l.summarize(RULES);
  assert.equal(s.pending.length, 1);
  assert.equal(s.pending[0].id, b.id);
  assert.equal(s.totalLogged, 2);
  assert.equal(s.totalEvaluated, 1);
});

test("記録が無ければ全部ゼロ／null で落ちない", () => {
  const s = new RoutingLog(tmp()).summarize(RULES);
  assert.equal(s.totalLogged, 0);
  assert.equal(s.hitRate, null);
  assert.ok(s.rules.every((r) => r.total === 0 && r.measured === null && !r.conflict));
});

test("壊れた行は捨てて残りを読む", () => {
  const d = tmp();
  const l = new RoutingLog(d);
  l.add("math", "ok", "codex", "x");
  fs.appendFileSync(path.join(d, "routing-log.jsonl"), "{壊れてる\n", "utf8");
  assert.equal(l.read().length, 1);
});

/* ---- 機能の有無で決まる項目 ---- */

test("排他的機能は集計対象に入れない（どちらが正しいか問えないので）", () => {
  const l = new RoutingLog(tmp());
  const s = l.summarize(RULES);
  assert.ok(s.rules.every((r) => !r.exclusive), "rules に排他が混ざっている");
  assert.ok(s.exclusive.length > 0, "排他リストが空");
  assert.ok(s.exclusive.every((r) => r.exclusive === true));
});

test("画像生成は Codex 推奨だが排他ではない（Claude も MCP で可能）", () => {
  const r = routeFor("image-gen", RULES)!;
  assert.equal(r.recommend, "codex");
  assert.notEqual(r.exclusive, true, "MCPを入れれば Claude でもできるので排他ではない");
  // 実機(codex 0.154.0)で確認した組み込みskillとモデル名を根拠に残す
  assert.match(r.basis, /imagegen/);
  assert.match(r.basis, /gpt-image-2/);
  assert.match(r.basis, /GPT-Image-2\.5/);
  assert.match(r.basis, /MCP/, "Claude 側の手段にも触れる（選ばない理由として）");
});

test("片側限定と断定するのは検証できた mcp-server だけ", () => {
  const excl = RULES.filter((r) => r.exclusive);
  assert.deepEqual(excl.map((r) => r.key), ["mcp-server"]);
  assert.equal(excl[0].recommend, "claude");
});

test("skill / hook / subagent は Claude 専用ではない（Codex にもある）", () => {
  // 2026-09-12 に codex 0.154.0 で確認。思い込みで表に復活させないための番人。
  for (const k of ["skill-hook", "multi-agent"]) {
    assert.equal(routeFor(k, RULES), null, `${k} を片側限定として表に戻してはいけない`);
  }
});

test("排他項目の記録が混ざっても集計を壊さない", () => {
  const l = new RoutingLog(tmp());
  // mcp-server は選択の余地が無い＝集計対象外
  const e = l.add("mcp-server", "MCPサーバーとして公開する", "claude", "manual");
  l.evaluate(e.id, "win");
  const s = l.summarize(RULES);
  // 台帳には残るが、分野別集計には現れない
  assert.equal(s.totalLogged, 1);
  assert.ok(!s.rules.some((r) => r.key === "mcp-server"));
});

test("ゲーム画像は汎用の画像生成と分ける", () => {
  const g = routeFor("game-asset", RULES)!;
  const i = routeFor("image-gen", RULES)!;
  // ゲーム用途は透過・複数枚の統一・指定サイズが要件になるので別分野にした
  assert.equal(g.recommend, "codex");
  assert.equal(g.confidence, "high");
  assert.match(g.basis, /透過/);
  assert.notEqual(g.exclusive, true);
  // 汎用もユーザー指定で GPT系(Codex)に固定。選好が根拠なので確度 high
  assert.equal(i.recommend, "codex");
  assert.equal(i.confidence, "high");
  assert.match(i.basis, /ユーザー指定/);
});
