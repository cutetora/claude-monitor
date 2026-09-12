import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/**
 * どちらに投げるかの振り分け表と、その当たり外れを記録する台帳。
 *
 * 設計の芯:
 *   ベンチマーク由来の「推奨」は**仮説**でしかない。公開ベンチは
 *   (a) 誤差範囲の差を勝ち負けとして見せる
 *   (b) 指標同士が矛盾する（例: agenticレーンは Claude 優位なのに Terminal-Bench は Codex 優位）
 *   (c) モデル更新で数か月で陳腐化する
 *   という性質がある。よって表は「初期値」に留め、実績で上書きできるようにする。
 *
 *   台帳は「振り分け先が正解だったか」を記録する。lose は
 *   「もう片方のほうが良かった」を意味するので、勝敗から実測の推奨を再計算できる。
 *   表の推奨と実測が食い違ったら conflict として出す＝それが見たいものの本体。
 */

export type Provider = "claude" | "codex";
export type Confidence = "high" | "medium" | "low";
export type Verdict = "win" | "lose" | "draw";

export interface RoutingRule {
  key: string;
  label: string;
  recommend: Provider;
  confidence: Confidence;
  /** 根拠。ベンチ名と実数を必ず書く（「なんとなく」を混ぜない） */
  basis: string;
  /**
   * 「そもそも片方にしか無い機能」か。
   * 性能の優劣（誤差やモデル更新でひっくり返る）と違い、機能の有無は二択なので
   * 確度が比較にならないほど高い。当たり外れを評価する意味も無いので、
   * 台帳には載せず参照表としてだけ出す。
   */
  exclusive?: boolean;
}

/**
 * 初期の振り分け表（2026-09-12 時点の公開ベンチから作成）。
 *
 * confidence の意味:
 *   high   … 二桁の差がある。当面ひっくり返りにくい
 *   medium … 数ポイント差。指標が変われば入れ替わり得る
 *   low    … 誤差範囲 or そもそもベンチが無い。実績で決めるべき
 *
 * ~/.claude/claude-monitor-routing.json を置けば丸ごと差し替えできる。
 */
