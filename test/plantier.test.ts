import { test } from "node:test";
import assert from "node:assert/strict";
import {
  detectTier,
  tierByKey,
  convertUtil,
  evaluateTiers,
  recommendTier,
  tiersFor,
} from "../src/data/plantier.ts";

const CL = (k: string) => tiersFor("claude").find((t) => t.key === k)!;

test("Claude: rateLimitTier から階層を判定", () => {
  assert.equal(detectTier("claude", "default_claude_max_5x")!.key, "max5");
  assert.equal(detectTier("claude", "max_20x")!.key, "max20");
  assert.equal(detectTier("claude", "pro")!.key, "pro");
  // 倍率表記なしの max は 5x 扱い
  assert.equal(detectTier("claude", "claude_max")!.key, "max5");
  assert.equal(detectTier("claude", ""), null);
});

test("Codex: plan_type から階層を判定（pro は安全側で 20x）", () => {
  assert.equal(detectTier("codex", "plus")!.key, "plus");
  assert.equal(detectTier("codex", "pro")!.key, "pro20");
  assert.equal(detectTier("codex", "pro_5x")!.key, "pro5");
  assert.equal(detectTier("codex", "business")!.key, "pro5");
});

test("設定キーでの明示指定が使える", () => {
  assert.equal(tierByKey("claude", "max20")!.multiplier, 20);
  assert.equal(tierByKey("claude", "auto"), null);
  assert.equal(tierByKey("claude", "nope"), null);
});

test("使用率は倍率でスケールする（Max 5x の40% = Pro の200%）", () => {
  assert.equal(convertUtil(40, CL("max5"), CL("pro")), 200);
  assert.equal(convertUtil(40, CL("max5"), CL("max20")), 10);
  assert.equal(convertUtil(40, CL("max5"), CL("max5")), 40);
});

/** 5%刻み21バケットのヒストグラムを作る。値は「その使用率のサンプルが何個あったか」。 */
function hist(pairs: Array<[number, number]>): number[] {
  const h = new Array(21).fill(0);
  for (const [util, n] of pairs) {
    const i = util >= 100 ? 20 : Math.min(19, Math.floor(util / 5));
    h[i] += n;
  }
  return h;
}

test("Max 5x で常時40% → Pro では全部超過、Max 20x は余裕", () => {
  const v = evaluateTiers(
    "claude",
    CL("max5"),
    { avgUtil: 40, maxUtil: 40, hist: hist([[40, 100]]) },
    110,
    0.1
  );
  const pro = v.find((x) => x.key === "pro")!;
  const max5 = v.find((x) => x.key === "max5")!;
  const max20 = v.find((x) => x.key === "max20")!;

  assert.equal(pro.maxUtil, 200);
  assert.equal(pro.sufficient, false);
  assert.equal(pro.blockedRatio, 1); // 全サンプルが Pro 換算で100%超

  assert.equal(max5.sufficient, true);
  assert.equal(max5.current, true);
  assert.equal(max5.monthlyUsd, 110); // 現プランはユーザー指定の実額を尊重

  assert.equal(max20.maxUtil, 10);
  assert.equal(max20.sufficient, true);
  assert.equal(max20.blockedRatio, 0);
});

test("軽い使い方なら Pro で足りると出る", () => {
  const v = evaluateTiers(
    "claude",
    CL("max5"),
    { avgUtil: 5, maxUtil: 12, hist: hist([[5, 90], [12, 10]]) },
    110,
    0.1
  );
  const pro = v.find((x) => x.key === "pro")!;
  assert.equal(pro.maxUtil, 60); // 12 × 5
  assert.equal(pro.sufficient, true);
  assert.equal(pro.blockedRatio, 0);
  assert.equal(recommendTier(v)!.key, "pro"); // 足りる中で一番安い
});

test("たまに超える場合は blockedRatio が中間値になる", () => {
  // Max 5x で 90% が10回、10% が90回 → Pro換算では 90%×5=450% が10回だけ超過
  const v = evaluateTiers(
    "claude",
    CL("max5"),
    { avgUtil: 18, maxUtil: 90, hist: hist([[90, 10], [10, 90]]) },
    110,
    0.1
  );
  const pro = v.find((x) => x.key === "pro")!;
  assert.equal(pro.sufficient, false);
  // Pro のしきい値は元の使用率 20%。10%のバケット(代表値12.5%)は下回るので超過は10個
  assert.equal(Math.round(pro.blockedRatio! * 100), 10);
});

