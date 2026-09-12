import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { collectCodexUsage, collectCodexDaily, dayKey } from "../src/data/codexusage.ts";

/** rollout JSONL を1本でっちあげる。ts は ISO 文字列。 */
function writeRollout(
  codexDir: string,
  whenMs: number,
  rows: Array<{ ts: number; totals: Record<string, number>; model?: string }>
) {
  const d = new Date(whenMs);
  const p = (n: number) => String(n).padStart(2, "0");
  const dir = path.join(
    codexDir,
    "sessions",
    String(d.getFullYear()),
    p(d.getMonth() + 1),
    p(d.getDate())
  );
  fs.mkdirSync(dir, { recursive: true });
  const lines = rows.map((r) =>
    JSON.stringify({
      timestamp: new Date(r.ts).toISOString(),
      type: "event_msg",
      payload: {
        type: "token_count",
        ...(r.model ? { model: r.model } : {}),
        info: { total_token_usage: r.totals },
        rate_limits: null,
      },
    })
  );
  const file = path.join(dir, `rollout-${whenMs}-${Math.random().toString(16).slice(2)}.jsonl`);
  fs.writeFileSync(file, lines.join("\n") + "\n", "utf8");
  return file;
}

function tmpCodex(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "cm-codex-"));
}

test("total_token_usage は累計なので増分で数える（二重計上しない）", () => {
  const dir = tmpCodex();
  const now = Date.now();
  writeRollout(dir, now, [
    { ts: now - 60_000, totals: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 50, total_tokens: 150 }, model: "gpt-5.6-terra" },
    { ts: now - 30_000, totals: { input_tokens: 300, cached_input_tokens: 0, output_tokens: 120, total_tokens: 420 } },
  ]);
  const u = collectCodexUsage(dir);
  // 累計420が最終値。単純合計なら 570 になってしまう。
  assert.equal(u.weekly.total, 420);
  assert.equal(u.weekly.effective, 420); // input200+100 + output50+70
  assert.equal(u.weekly.byModel["gpt-5.6-terra"], 420);
});

test("レート制限だけの再送（累計が同じ行）は0として無視する", () => {
  const dir = tmpCodex();
  const now = Date.now();
  writeRollout(dir, now, [
    { ts: now - 60_000, totals: { input_tokens: 100, output_tokens: 50, total_tokens: 150 } },
    { ts: now - 50_000, totals: { input_tokens: 100, output_tokens: 50, total_tokens: 150 } },
    { ts: now - 40_000, totals: { input_tokens: 100, output_tokens: 50, total_tokens: 150 } },
  ]);
  assert.equal(collectCodexUsage(dir).weekly.total, 150);
});

test("input_tokens はキャッシュ込みなので実入力は引き算で出す", () => {
  const dir = tmpCodex();
  const now = Date.now();
  writeRollout(dir, now, [
    { ts: now - 10_000, totals: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 200, total_tokens: 1200 } },
  ]);
  const u = collectCodexUsage(dir);
  assert.equal(u.weekly.input, 200); // 1000 - 800
  assert.equal(u.weekly.cacheRead, 800);
  assert.equal(u.weekly.output, 200);
  assert.equal(u.weekly.effective, 400); // キャッシュ読みは実効に含めない
});

test("5時間窓 / 今日 / 週間 が時刻で振り分けられる", () => {
  const dir = tmpCodex();
  const now = Date.now();
  const sixHoursAgo = now - 6 * 3600 * 1000;
  writeRollout(dir, sixHoursAgo, [
    { ts: sixHoursAgo, totals: { input_tokens: 1000, output_tokens: 0, total_tokens: 1000 } },
  ]);
  writeRollout(dir, now, [
    { ts: now - 60_000, totals: { input_tokens: 500, output_tokens: 0, total_tokens: 500 } },
  ]);
  const u = collectCodexUsage(dir);
  assert.equal(u.weekly.total, 1500);
  assert.equal(u.window5h.total, 500); // 6時間前のぶんは窓の外
  assert.equal(u.last1h.total, 500);
  assert.equal(u.sessions, 2);
});

test("7日より古いファイルは読まない", () => {
  const dir = tmpCodex();
  const old = Date.now() - 20 * 24 * 3600 * 1000;
  const f = writeRollout(dir, old, [
    { ts: old, totals: { input_tokens: 9999, output_tokens: 1, total_tokens: 10000 } },
  ]);
  fs.utimesSync(f, new Date(old), new Date(old)); // mtime も過去にする
  assert.equal(collectCodexUsage(dir).weekly.total, 0);
});

test("日別集計は日付キーで分かれる", () => {
  const dir = tmpCodex();
  const now = Date.now();
  const yesterday = now - 24 * 3600 * 1000;
  writeRollout(dir, yesterday, [
    { ts: yesterday, totals: { input_tokens: 100, output_tokens: 0, total_tokens: 100 } },
  ]);
  writeRollout(dir, now, [{ ts: now, totals: { input_tokens: 700, output_tokens: 0, total_tokens: 700 } }]);
  const daily = collectCodexDaily(now - 3 * 24 * 3600 * 1000, dir);
  assert.equal(daily[dayKey(yesterday)].total, 100);
  assert.equal(daily[dayKey(now)].total, 700);
});

test("ログが1本も無くても落ちない", () => {
  const u = collectCodexUsage(tmpCodex());
  assert.equal(u.weekly.total, 0);
  assert.equal(u.sessions, 0);
  assert.equal(u.ratePerHour, 0);
});

test("壊れた行は捨てて残りを数える", () => {
  const dir = tmpCodex();
  const now = Date.now();
  const d = new Date(now);
  const p = (n: number) => String(n).padStart(2, "0");
  const sub = path.join(dir, "sessions", String(d.getFullYear()), p(d.getMonth() + 1), p(d.getDate()));
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(
    path.join(sub, "rollout-broken.jsonl"),
    '{"token_count" broken json\n' +
      JSON.stringify({
        timestamp: new Date(now).toISOString(),
        payload: { type: "token_count", info: { total_token_usage: { input_tokens: 42, output_tokens: 0, total_tokens: 42 } } },
      }) +
      "\n",
    "utf8"
  );
  assert.equal(collectCodexUsage(dir).weekly.total, 42);
});