export const DEFAULT_RULES: RoutingRule[] = [
  {
    key: "bugfix",
    label: "既存コードのバグ修正",
    recommend: "claude",
    confidence: "medium",
    basis: "SWE-bench Verified: Fable 5 = 95.0% / SWE-bench Pro 80.0%。Astra は同等値の公表なし",
  },
  {
    key: "refactor",
    label: "リファクタ・設計",
    recommend: "claude",
    confidence: "low",
    basis: "Coding Agent Index: Fable 5.1 = 70 vs Astra 67。僅差",
  },
  {
    key: "longcontext",
    label: "大規模コードベース読解・長文脈",
    recommend: "claude",
    confidence: "low",
    basis: "AA-LCR v1.1 長文脈推論: Opus 5 = 82% vs Astra 80%。ただし MRCR 検索は Astra 96.3%@1M と強い",
  },
  {
    key: "research",
    label: "調査・知識の統合（ツール使用）",
    recommend: "claude",
    confidence: "medium",
    basis: "Humanity's Last Exam (ツール有): Fable 5.1 = 65.0% vs Astra 57.2%",
  },
  {
    key: "agent-long",
    label: "長時間の自律作業・ターミナル",
    recommend: "codex",
    confidence: "high",
    basis: "Terminal-Bench 4.0: Astra 57.7 > Fable 5.1 55.8 > Opus 5 52.3。AA計測では 54% vs 34%",
  },
  {
    key: "webapp",
    label: "Webアプリ・UI構築",
    recommend: "codex",
    confidence: "medium",
    basis: "Code Arena WebDev: Astra(Max) 1797 vs Fable 5.1(Max) 1762（+35）",
  },
  {
    key: "math",
    label: "数学・アルゴリズム",
    recommend: "codex",
    confidence: "high",
    basis: "FrontierMath Tier 4 v2: Astra 97.6% vs Fable 5.1 / Fable 5 87.8%",
  },
  {
    key: "security",
    label: "セキュリティ監査・脆弱性",
    recommend: "codex",
    confidence: "high",
    basis: "ExploitBench: Astra 100% vs Opus 5 70%",
  },
  {
    key: "browser",
    label: "ブラウザ操作・E2E",
    recommend: "codex",
    confidence: "high",
    basis: "Browser-use Benchmark v2: Astra 77.3% vs Claude 50.5%",
  },
  {
    key: "automation",
    label: "業務自動化・SaaS操作",
    recommend: "codex",
    confidence: "high",
    basis: "AutomationBench-AA: Astra 67% vs Opus 5 54%。AA-Briefcase 1494 vs 1439",
  },
  {
    key: "review",
    label: "コードレビュー",
    recommend: "codex",
    confidence: "medium",
    basis: "能力差ではなく独立性。実装した側にレビューさせない（自分のコードは甘く見る）",
  },
  {
    key: "docs",
    label: "ドキュメント・日本語の文章",
    recommend: "claude",
    confidence: "low",
    basis: "該当ベンチなし。実績で決めるべき項目",
  },

  // ---- ここから下は機能・導入の手間で決まるもの ----
  //
  // 2026-09-12 に実機(codex 0.154.0)で確認した結果、当初「Claude 専用」とした
  // skill / hook / subagent は Codex にも存在した（~/.codex/skills、12種のライフサイクル
  // フック、.agents/skills）。よって機能面はほぼ横並びで、差は「組み込みで即使えるか」
  // に寄る。本当に片側限定と確認できたのは mcp-server だけ。
  {
    key: "game-asset",
    label: "ゲーム画像（スプライト・アイコン・テクスチャ）",
    recommend: "codex",
    confidence: "high",
    basis:
      "Codex の組み込み skill `imagegen` が game assets / sprites / 透過切り抜きを明示的に対象にしており、" +
      "透過は組み込み image_gen に直接要求してアルファを保持する手順が規定されている（APIキー不要）。" +
      "ゲーム用途は「透過が要る・同じ見た目で複数枚そろえる・指定サイズで出す」が要件になるため、" +
      "汎用の画像生成とは分けて扱う。※透過が要らない一枚絵は image-gen 側で判断する",
  },
  {
    key: "image-gen",
    label: "画像生成（汎用・一枚絵）",
    recommend: "codex",
    confidence: "medium",
    basis:
      "Codex は組み込み skill `imagegen`（既定 gpt-image-2・APIキー不要・$CODEX_HOME/generated_images に保存）。" +
      "最新は GPT-Image-2.5 Flare/Sunburst（2026-09-08）。" +
      "Claude 側も image-generator MCP が導入済みで、Gemini の flash(Nano Banana 2) / pro(Nano Banana Pro) / " +
      "imagen-4.0（写真リアリズム系3種）が選べる。プレビュー→upgrade_image の二段が要る用途はこちらが速い。" +
      "確度を medium にしたのは、どちらも使える状態で優劣が絵柄と用途次第になったため",
  },
  {
    key: "saas-connect",
    label: "業務SaaS連携（Gmail/Drive/Slack/Notion等）",
    recommend: "codex",
    confidence: "medium",
    basis:
      "Codex は公式プラグインカタログから1コマンド（github/google-drive/google-calendar が導入済み）。" +
      "Claude も MCP で同等のことができるので機能差ではなく手間の差",
  },
  {
    key: "cloud-task",
    label: "クラウドでのリポジトリ作業・PRレビュー自動化",
    recommend: "codex",
    confidence: "low",
    basis:
      "Codex Cloud + AGENTS.md による PR 自動レビュー。" +
      "ただし Claude にも claude.ai/code があり優劣は不明。クラウド実行は枠の消費が速い点に注意",
  },
  {
    key: "mcp-server",
    label: "自分を MCP サーバーとして公開",
    recommend: "claude",
    confidence: "high",
    exclusive: true,
    basis:
      "`claude mcp serve` がある。codex 0.154.0 の `codex mcp` は外部サーバーの管理のみ" +
      "（list/get/add/remove/login/logout）で公開機能は無い。app-server は JSON-RPC であって MCP ではない",
  },
];

export interface RoutingEntry {
  id: string;
  /** 記録時刻(ms) */
  t: number;
  domain: string;
  task: string;
  routed: Provider;
  /** なぜそこに振ったか（"table:bugfix" / "manual" / "quota" など） */
  reason: string;
  /** 振り分け先が正解だったか。null=未評価 */
  verdict: Verdict | null;
  verdictAt: number | null;
  note: string;
}

export interface DomainStat extends RoutingRule {
  total: number;
  evaluated: number;
  win: number;
  lose: number;
  draw: number;
  /** 振り分けが当たった率(0..1)。未評価だけなら null */
  hitRate: number | null;
  /** 実績から見た推奨。判断できるだけの件数が無ければ null */
  measured: Provider | null;
  /** 表の推奨と実測が食い違っている */
  conflict: boolean;
}

export interface RoutingSummary {
  rules: DomainStat[];
  /** 機能の有無で決まる項目（評価対象外・参照用） */
  exclusive: RoutingRule[];
  /** 未評価のエントリ（新しい順） */
  pending: RoutingEntry[];
  totalLogged: number;
  totalEvaluated: number;
  /** 全体の的中率 */
  hitRate: number | null;
}

const LOG_FILE = "routing-log.jsonl";

/** 実測から推奨を出すのに最低限必要な評価済み件数。少数の偶然で表を覆さない。 */
export const MIN_SAMPLES = 5;

