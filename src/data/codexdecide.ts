/**
 * Codex を「サブエージェント」として使う時の、新規セッション / 既存セッション継続の判定。
 *
 * I/O を持たない純関数にしてあるのは、判定を実データ無しでテストしたいから。
 * セッション一覧の取得は codexsession.ts、実行は tools/codex-agent.mjs が担う。
 *
 * 実測で確定している前提（2026-09-13 / codex 0.154.0）:
 *   - 文脈窓は 258,400（rollout の task_started.model_context_window）
 *   - `exec resume <id> "prompt"` で既存セッションを非対話で継続できる
 *   - `queue --thread <id>` は即時実行ではなく「次のターン」で消費される
 *   - 実行中セッションへの resume は挙動未検証 → 待機中のみ対象にする
 */

/** Codex の文脈窓（実測）。これを超えると圧縮が入り、前半の前提が失われる。 */
export const CODEX_CONTEXT_WINDOW = 258_400;

/** 文脈をこの割合まで使っていたら、既存を使わず新規に切る。 */
export const CONTEXT_SWITCH_RATIO = 0.8;

/** これより古い待機セッションは「別の作業」とみなして継続対象から外す。 */
export const STALE_MINUTES = 120;

export type Action = "new" | "resume" | "queue";

export interface SessionCandidate {
  id: string;
  /**
   * セッション名（session_index.jsonl の thread_name）。
   * 直近の依頼だけで話題を測ると、会話が横道に逸れたセッションを
   * 「別件」と誤判定する（実測: 名前が「R-18フィルターの負荷を確認」でも
   * 直近発言は「じゃあZカップのビキニの女性」だった）。名前はスレッド全体の
   * 要約なので、話題判定では両方と比べて高いほうを採る。
   */
  name: string;
  cwd: string;
  status: "running" | "stalled" | "idle";
  lastAt: number;
  /** 直近の依頼（話題の近さ判定に使う） */
  lastUser: string;
  /** そのセッションの累計 input トークン（文脈の埋まり具合） */
  inputTokens: number;
  /** task_started 由来の文脈窓。無ければ既定値を使う */
  contextWindow: number | null;
}

export interface DecideInput {
  /** これからやらせたい作業 */
  task: string;
  /** 作業ディレクトリ（絶対パス） */
  cwd: string;
  /** 既存セッション（codexsession.collectCodexSessions の結果） */
  sessions: SessionCandidate[];
  /**
   * 結果を待つ必要があるか。
   * true=待つ（resume/new を選ぶ）/ false=割り込みだけでよい（queue も候補になる）
   */
  needResult: boolean;
  /** 並列で走らせるか。true なら衝突回避のため worktree を要求する */
  parallel?: boolean;
  nowMs?: number;
}

export interface Decision {
  action: Action;
  /** resume / queue の時の対象セッション */
  sessionId: string | null;
  /** git worktree で隔離すべきか */
  worktree: boolean;
  /** なぜその判断になったか（台帳の reason に入れる） */
  reason: string;
}

/**
 * resume が「書き込み中」で失敗した時の退避先を決める。
 *
 * 実測: VS Code 拡張でパネルに開いたままのセッションは、ログ上は待機(idle)でも
 * CLI から resume できない（`thread-store conflict: ... already has an active writer`）。
 * 拡張が writer を掴んでいるかはログから判別できないので、事前に避けるのは無理。
 * よって「resume を試して、この理由で落ちたら新規に切り替える」形で吸収する。
 */
export function isWriterConflict(stderr: string): boolean {
  return /active writer|thread-store conflict/i.test(stderr);
}

/** resume 失敗時のフォールバック判断。 */
export function fallbackToNew(d: Decision, stderr: string): Decision | null {
  if (d.action !== "resume" || !isWriterConflict(stderr)) return null;
  return {
    action: "new",
    sessionId: null,
    worktree: d.worktree,
    reason: `${d.reason} → 拡張がセッションを開いているため resume 不可。新規に切り替え`,
  };
}

