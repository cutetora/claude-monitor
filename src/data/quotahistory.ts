import * as fs from "fs";
import * as path from "path";

/**
 * プラン枠の消化履歴を貯めて、期間別に丸める層。
 *
 * なぜ自前で貯めるのか:
 *   Anthropic の /api/oauth/usage も OpenAI の wham/usage も、返すのは
 *   「今この瞬間の窓の使用率」だけで、過去の履歴を返すAPIは存在しない。
 *   よって履歴が欲しければ、こちらで定期的にスナップショットを取って
 *   貯めるしかない。過去に遡って埋めることはできない（トークン量だけは
 *   ローカルログから後追いで補完できる＝est フラグ付き）。
 *
 * ファイル:
 *   quota-samples.jsonl  生スナップショット。1日ビュー用。45日で間引く。
 *   quota-daily.json     日次集計。週/月/半年/年ビュー用。消さない。
 *
 * 指標は2本立て:
 *   枠消化率   … 5h窓 utilization% の平均。「払った枠の何%を使ったか」
 *   元取り倍率 … API従量換算$ ÷ 実支払$。「定額で何倍使い倒したか」
 */

export type Provider = "claude" | "codex";
export type RangeKey = "day" | "week" | "month" | "halfyear" | "year";

export interface QuotaSample {
  /** Claude 5時間窓の使用率(0..100)。取れない時は null */
  c5: number | null;
  /** Claude 週次窓の使用率 */
  c7: number | null;
  /** Codex 5時間窓の使用率 */
  x5: number | null;
  /** Codex 週次窓の使用率 */
  x7: number | null;
}

interface RawSample extends QuotaSample {
  t: number;
}

export interface DayAgg {
  /** Claude のサンプル数 */
  cn: number;
  c5sum: number;
  c5max: number;
  c7max: number;
  /** Codex のサンプル数 */
  xn: number;
  x5sum: number;
  x5max: number;
  x7max: number;
  /** その日の実効トークンと API換算$ */
  ctok: number;
  cusd: number;
  xtok: number;
  xusd: number;
  /** トークン/金額がログ由来の後追い推定か（%サンプルが無い過去日） */
  est: boolean;
  /**
   * 使用率の分布（5%刻み・21バケット）。Pro/Max の別プラン換算で
   * 「そのプランなら何割の時間 上限を超えていたか」を出すのに要る。
   * 平均と最大だけでは「たまに超える」と「常時超える」を区別できない。
   * 0.5.0 以前のデータには無いので任意。
   */
  c5h?: number[];
  x5h?: number[];
}

export interface RollupPoint {
  key: string; // "2026-09-12" / "2026-09-12T14" / "2026-09"
  label: string; // 表示用
  /** 期間内の 5h窓 平均使用率。サンプルが無ければ null */
  c5: number | null;
  x5: number | null;
  /** 期間内の 週次窓 最大使用率 */
  c7: number | null;
  x7: number | null;
  ctok: number;
  cusd: number;
  xtok: number;
  xusd: number;
  est: boolean;
  /** サンプルが1つも無い＝データが存在しない期間 */
  empty: boolean;
}

export interface ProviderSummary {
  /** 期間平均の枠消化率(%)。サンプル無しは null */
  avgUtil: number | null;
  /** 期間最大の枠消化率(%)。日平均の最大ではなく、生サンプルのピーク */
  maxUtil: number | null;
  /** 使用率の分布（5%刻み・21バケット）。別プラン換算の材料。無ければ null */
  hist: number[] | null;
  /** 期間内の週次窓のピーク(%)。5h窓だけ見てプランを選ぶと週次キャップを見落とすため */
  weeklyPeak: number | null;
  /** 実際にサンプルが取れた日数。1ヶ月予測の外挿倍率と信頼度に使う */
  observedDays: number;
  /** 期間内の実効トークン */
  tokens: number;
  /** API従量換算$ */
  apiUsd: number;
  /** 期間按分したプラン支払$ */
  planUsd: number;
  /** 元取り倍率 = apiUsd / planUsd。planUsd=0 なら null */
  ratio: number | null;
  /** 実データがある日数 / 期間の日数 */
  coveredDays: number;
  totalDays: number;
}