test("推奨は「足りる中で一番安い」。全部足りなければ最上位", () => {
  const heavy = evaluateTiers(
    "claude",
    CL("max20"),
    { avgUtil: 80, maxUtil: 150, hist: hist([[100, 50]]) },
    220,
    0.1
  );
  assert.equal(recommendTier(heavy)!.key, "max20");
  assert.equal(heavy.find((x) => x.key === "max20")!.sufficient, false);
});

test("現プラン不明なら換算しない（誤判定させない）", () => {
  const v = evaluateTiers("claude", null, { avgUtil: 40, maxUtil: 40, hist: hist([[40, 10]]) }, 0, 0.1);
  assert.ok(v.every((x) => x.maxUtil === null && x.sufficient === null));
  assert.equal(recommendTier(v), null);
});

test("ヒストグラムが無い古いデータでも平均・ピークは出る", () => {
  const v = evaluateTiers("claude", CL("max5"), { avgUtil: 40, maxUtil: 60, hist: null }, 110, 0.1);
  const pro = v.find((x) => x.key === "pro")!;
  assert.equal(pro.maxUtil, 300);
  assert.equal(pro.blockedRatio, null);
  assert.equal(pro.sufficient, false);
});

test("他プランの月額は定価＋税で見積もる", () => {
  const v = evaluateTiers("claude", CL("max5"), { avgUtil: 1, maxUtil: 1, hist: null }, 110, 0.1);
  assert.equal(v.find((x) => x.key === "pro")!.monthlyUsd, 22); // 20 × 1.1
  assert.equal(v.find((x) => x.key === "max20")!.monthlyUsd, 220);
});

/* ---- 1ヶ月予測 ---- */
import { projectMonthly, projectLinear } from "../src/data/plantier.ts";

test("観測30日以上なら外挿しない（実測がそのまま答え）", () => {
  const p = projectMonthly({ avgUtil: 20, maxUtil: 55, hist: hist([[20, 100], [55, 5]]) }, 30);
  assert.equal(p.maxUtil, 55);
  assert.equal(p.confidence, "good");
});

test("観測が短いほどピークを高く見積もる", () => {
  const st = { avgUtil: 20, maxUtil: 55, hist: hist([[20, 100], [55, 5]]) };
  const d14 = projectMonthly(st, 14).maxUtil!;
  const d7 = projectMonthly(st, 7).maxUtil!;
  const d3 = projectMonthly(st, 3).maxUtil!;
  assert.ok(d14 >= 55);
  assert.ok(d7 > d14, `7日(${d7}) は 14日(${d14}) より高いはず`);
  assert.ok(d3 > d7, `3日(${d3}) は 7日(${d7}) より高いはず`);
});

test("予測ピークは実測を下回らない", () => {
  const p = projectMonthly({ avgUtil: 50, maxUtil: 50, hist: hist([[50, 50]]) }, 2);
  assert.ok(p.maxUtil! >= 50);
});

test("信頼度は観測日数で決まる", () => {
  const st = { avgUtil: 10, maxUtil: 30, hist: hist([[10, 50], [30, 3]]) };
  assert.equal(projectMonthly(st, 1).confidence, "none");
  assert.equal(projectMonthly(st, 3).confidence, "weak");
  assert.equal(projectMonthly(st, 7).confidence, "fair");
  assert.equal(projectMonthly(st, 20).confidence, "good");
});

test("材料が無ければ実測のまま返す", () => {
  assert.equal(projectMonthly({ avgUtil: null, maxUtil: null, hist: null }, 5).maxUtil, null);
  assert.equal(projectMonthly({ avgUtil: 1, maxUtil: 1, hist: null }, 0).confidence, "none");
});

test("予測ピークでプラン判定が変わりうる（実測では足りるが予測では足りない）", () => {
  // Max 5x で実測ピーク19% → Pro換算95%でギリ足りる。予測で上振れすると足りなくなる。
  const st = { avgUtil: 5, maxUtil: 19, hist: hist([[5, 200], [19, 2]]) };
  const actual = evaluateTiers("claude", CL("max5"), st, 110, 0.1);
  const proj = evaluateTiers("claude", CL("max5"), projectMonthly(st, 3), 110, 0.1);
  assert.equal(actual.find((v) => v.key === "pro")!.sufficient, true);
  assert.equal(proj.find((v) => v.key === "pro")!.sufficient, false);
});

test("トークン/金額は日割りで1ヶ月に伸ばす", () => {
  assert.equal(projectLinear(700, 7), 3000);
  assert.equal(projectLinear(100, 0), null);
});