/** パスを比較用に正規化する（区切り・大文字小文字・末尾スラッシュを揃える）。 */
export function normalizePath(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

/**
 * 話題の近さ。共通する語の割合（Jaccard に近い簡易版）。
 *
 * 形態素解析は入れない。日本語は2文字組、英数字は語単位で拾う。
 * 「近いかどうか」の粗い足切りに使うだけなので、精度より安定性を採る。
 */
export function topicOverlap(a: string, b: string): number {
  const grams = (s: string): Set<string> => {
    const out = new Set<string>();
    const t = s.toLowerCase();
    for (const w of t.match(/[a-z0-9_.-]{3,}/g) ?? []) out.add(w);
    const jp = t.replace(/[^ぁ-んァ-ヶ一-龠]/g, "");
    for (let i = 0; i + 2 <= jp.length; i++) out.add(jp.slice(i, i + 2));
    return out;
  };
  const A = grams(a);
  const B = grams(b);
  if (A.size === 0 || B.size === 0) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / Math.min(A.size, B.size);
}

/** 話題が「続き」とみなせる下限。これ未満なら別件として新規に切る。 */
export const TOPIC_THRESHOLD = 0.15;

/**
 * 新規 / 継続 / 割り込み を決める。
 *
 * 優先順位（上から順に判定）:
 *   1. 並列指定 → 新規 + worktree（衝突回避が最優先）
 *   2. cwd 一致の待機セッションが無い → 新規
 *   3. 文脈が8割超 → 新規（圧縮で前提が壊れるのを避ける）
 *   4. 話題が離れている → 新規（文脈を汚さない）
 *   5. 結果を待たない & 実行中 → queue（割り込み）
 *   6. それ以外 → resume（継続）
 */
export function decide(input: DecideInput): Decision {
  const now = input.nowMs ?? Date.now();
  const cwd = normalizePath(input.cwd);

  if (input.parallel) {
    return {
      action: "new",
      sessionId: null,
      worktree: true,
      reason: "並列指定: 同じリポジトリでの編集衝突を避けるため worktree で隔離",
    };
  }

  const sameDir = input.sessions.filter((s) => normalizePath(s.cwd) === cwd);
  if (sameDir.length === 0) {
    return {
      action: "new",
      sessionId: null,
      worktree: false,
      reason: "同じ作業ディレクトリのセッションが無い",
    };
  }

  // 実行中への resume は挙動未検証なので、結果を待たない時だけ queue で割り込む
  const running = sameDir.find((s) => s.status === "running");
  if (running && !input.needResult) {
    return {
      action: "queue",
      sessionId: running.id,
      worktree: false,
      reason: `実行中セッション(${running.name})へ割り込み: 結果待ちが不要なため queue`,
    };
  }

  const idle = sameDir
    .filter((s) => s.status !== "running")
    .filter((s) => now - s.lastAt <= STALE_MINUTES * 60 * 1000)
    .sort((a, b) => b.lastAt - a.lastAt);

  if (idle.length === 0) {
    return {
      action: "new",
      sessionId: null,
      worktree: false,
      reason: running
        ? `既存は実行中で結果待ちが必要なため新規（${running.name} は触らない）`
        : `待機中の新しいセッションが無い（${STALE_MINUTES}分以内が対象）`,
    };
  }

  const best = idle[0];
  const win = best.contextWindow ?? CODEX_CONTEXT_WINDOW;
  const used = win > 0 ? best.inputTokens / win : 0;
  if (used >= CONTEXT_SWITCH_RATIO) {
    return {
      action: "new",
      sessionId: null,
      worktree: false,
      reason: `既存(${best.name})の文脈が ${Math.round(used * 100)}% で圧縮が入るため新規`,
    };
  }

  // 名前（スレッド全体の要約）と直近の依頼の両方を見て、高いほうを採る
  const overlap = Math.max(
    topicOverlap(input.task, best.name),
    topicOverlap(input.task, best.lastUser)
  );
  if (overlap < TOPIC_THRESHOLD) {
    return {
      action: "new",
      sessionId: null,
      worktree: false,
      reason: `既存(${best.name})と話題が離れている（一致度 ${overlap.toFixed(2)}）ため新規`,
    };
  }

  return {
    action: "resume",
    sessionId: best.id,
    worktree: false,
    reason: `既存(${best.name})を継続: 同ディレクトリ・待機中・文脈 ${Math.round(used * 100)}%・話題一致度 ${overlap.toFixed(2)}`,
  };
}

/**
 * 判定から実際のコマンド引数を組む（実行は呼び出し側）。
 *
 * ⚠️ フラグは必ず位置引数(PROMPT)より前に置く。
 * 実測: `exec resume <id> "<空白入りプロンプト>" --json` はプロンプトの一部を
 * 別の引数として解釈してしまい `unexpected argument 'package.json' found` で落ちる。
 */
export function buildArgs(
  d: Decision,
  task: string,
  cwd: string,
  schemaPath?: string,
  /** 参照画像。キャラの一貫性を保つために前段の生成物を渡す（codex の -i） */
  images: string[] = []
): string[] {
  const common = ["--json"];
  if (schemaPath) common.push("--output-schema", schemaPath);
  // -i は可変長(`-i <FILE>...`)。フラグより後ろの PROMPT まで画像として食うので、
  // 画像を渡す時は PROMPT の直前に `--` を入れて位置引数の開始を明示する。
  // 実測: `-i ref.png "プロンプト"` → `No prompt provided via stdin.` で落ちる
  for (const f of images) common.push("-i", f);
  const sep = images.length ? ["--"] : [];

  // queue は --thread/--message しか受け付けない（実測: `codex queue --help`）。
  // 画像を添えたい時は queue ではなく exec/resume を使う。
  if (d.action === "queue") {
    return ["queue", "--thread", d.sessionId!, "--message", task];
  }
  if (d.action === "resume") {
    return ["exec", "resume", d.sessionId!, ...common, ...sep, task];
  }
  const args = ["exec", "-C", cwd, ...common];
  if (d.worktree) args.push("--worktree");
  args.push(...sep, task);
  return args;
}
