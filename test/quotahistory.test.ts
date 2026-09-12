import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { QuotaHistory, dayKeyOf } from "../src/data/quotahistory.ts";

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "cm-quota-"));
}
const DAY = 24 * 3600 * 1000;

test("最短間隔より短い連続記録は捨てる", () => {
  const h = new QuotaHistory(tmp());
  const t0 = Date.now();
  assert.equal(h.record({ c5: 10, c7: 1, x5: null, x7: null }, 5 * 60 * 1000, t0), true);
  assert.equal(h.record({ c5: 20, c7: 2, x5: null, x7: null }, 5 * 60 * 1000, t0 + 60 * 1000), false);
  assert.equal(h.record({ c5: 30, c7: 3, x5: null, x7: null }, 5 * 60 * 1000, t0 + 6 * 60 * 1000), true);
  h.dispose();
});

test("全部 null のサンプルは記録しない", () => {
  const h = new QuotaHistory(tmp());
  assert.equal(h.record({ c5: null, c7: null, x5: null, x7: null }, 0), false);
  h.dispose();
});

test("週ビュー: 枠消化率は平均、週次窓は最大", () => {
  const dir = tmp();
  const h = new QuotaHistory(dir);
  const now = Date.now();
  // 同じ日に 20% と 60% → 平均40%、週次は最大の 9%
  h.record({ c5: 20, c7: 4, x5: null, x7: null }, 0, now);
  h.record({ c5: 60, c7: 9, x5: null, x7: null }, 0, now);
  const r = h.rollup("week", { claude: 0, codex: 0 }, now);
  const today = r.points[r.points.length - 1];
  assert.equal(today.key, dayKeyOf(now));
  assert.equal(today.c5, 40);
  assert.equal(today.c7, 9);
  assert.equal(r.claude.avgUtil, 40);
  // maxUtil は日平均(40)ではなく生サンプルのピーク。プラン判定はピークで決まるので、
  // 日単位に丸めた後の値を使うと山が消えて「Proで足りる」と誤判定してしまう。
  assert.equal(r.claude.maxUtil, 60);
  assert.equal(r.claude.weeklyPeak, 9);
  h.dispose();
});

test("元取り倍率 = API換算$ ÷ 期間按分したプラン$", () => {
  const h = new QuotaHistory(tmp());
  const now = Date.now();
  h.record({ c5: 50, c7: 5, x5: null, x7: null }, 0, now);
  h.setDayTokens("claude", dayKeyOf(now), 1_000_000, 70, false);
  // 週(7日) × $100/月 ÷ 30日 = $23.33 → 70 / 23.33 = 3.0
  const r = h.rollup("week", { claude: 100, codex: 0 }, now);
  assert.equal(Math.round(r.claude.planUsd * 100) / 100, 23.33);
  assert.equal(Math.round(r.claude.ratio! * 10) / 10, 3);
  h.dispose();
});

test("プラン月額0なら倍率は null（0除算にしない）", () => {
  const h = new QuotaHistory(tmp());
  const now = Date.now();
  h.record({ c5: 1, c7: 1, x5: null, x7: null }, 0, now);
  const r = h.rollup("week", { claude: 0, codex: 0 }, now);
  assert.equal(r.claude.ratio, null);
  h.dispose();
});

test("サンプルが無い期間は empty / avgUtil は null", () => {
  const h = new QuotaHistory(tmp());
  const r = h.rollup("month", { claude: 100, codex: 0 });
  assert.equal(r.points.length, 30);
  assert.ok(r.points.every((p) => p.empty));
  assert.equal(r.claude.avgUtil, null);
  assert.equal(r.since, null);
  h.dispose();
});

test("ログ由来のトークンだけの日は est（%は復元できない）", () => {
  const h = new QuotaHistory(tmp());
  const now = Date.now();
  const past = dayKeyOf(now - 3 * DAY);
  h.setDayTokens("claude", past, 500_000, 12, true);
  const r = h.rollup("week", { claude: 100, codex: 0 }, now);
  const p = r.points.find((x) => x.key === past)!;
  assert.equal(p.est, true);
  assert.equal(p.c5, null); // %履歴は無い
  assert.equal(p.ctok, 500_000);
  assert.equal(p.empty, false);
  h.dispose();
});

test("実サンプルが入った日は est を落とす", () => {
  const h = new QuotaHistory(tmp());
  const now = Date.now();
  const today = dayKeyOf(now);
  h.setDayTokens("claude", today, 1, 1, true);
  h.record({ c5: 10, c7: 1, x5: null, x7: null }, 0, now);
  const r = h.rollup("week", { claude: 100, codex: 0 }, now);
  assert.equal(r.points[r.points.length - 1].est, false);
  h.dispose();
});