export interface Rollup {
  range: RangeKey;
  points: RollupPoint[];
  claude: ProviderSummary;
  codex: ProviderSummary;
  /** 収集を始めた最古の日（YYYY-MM-DD）。まだ無ければ null */
  since: string | null;
  generatedAt: number;
}

const SAMPLE_FILE = "quota-samples.jsonl";
const DAILY_FILE = "quota-daily.json";
const SAMPLE_KEEP_DAYS = 45;

/**
 * 使用率ヒストグラムの分解能。0..100% を 5% 刻み＋「100%超」の1個で 21 バケット。
 * plantier 側は hist.length から刻み幅を逆算するので、ここを変えても壊れない。
 */
export const HIST_BUCKETS = 21;

export function histIndex(util: number): number {
  if (!Number.isFinite(util) || util < 0) return 0;
  if (util >= 100) return HIST_BUCKETS - 1;
  return Math.min(HIST_BUCKETS - 2, Math.floor(util / 5));
}

/** 同じ長さのヒストグラム同士を足す。片方が無ければもう片方のコピー。 */
function addHist(a: number[] | null, b: number[] | undefined): number[] | null {
  if (!b || b.length === 0) return a;
  if (!a) return b.slice();
  const n = Math.max(a.length, b.length);
  const out = new Array(n).fill(0);
  for (let i = 0; i < n; i++) out[i] = (a[i] || 0) + (b[i] || 0);
  return out;
}

function p2(n: number): string {
  return String(n).padStart(2, "0");
}
export function dayKeyOf(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
}
function hourKeyOf(ms: number): string {
  const d = new Date(ms);
  return `${dayKeyOf(ms)}T${p2(d.getHours())}`;
}
function monthKeyOf(day: string): string {
  return day.slice(0, 7);
}

function emptyDay(): DayAgg {
  return {
    cn: 0,
    c5sum: 0,
    c5max: 0,
    c7max: 0,
    xn: 0,
    x5sum: 0,
    x5max: 0,
    x7max: 0,
    ctok: 0,
    cusd: 0,
    xtok: 0,
    xusd: 0,
    est: false,
  };
}

export class QuotaHistory {
  private daily: Record<string, DayAgg> | null = null;
  private lastSampleMs = 0;
  private dirtyDaily = false;
  private flushTimer: NodeJS.Timeout | null = null;

  private readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  private p(name: string): string {
    return path.join(this.dir, name);
  }

