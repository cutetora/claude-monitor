import { test } from "node:test";
import assert from "node:assert/strict";
import { computeSavings, sessionRows, zeroTok, type UsageRow } from "../src/data/savings.ts";
import { SessionState, ModelWindow } from "../src/data/flow.ts";

// package.json の既定と同じ形（キーは部分一致、長いキーが優先）
const PRICING = {
  "opus-5-5": { in: 4, out: 20, cacheWrite: 5, cacheRead: 0.2 },
  opus: { in: 5, out: 25, cacheWrite: 6.25, cacheRead: 0.5 },
  "sonnet-5": { in: 2, out: 10, cacheWrite: 2.5, cacheRead: 0.2 },
  "haiku-5-5": { in: 0.1, out: 0.5, cacheWrite: 0.125, cacheRead: 0.01 },
  default: { in: 2, out: 10, cacheWrite: 2.5, cacheRead: 0.2 },
};
const BASE = "claude-opus-5-5";
// cost.ts の rateFor と同じ「部分一致・長いキー優先・default」（cost.ts は素の node で読めないので、ここに写した）
const rateOf = (model: string, table: Record<string, (typeof PRICING)["opus"]> = PRICING) => {
  let best: (typeof PRICING)["opus"] | null = null;
  let len = -1;
  for (const k of Object.keys(table)) if (k !== "default" && model.includes(k) && k.length > len) [best, len] = [table[k], k.length];
  return best || table["default"] || null;
};
const M = 1_000_000;
const tok = (o: Partial<ReturnType<typeof zeroTok>>) => ({ ...zeroTok(), ...o });

test("Opus だけで動かした分は節約 0（baseline と同じ）", () => {
  const r = computeSavings([{ model: "claude-opus-5-5", tok: tok({ in: M, out: M }) }], rateOf, BASE)!;
  assert.equal(r.savedUsd, 0);
  assert.equal(r.baselineUsd, 24);
});

test("Haiku に回した分は、Opus でやった場合との差が節約になる", () => {
  // 入力 1M・出力 1M: Opus なら 4+20=24、Haiku なら 0.1+0.5=0.6
  const r = computeSavings([{ model: "claude-haiku-5-5", tok: tok({ in: M, out: M }) }], rateOf, BASE)!;
  assert.ok(Math.abs(r.savedUsd - 23.4) < 1e-9);
  assert.ok(Math.abs(r.savedRatio - 23.4 / 24) < 1e-9);
  assert.equal(r.parts[0].family, "haiku");
});

test("キャッシュ読みも種別ごとの単価で数える", () => {
  const r = computeSavings([{ model: "claude-sonnet-5-5", tok: tok({ cacheRead: M, cacheWrite: M }) }], rateOf, BASE)!;
  // baseline: 0.2+5=5.2、実際: 0.2+2.5=2.7
  assert.ok(Math.abs(r.baselineUsd - 5.2) < 1e-9);
  assert.ok(Math.abs(r.savedUsd - 2.5) < 1e-9);
});

test("相談役の分は baseline に入れず実費だけ引く（呼ぶほど節約は減る）", () => {
  const rows: UsageRow[] = [
    { model: "claude-sonnet-5-5", tok: tok({ out: M }) }, // baseline 20、実際 10
    { model: "claude-opus-5-5", tok: tok({ in: M }), advisor: true }, // 実費 4（baseline には入れない）
  ];
  const r = computeSavings(rows, rateOf, BASE)!;
  assert.equal(r.baselineUsd, 20);
  assert.equal(r.actualUsd, 14);
  assert.equal(r.savedUsd, 6);
  assert.ok(r.parts.some((p) => p.family === "advisor"));
});

test("相談役を使いすぎると節約はマイナスになる", () => {
  const rows: UsageRow[] = [
    { model: "claude-haiku-5-5", tok: tok({ out: M }) }, // baseline 20、実際 0.5
    { model: "claude-opus-5-5", tok: tok({ out: 2 * M }), advisor: true }, // 実費 40
  ];
  assert.ok(computeSavings(rows, rateOf, BASE)!.savedUsd < 0);
});

test("単価表に無いモデルは数えず unpriced に数える。baseline が引けなければ null", () => {
  const noDefault = { "opus-5-5": PRICING["opus-5-5"] };
  const r = computeSavings([{ model: "mystery-model", tok: tok({ in: 10 }) }], (m) => rateOf(m, noDefault), BASE)!;
  assert.equal(r.unpriced, 1);
  assert.equal(r.baselineUsd, 0);
  assert.equal(computeSavings([], (m) => rateOf(m, {}), BASE), null);
});

test("sessionRows: メイン・サブ・opus-advisor・advisor tool を分けて並べる", () => {
  const usage = new Map([["claude-sonnet-5-5", tok({ out: 100 })]]);
  const rows = sessionRows(
    usage,
    [
      { advisor: false, model: "claude-haiku-5-5", tokens: tok({ in: 50 }) },
      { advisor: true, model: "claude-opus-5-5", tokens: tok({ in: 70 }) },
    ],
    [{ model: "claude-opus-5-5", inputTokens: 30, outputTokens: 5 }]
  );
  assert.equal(rows.length, 4);
  assert.deepEqual(rows.map((r) => !!r.advisor), [false, false, true, true]);
});

test("SessionState は同じ message.id の応答を1回だけメインの消費に積む", () => {
  const st = new SessionState();
  const line = (content: unknown) =>
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-11-04T14:08:31.000Z",
      message: { id: "msg_1", model: "claude-sonnet-5-5", content, usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 300, cache_creation_input_tokens: 40 } },
    });
  st.apply([line([{ type: "text", text: "a" }]), line([{ type: "text", text: "b" }])]);
  assert.deepEqual(st.usage.get("claude-sonnet-5-5"), { in: 10, out: 20, cacheRead: 300, cacheWrite: 40 });
});

test("ModelWindow.usageRows は id で重複を除き、advisor の分を別行にする", () => {
  const w = new ModelWindow();
  const line = JSON.stringify({
    type: "assistant",
    timestamp: "2026-11-04T14:08:31.000Z",
    message: {
      id: "msg_9",
      model: "claude-sonnet-5-5",
      usage: {
        input_tokens: 4, output_tokens: 600, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200,
        iterations: [{ type: "advisor_message", model: "claude-opus-5-5", input_tokens: 4000, output_tokens: 300 }],
      },
    },
  });
  w.addLine(line, 0);
  w.addLine(line, 0);
  const rows = w.usageRows();
  assert.equal(rows.length, 2);
  const adv = rows.find((r) => r.advisor)!;
  assert.deepEqual(adv.tok, { in: 4000, out: 300, cacheRead: 0, cacheWrite: 0 });
  assert.equal(rows.find((r) => !r.advisor)!.tok.cacheRead, 1000);
});