test("半年は6点・1年は12点で月単位に畳む", () => {
  const h = new QuotaHistory(tmp());
  const now = Date.now();
  h.record({ c5: 30, c7: 3, x5: 70, x7: 7 }, 0, now);
  const half = h.rollup("halfyear", { claude: 100, codex: 200 }, now);
  const year = h.rollup("year", { claude: 100, codex: 200 }, now);
  assert.equal(half.points.length, 6);
  assert.equal(year.points.length, 12);
  const cur = half.points[half.points.length - 1];
  assert.equal(cur.c5, 30);
  assert.equal(cur.x5, 70);
  assert.match(cur.key, /^\d{4}-\d{2}$/);
  h.dispose();
});

test("1日ビューは24点・1時間刻み", () => {
  const h = new QuotaHistory(tmp());
  const now = Date.now();
  h.record({ c5: 42, c7: 4, x5: null, x7: null }, 0, now);
  const r = h.rollup("day", { claude: 100, codex: 0 }, now);
  assert.equal(r.points.length, 24);
  assert.equal(r.points[23].c5, 42);
  assert.ok(r.points[0].empty);
  h.dispose();
});

test("45日より古い生サンプルは間引く（日次集計は残る）", () => {
  const dir = tmp();
  const h = new QuotaHistory(dir);
  const now = Date.now();
  h.record({ c5: 5, c7: 1, x5: null, x7: null }, 0, now - 60 * DAY);
  h.record({ c5: 6, c7: 1, x5: null, x7: null }, 0, now);
  h.flush();
  h.pruneSamples(now);
  const lines = fs
    .readFileSync(path.join(dir, "quota-samples.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean);
  assert.equal(lines.length, 1);
  assert.equal(h.since(), dayKeyOf(now - 60 * DAY)); // 日次集計は消えない
  h.dispose();
});

test("再読み込みしても日次集計が残る", () => {
  const dir = tmp();
  const now = Date.now();
  const a = new QuotaHistory(dir);
  a.record({ c5: 33, c7: 3, x5: null, x7: null }, 0, now);
  a.dispose(); // flush
  const b = new QuotaHistory(dir);
  const r = b.rollup("week", { claude: 100, codex: 0 }, now);
  assert.equal(r.points[r.points.length - 1].c5, 33);
  b.dispose();
});

test("ヒストグラムが貯まる（別プラン換算の材料）", () => {
  const h = new QuotaHistory(tmp());
  const now = Date.now();
  h.record({ c5: 12, c7: 1, x5: null, x7: null }, 0, now); // バケット2 (10-15%)
  h.record({ c5: 12, c7: 1, x5: null, x7: null }, 0, now);
  h.record({ c5: 97, c7: 9, x5: null, x7: null }, 0, now); // バケット19 (95-100%)
  h.record({ c5: 120, c7: 9, x5: null, x7: null }, 0, now); // 100%超バケット
  const r = h.rollup("week", { claude: 100, codex: 0 }, now);
  const hist = r.claude.hist!;
  assert.equal(hist.length, 21);
  assert.equal(hist[2], 2);
  assert.equal(hist[19], 1);
  assert.equal(hist[20], 1);
  assert.equal(hist.reduce((a, b) => a + b, 0), 4);
  h.dispose();
});

test("ヒストグラムは期間内の日をまたいで合算される", () => {
  const h = new QuotaHistory(tmp());
  const now = Date.now();
  h.record({ c5: 30, c7: 3, x5: null, x7: null }, 0, now - 2 * DAY);
  h.record({ c5: 30, c7: 3, x5: null, x7: null }, 0, now);
  const r = h.rollup("week", { claude: 100, codex: 0 }, now);
  assert.equal(r.claude.hist!.reduce((a, b) => a + b, 0), 2);
  h.dispose();
});

test("期間外の古い日はヒストグラムにもピークにも入らない", () => {
  const h = new QuotaHistory(tmp());
  const now = Date.now();
  h.record({ c5: 99, c7: 9, x5: null, x7: null }, 0, now - 20 * DAY); // 週の外
  h.record({ c5: 10, c7: 1, x5: null, x7: null }, 0, now);
  const week = h.rollup("week", { claude: 100, codex: 0 }, now);
  assert.equal(week.claude.maxUtil, 10);
  assert.equal(week.claude.hist!.reduce((a, b) => a + b, 0), 1);
  // 1ヶ月ビューなら両方入る
  const month = h.rollup("month", { claude: 100, codex: 0 }, now);
  assert.equal(month.claude.maxUtil, 99);
  assert.equal(month.claude.hist!.reduce((a, b) => a + b, 0), 2);
  h.dispose();
});

test("サンプルが無ければ hist / weeklyPeak は null", () => {
  const h = new QuotaHistory(tmp());
  const r = h.rollup("week", { claude: 100, codex: 0 });
  assert.equal(r.claude.hist, null);
  assert.equal(r.claude.weeklyPeak, null);
  assert.equal(r.claude.maxUtil, null);
  h.dispose();
});
