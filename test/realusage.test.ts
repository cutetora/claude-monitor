import { test } from "node:test";
import assert from "node:assert/strict";
import { parseWindow, parseWeeklyScoped } from "../src/data/realusage.ts";

test("parseWindow は utilization と resets_at を拾う", () => {
  const w = parseWindow({ utilization: 18, resets_at: "2026-07-12T07:40:00Z" });
  assert.equal(w?.utilization, 18);
  assert.ok(w?.resetsAtMs && w.resetsAtMs > 0);
});
test("parseWindow は utilization 無し/非オブジェクトを弾く", () => {
  assert.equal(parseWindow({ resets_at: "x" }), null);
  assert.equal(parseWindow(null), null);
  assert.equal(parseWindow(undefined), null);
});
test("parseWeeklyScoped は weekly_scoped(model付き)だけ拾う", () => {
  const s = parseWeeklyScoped([
    { kind: "weekly_all", percent: 15 },
    {
      kind: "weekly_scoped",
      percent: 7,
      resets_at: "2026-07-18T10:00:00Z",
      scope: { model: { display_name: "Fable" } },
    },
  ]);
  assert.equal(s.length, 1);
  assert.equal(s[0].label, "Fable");
  assert.equal(s[0].utilization, 7);
});
test("parseWeeklyScoped は非配列・model無しを無視", () => {
  assert.deepEqual(parseWeeklyScoped(null), []);
  assert.deepEqual(parseWeeklyScoped([{ kind: "weekly_scoped", percent: 5, scope: null }]), []);
});
