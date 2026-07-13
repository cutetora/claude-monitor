import { test } from "node:test";
import assert from "node:assert/strict";
import { extractHeadInfo } from "../src/data/bgtasks.ts";

test("マーカー抽出＋firstはマーカー行を除く", () => {
  const r = extractHeadInfo(["#TASK MusicGen起動", "[10:00] tick", "x"]);
  assert.equal(r.title, "MusicGen起動");
  assert.equal(r.first, "[10:00] tick");
});
test("コロン / 全角コロン / タブ区切り", () => {
  assert.equal(extractHeadInfo(["#TASK: A", "b"]).title, "A");
  assert.equal(extractHeadInfo(["#TASK：B", "c"]).title, "B");
  assert.equal(extractHeadInfo(["#TASK\tC", "d"]).title, "C");
});
test("マーカー無し→title空・first=先頭行（従来動作）", () => {
  const r = extractHeadInfo(["=== raw journal ===", "{}"]);
  assert.equal(r.title, "");
  assert.equal(r.first, "=== raw journal ===");
});
test("空入力は両方空", () => {
  const r = extractHeadInfo([]);
  assert.equal(r.title, "");
  assert.equal(r.first, "");
});