/** 表を読む。ユーザーの上書きファイルがあればそれを優先。 */
export function loadRules(): RoutingRule[] {
  try {
    let txt = fs.readFileSync(
      path.join(os.homedir(), ".claude", "claude-monitor-routing.json"),
      "utf8"
    );
    if (txt.charCodeAt(0) === 0xfeff) txt = txt.slice(1);
    const d = JSON.parse(txt);
    if (Array.isArray(d) && d.length > 0) return d as RoutingRule[];
  } catch {
    /* 無ければ既定表 */
  }
  return DEFAULT_RULES;
}

/** 分野キーから振り分け先を決める。未知の分野は null（＝人が決める）。 */
export function routeFor(domain: string, rules = loadRules()): RoutingRule | null {
  return rules.find((r) => r.key === domain) ?? null;
}

export class RoutingLog {
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  private p(): string {
    return path.join(this.dir, LOG_FILE);
  }

  read(): RoutingEntry[] {
    let txt: string;
    try {
      txt = fs.readFileSync(this.p(), "utf8");
    } catch {
      return [];
    }
    const out: RoutingEntry[] = [];
    for (const line of txt.split("\n")) {
      if (!line.trim()) continue;
      try {
        const o = JSON.parse(line) as RoutingEntry;
        if (o && typeof o.id === "string") out.push(o);
      } catch {
        /* 壊れた行は捨てる */
      }
    }
    // 同じ id は後勝ち（評価は追記で上書きする）
    const byId = new Map<string, RoutingEntry>();
    for (const e of out) byId.set(e.id, e);
    return [...byId.values()].sort((a, b) => b.t - a.t);
  }

  private append(e: RoutingEntry) {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.appendFileSync(this.p(), JSON.stringify(e) + "\n", "utf8");
    } catch {
      /* 書けなくても表示は続ける */
    }
  }

  /** 振り分けを1件記録する。 */
  add(domain: string, task: string, routed: Provider, reason: string, nowMs = Date.now()): RoutingEntry {
    const e: RoutingEntry = {
      id: `r${nowMs.toString(36)}${Math.random().toString(36).slice(2, 7)}`,
      t: nowMs,
      domain,
      task: task.slice(0, 300),
      routed,
      reason,
      verdict: null,
      verdictAt: null,
      note: "",
    };
    this.append(e);
    return e;
  }

  /** 評価を付ける（追記で上書き）。対象が無ければ false。 */
  evaluate(id: string, verdict: Verdict, note = "", nowMs = Date.now()): boolean {
    const cur = this.read().find((e) => e.id === id);
    if (!cur) return false;
    this.append({ ...cur, verdict, verdictAt: nowMs, note: note.slice(0, 300) });
    return true;
  }

  summarize(rules = loadRules()): RoutingSummary {
    const entries = this.read();
    // 排他的機能は「どちらが正しかったか」を問えないので集計から外す
    const stats: DomainStat[] = rules
      .filter((r) => !r.exclusive)
      .map((r) => {
      const mine = entries.filter((e) => e.domain === r.key);
      const evaluated = mine.filter((e) => e.verdict);
      const win = evaluated.filter((e) => e.verdict === "win").length;
      const lose = evaluated.filter((e) => e.verdict === "lose").length;
      const draw = evaluated.filter((e) => e.verdict === "draw").length;

      // lose は「振った先ではないほう」に1点。draw はどちらにも入れない。
      let claudePt = 0;
      let codexPt = 0;
      for (const e of evaluated) {
        if (e.verdict === "draw") continue;
        const winner: Provider =
          e.verdict === "win" ? e.routed : e.routed === "claude" ? "codex" : "claude";
        if (winner === "claude") claudePt++;
        else codexPt++;
      }
      const decisive = claudePt + codexPt;
      const measured: Provider | null =
        decisive >= MIN_SAMPLES && claudePt !== codexPt
          ? claudePt > codexPt
            ? "claude"
            : "codex"
          : null;

      return {
        ...r,
        total: mine.length,
        evaluated: evaluated.length,
        win,
        lose,
        draw,
        hitRate: evaluated.length > 0 ? win / evaluated.length : null,
        measured,
        conflict: !!measured && measured !== r.recommend,
        };
      });

    const evaluatedAll = entries.filter((e) => e.verdict);
    return {
      rules: stats,
      exclusive: rules.filter((r) => r.exclusive),
      pending: entries.filter((e) => !e.verdict).slice(0, 20),
      totalLogged: entries.length,
      totalEvaluated: evaluatedAll.length,
      hitRate:
        evaluatedAll.length > 0
          ? evaluatedAll.filter((e) => e.verdict === "win").length / evaluatedAll.length
          : null,
    };
  }
}