  private ensureDir() {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
    } catch {
      /* ignore */
    }
  }

  private loadDaily(): Record<string, DayAgg> {
    if (this.daily) return this.daily;
    try {
      let txt = fs.readFileSync(this.p(DAILY_FILE), "utf8");
      if (txt.charCodeAt(0) === 0xfeff) txt = txt.slice(1);
      const d = JSON.parse(txt);
      this.daily = d && typeof d === "object" ? (d as Record<string, DayAgg>) : {};
    } catch {
      this.daily = {};
    }
    return this.daily;
  }

  /** 日次集計は書き込みが多いので、少し遅延させてまとめて保存する。 */
  private scheduleFlush() {
    this.dirtyDaily = true;
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flush();
    }, 5000);
    // 拡張終了時に道連れにしない
    if (typeof this.flushTimer.unref === "function") this.flushTimer.unref();
  }

  /** 未保存の日次集計を書き出す。 */
  flush() {
    if (!this.dirtyDaily || !this.daily) return;
    this.ensureDir();
    try {
      const tmp = this.p(DAILY_FILE + ".tmp");
      fs.writeFileSync(tmp, JSON.stringify(this.daily), "utf8");
      fs.renameSync(tmp, this.p(DAILY_FILE));
      this.dirtyDaily = false;
    } catch {
      /* 書けなくても表示は続ける */
    }
  }

  dispose() {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.flush();
  }

  /**
   * スナップショットを1点記録する。minIntervalMs 未満の連続呼び出しは捨てる。
   * 記録したら true。
   */
  record(s: QuotaSample, minIntervalMs = 5 * 60 * 1000, nowMs = Date.now()): boolean {
    if (s.c5 === null && s.c7 === null && s.x5 === null && s.x7 === null) return false;
    if (this.lastSampleMs === 0) this.lastSampleMs = this.readLastSampleMs();
    if (nowMs - this.lastSampleMs < minIntervalMs) return false;
    this.lastSampleMs = nowMs;

    this.ensureDir();
    const rec: RawSample = { t: nowMs, c5: s.c5, c7: s.c7, x5: s.x5, x7: s.x7 };
    try {
      fs.appendFileSync(this.p(SAMPLE_FILE), JSON.stringify(rec) + "\n", "utf8");
    } catch {
      /* ignore */
    }

    const daily = this.loadDaily();
    const k = dayKeyOf(nowMs);
    const e = (daily[k] ||= emptyDay());
    if (s.c5 !== null) {
      e.cn++;
      e.c5sum += s.c5;
      if (s.c5 > e.c5max) e.c5max = s.c5;
      if (!e.c5h || e.c5h.length !== HIST_BUCKETS) e.c5h = new Array(HIST_BUCKETS).fill(0);
      e.c5h[histIndex(s.c5)]++;
      e.est = false; // 実サンプルが入った日は推定ではない
    }
    if (s.c7 !== null && s.c7 > e.c7max) e.c7max = s.c7;
    if (s.x5 !== null) {
      e.xn++;
      e.x5sum += s.x5;
      if (s.x5 > e.x5max) e.x5max = s.x5;
      if (!e.x5h || e.x5h.length !== HIST_BUCKETS) e.x5h = new Array(HIST_BUCKETS).fill(0);
      e.x5h[histIndex(s.x5)]++;
    }
    if (s.x7 !== null && s.x7 > e.x7max) e.x7max = s.x7;
    this.scheduleFlush();
    return true;
  }

  /** その日の実効トークンと API換算$ を上書きする（ログ由来なので毎回上書きでよい）。 */
  setDayTokens(provider: Provider, day: string, tokens: number, usd: number, estimated: boolean) {
    const daily = this.loadDaily();
    const e = (daily[day] ||= emptyDay());
    if (provider === "claude") {
      if (e.ctok === tokens && e.cusd === usd) return;
      e.ctok = tokens;
      e.cusd = usd;
    } else {
      if (e.xtok === tokens && e.xusd === usd) return;
      e.xtok = tokens;
      e.xusd = usd;
    }
    // %サンプルが1つも無い日は「ログからの推定」扱い
    if (estimated && e.cn === 0 && e.xn === 0) e.est = true;
    this.scheduleFlush();
  }

  /** 最終サンプル時刻をファイル末尾から読む（起動直後の重複記録を防ぐ）。 */
  private readLastSampleMs(): number {
    try {
      const txt = fs.readFileSync(this.p(SAMPLE_FILE), "utf8");
      const idx = txt.lastIndexOf("\n", txt.length - 2);
      const line = (idx >= 0 ? txt.slice(idx + 1) : txt).trim();
      if (!line) return 0;
      const o = JSON.parse(line) as RawSample;
      return Number(o.t) || 0;
    } catch {
      return 0;
    }
  }

  private readSamples(fromMs: number): RawSample[] {
    let txt: string;
    try {
      txt = fs.readFileSync(this.p(SAMPLE_FILE), "utf8");
    } catch {
      return [];
    }
    const out: RawSample[] = [];
    for (const line of txt.split("\n")) {
      if (!line) continue;
      try {
        const o = JSON.parse(line) as RawSample;
        if (typeof o.t === "number" && o.t >= fromMs) out.push(o);
      } catch {
        /* 壊れた行は捨てる */
      }
    }
    return out;
  }

  /** 45日より古い生サンプルを捨てる。日次集計には既に畳まれているので消してよい。 */
  pruneSamples(nowMs = Date.now()) {
    const cutoff = nowMs - SAMPLE_KEEP_DAYS * 24 * 3600 * 1000;
    let txt: string;
    try {
      txt = fs.readFileSync(this.p(SAMPLE_FILE), "utf8");
    } catch {
      return;
    }
    const kept: string[] = [];
    let dropped = 0;
    for (const line of txt.split("\n")) {
      if (!line) continue;
      try {
        const o = JSON.parse(line) as RawSample;
        if (o.t >= cutoff) kept.push(line);
        else dropped++;
      } catch {
        dropped++;
      }
    }
    if (dropped === 0) return;
    try {
      const tmp = this.p(SAMPLE_FILE + ".tmp");
      fs.writeFileSync(tmp, kept.length ? kept.join("\n") + "\n" : "", "utf8");
      fs.renameSync(tmp, this.p(SAMPLE_FILE));
    } catch {
      /* ignore */
    }
  }

  /** 収集開始日（日次集計の最古キー）。 */
  since(): string | null {
    const keys = Object.keys(this.loadDaily()).sort();
    return keys.length ? keys[0] : null;
  }

  /**
   * 期間別に丸める。
   *   day       直近24時間を1時間刻み（生サンプル）
   *   week      直近7日を1日刻み
   *   month     直近30日を1日刻み
   *   halfyear  直近6ヶ月を1ヶ月刻み
   *   year      直近12ヶ月を1ヶ月刻み
   */
  rollup(
    range: RangeKey,
    planUsd: { claude: number; codex: number },
    nowMs = Date.now()
  ): Rollup {
    const points: RollupPoint[] =
      range === "day" ? this.rollupHours(nowMs) : this.rollupDaysOrMonths(range, nowMs);

    const totalDays = range === "day" ? 1 : range === "week" ? 7 : range === "month" ? 30 : range === "halfyear" ? 183 : 365;

    // ピークと分布は「日平均の集計」からは復元できないので、生の粒度で別に集める。
    const cRaw = this.rawStats(range, nowMs, "c");
    const xRaw = this.rawStats(range, nowMs, "x");

    return {
      range,
      points,
      claude: summarize(points, "c", planUsd.claude, totalDays, cRaw),
      codex: summarize(points, "x", planUsd.codex, totalDays, xRaw),
      since: this.since(),
      generatedAt: nowMs,
    };
  }

  /**
   * 期間内の「生サンプル由来」のピークと分布。
   * 平均は日単位で丸めてよいが、ピークと「上限に張り付いていた割合」は
   * 丸めると消えるので、日次集計に貯めておいた max とヒストグラムから直接出す。
   */
  private rawStats(
    range: RangeKey,
    nowMs: number,
    prefix: "c" | "x"
  ): { peak: number | null; weeklyPeak: number | null; hist: number[] | null; observedDays: number } {
    const daily = this.loadDaily();
    let from: number;
    if (range === "day") from = nowMs - 24 * 3600 * 1000;
    else if (range === "week") from = nowMs - 7 * 24 * 3600 * 1000;
    else if (range === "month") from = nowMs - 30 * 24 * 3600 * 1000;
    else {
      const months = range === "halfyear" ? 6 : 12;
      const b = new Date(nowMs);
      from = new Date(b.getFullYear(), b.getMonth() - (months - 1), 1).getTime();
    }
    const fromKey = dayKeyOf(from);

    let peak: number | null = null;
    let weeklyPeak: number | null = null;
    let hist: number[] | null = null;
    let observedDays = 0;
    for (const [k, e] of Object.entries(daily)) {
      if (k < fromKey) continue; // YYYY-MM-DD は辞書順＝時系列順
      const n = prefix === "c" ? e.cn : e.xn;
      if (n === 0) continue;
      observedDays++;
      const m = prefix === "c" ? e.c5max : e.x5max;
      if (peak === null || m > peak) peak = m;
      const w = prefix === "c" ? e.c7max : e.x7max;
      if (weeklyPeak === null || w > weeklyPeak) weeklyPeak = w;
      hist = addHist(hist, prefix === "c" ? e.c5h : e.x5h);
    }
    return { peak, weeklyPeak, hist, observedDays };
  }

  private rollupHours(nowMs: number): RollupPoint[] {
    const from = nowMs - 24 * 3600 * 1000;
    const samples = this.readSamples(from);
    const byHour = new Map<string, RawSample[]>();
    for (const s of samples) {
      const k = hourKeyOf(s.t);
      const arr = byHour.get(k);
      if (arr) arr.push(s);
      else byHour.set(k, [s]);
    }
    // その日の日次トークンを24時間へ均等割りはしない。1日ビューは%だけを見る。
    const out: RollupPoint[] = [];
    for (let i = 23; i >= 0; i--) {
      const t = nowMs - i * 3600 * 1000;
      const k = hourKeyOf(t);
      const arr = byHour.get(k) || [];
      const avg = (sel: (s: RawSample) => number | null) => {
        const v = arr.map(sel).filter((x): x is number => x !== null);
        return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
      };
      const max = (sel: (s: RawSample) => number | null) => {
        const v = arr.map(sel).filter((x): x is number => x !== null);
        return v.length ? Math.max(...v) : null;
      };
      out.push({
        key: k,
        label: `${p2(new Date(t).getHours())}時`,
        c5: avg((s) => s.c5),
        x5: avg((s) => s.x5),
        c7: max((s) => s.c7),
        x7: max((s) => s.x7),
        ctok: 0,
        cusd: 0,
        xtok: 0,
        xusd: 0,
        est: false,
        empty: arr.length === 0,
      });
    }
    return out;
  }

  private rollupDaysOrMonths(range: RangeKey, nowMs: number): RollupPoint[] {
    const daily = this.loadDaily();
    const byMonth = range === "halfyear" || range === "year";
    const out: RollupPoint[] = [];

    if (!byMonth) {
      const days = range === "week" ? 7 : 30;
      for (let i = days - 1; i >= 0; i--) {
        const t = nowMs - i * 24 * 3600 * 1000;
        const k = dayKeyOf(t);
        const e = daily[k];
        out.push(pointFromDays(k, k.slice(5), e ? [e] : []));
      }
      return out;
    }

    const months = range === "halfyear" ? 6 : 12;
    const base = new Date(nowMs);
    for (let i = months - 1; i >= 0; i--) {
      const d = new Date(base.getFullYear(), base.getMonth() - i, 1);
      const mk = `${d.getFullYear()}-${p2(d.getMonth() + 1)}`;
      const entries = Object.keys(daily)
        .filter((k) => monthKeyOf(k) === mk)
        .map((k) => daily[k]);
      out.push(pointFromDays(mk, mk.slice(5) + "月", entries));
    }
    return out;
  }
}

