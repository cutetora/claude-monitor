import { test } from "node:test";
import assert from "node:assert/strict";
import { extractCodexWindows } from "../src/data/codexparse.ts";

// 固定時刻。resets_in_seconds の絶対時刻化を検証するため。
const NOW = Date.parse("2026-09-12T12:00:00Z");

test("app-server 形式 (camelCase / rateLimits)", () => {
  const r = extractCodexWindows(
    {
      rateLimits: {
        primary: { usedPercent: 37.5, windowDurationMins: 300, resetsAt: "2026-09-12T14:00:00Z" },
        secondary: { usedPercent: 8, windowDurationMins: 10080, resetsAt: "2026-09-19T09:00:00Z" },
      },
    },
    NOW
  );
  assert.ok(r);
  assert.equal(r!.primary!.utilization, 37.5);
  assert.equal(r!.primary!.windowMinutes, 300);
  assert.equal(r!.primary!.resetsAtMs, Date.parse("2026-09-12T14:00:00Z"));
  assert.equal(r!.secondary!.utilization, 8);
});

test("rollout 形式 (snake_case / resets_in_seconds)", () => {
  const r = extractCodexWindows(
    {
      rate_limits: {
        primary: { used_percent: 12, window_minutes: 300, resets_in_seconds: 3600 },
        secondary: { used_percent: 3, window_minutes: 10080, resets_in_seconds: 7200 },
      },
    },
    NOW
  );
  assert.ok(r);
  assert.equal(r!.primary!.utilization, 12);
  assert.equal(r!.primary!.resetsAtMs, NOW + 3600 * 1000);
  assert.equal(r!.secondary!.resetsAtMs, NOW + 7200 * 1000);
});

test("wham/usage 形式 (rate_limit + *_window)", () => {
  const r = extractCodexWindows(
    {
      account: { plan_type: "pro" },
      rate_limit: {
        primary_window: { used_percent: 55 },
        secondary_window: { used_percent: 21 },
      },
    },
    NOW
  );
  assert.ok(r);
  assert.equal(r!.primary!.utilization, 55);
  assert.equal(r!.secondary!.utilization, 21);
});

test("深い入れ子でも見つける（キー名が動いた時の保険）", () => {
  const r = extractCodexWindows(
    { data: { account: { usage: { primary: { utilization: 9 }, secondary: { utilization: 1 } } } } },
    NOW
  );
  assert.ok(r);
  assert.equal(r!.primary!.utilization, 9);
});

test("週次だけ返る期間がある（secondary のみ）", () => {
  const r = extractCodexWindows({ rateLimits: { primary: null, secondary: { usedPercent: 44 } } }, NOW);
  assert.ok(r);
  assert.equal(r!.primary, null);
  assert.equal(r!.secondary!.utilization, 44);
});

test("rate_limits が null なら null を返す（rollout の既知の欠損）", () => {
  assert.equal(extractCodexWindows({ payload: { type: "token_count", rate_limits: null } }, NOW), null);
});

test("%が無いオブジェクトは窓とみなさない", () => {
  assert.equal(extractCodexWindows({ rateLimits: { primary: { windowMinutes: 300 } } }, NOW), null);
});

test("0..100 に丸める", () => {
  const r = extractCodexWindows({ rateLimits: { primary: { usedPercent: 130 } } }, NOW);
  assert.equal(r!.primary!.utilization, 100);
});

test("epoch秒 / ミリ秒 のどちらの resets_at も解釈する", () => {
  const sec = extractCodexWindows({ rateLimits: { primary: { usedPercent: 1, resetsAt: 1789000000 } } }, NOW);
  const ms = extractCodexWindows({ rateLimits: { primary: { usedPercent: 1, resetsAt: 1789000000000 } } }, NOW);
  assert.equal(sec!.primary!.resetsAtMs, 1789000000000);
  assert.equal(ms!.primary!.resetsAtMs, 1789000000000);
});

test("オブジェクトでなければ null", () => {
  assert.equal(extractCodexWindows(null, NOW), null);
  assert.equal(extractCodexWindows("x", NOW), null);
});
