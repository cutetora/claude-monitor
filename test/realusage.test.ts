import { test } from "node:test";
import assert from "node:assert/strict";
import { parseWindow, parseWeeklyScoped, mergeQuota } from "../src/data/realusage.ts";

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

test("Monitor を開いていなくても実測のリセット時刻を返し、実測が無ければ手動設定を使う", () => {
  const manual = { reset5hAt: 500, resetWeeklyAt: 0 };
  const real = { fiveHour: { utilization: 40, resetsAtMs: 1000 }, sevenDay: null, weeklyScoped: [], fetchedAt: 7 };
  assert.deepEqual(mergeQuota(real, null, manual, 9), { pct5h: 40, reset5hAt: 1000, src: "real", pctWeekly: null, resetWeeklyAt: null, atMs: 7 });
  assert.deepEqual(mergeQuota(undefined, null, manual, 9), { pct5h: null, reset5hAt: 500, src: "manual", pctWeekly: null, resetWeeklyAt: null, atMs: 9 });
});