function pointFromDays(key: string, label: string, entries: DayAgg[]): RollupPoint {
  let cn = 0,
    c5sum = 0,
    c7max = 0,
    xn = 0,
    x5sum = 0,
    x7max = 0;
  let ctok = 0,
    cusd = 0,
    xtok = 0,
    xusd = 0;
  let est = false;
  for (const e of entries) {
    cn += e.cn;
    c5sum += e.c5sum;
    if (e.c7max > c7max) c7max = e.c7max;
    xn += e.xn;
    x5sum += e.x5sum;
    if (e.x7max > x7max) x7max = e.x7max;
    ctok += e.ctok;
    cusd += e.cusd;
    xtok += e.xtok;
    xusd += e.xusd;
    if (e.est) est = true;
  }
  return {
    key,
    label,
    c5: cn > 0 ? c5sum / cn : null,
    x5: xn > 0 ? x5sum / xn : null,
    c7: cn > 0 || c7max > 0 ? c7max : null,
    x7: xn > 0 || x7max > 0 ? x7max : null,
    ctok,
    cusd,
    xtok,
    xusd,
    est,
    empty: entries.length === 0 || (cn === 0 && xn === 0 && ctok === 0 && xtok === 0),
  };
}

function summarize(
  points: RollupPoint[],
  prefix: "c" | "x",
  planMonthlyUsd: number,
  totalDays: number,
  raw: { peak: number | null; weeklyPeak: number | null; hist: number[] | null; observedDays: number }
): ProviderSummary {
  const utils = points
    .map((p) => (prefix === "c" ? p.c5 : p.x5))
    .filter((v): v is number => v !== null);
  const tokens = points.reduce((a, p) => a + (prefix === "c" ? p.ctok : p.xtok), 0);
  const apiUsd = points.reduce((a, p) => a + (prefix === "c" ? p.cusd : p.xusd), 0);
  const planUsd = (planMonthlyUsd / 30) * totalDays;
  const covered = points.filter((p) => !p.empty).length;
  return {
    avgUtil: utils.length ? utils.reduce((a, b) => a + b, 0) / utils.length : null,
    // ピークは生サンプル由来。点(日/月)の平均を丸めた後では山が消えるため。
    maxUtil: raw.peak,
    hist: raw.hist,
    weeklyPeak: raw.weeklyPeak,
    observedDays: raw.observedDays,
    tokens,
    apiUsd,
    planUsd,
    ratio: planUsd > 0 ? apiUsd / planUsd : null,
    coveredDays: covered,
    totalDays: points.length,
  };
}
