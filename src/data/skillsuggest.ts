import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/**
 * 「これ skill にしたほうがいい」手順の検出。
 *
 * 考え方:
 *   毎回おなじ順番で同じコマンドを叩いているなら、それは手順書＝skill の候補。
 *   会話ログから Bash コマンドを時系列で抜き、連続するN個の並び(n-gram)が
 *   複数セッションで繰り返されていれば候補として挙げる。
 *
 * 誤検出を減らすために:
 *   - cd/ls/cat のような足回りコマンドは数えない（どの手順にも出てきて意味を持たない）
 *   - 引数は落として「何をするコマンドか」まで正規化する（npm run build / git commit 等）
 *   - 同一セッション内の繰り返しは1回と数え、「別々のセッションで何回やったか」で見る
 *     （1セッションでの試行錯誤は手順ではない）
 *   - 既存 skill のドキュメントに同じコマンドが載っていれば covered として下げる
 */

export interface SkillCandidate {
  /** 手順の同一性キー。通知の重複防止に使う */
  key: string;
  /** 正規化した手順 */
  steps: string[];
  /** 別々のセッションで繰り返された回数 */
  sessions: number;
  /** 総出現回数 */
  occurrences: number;
  /** 出現したプロジェクト（ディレクトリ名） */
  projects: string[];
  lastAt: number;
  /** 既存 skill が既にカバーしていそうか */
  covered: boolean;
}

/** 足回りのコマンド。どの手順にも出るので手順の特徴にならない。 */
const NOISE = new Set([
  "cd",
  "ls",
  "cat",
  "echo",
  "pwd",
  "grep",
  "rg",
  "find",
  "head",
  "tail",
  "wc",
  "sed",
  "awk",
  "which",
  "type",
  "true",
  "sleep",
  "mkdir",
  "rm",
  "cp",
  "mv",
  "touch",
  "export",
  "set",
  "test",
  // シェルの構文・制御。コマンド名の位置に出るが手順の特徴にならない
  "for",
  "while",
  "until",
  "if",
  "do",
  "done",
  "then",
  "else",
  "fi",
  "case",
  "esac",
  "function",
  "source",
  ".",
  "time",
  "eval",
  "exec",
  "trap",
  "wait",
  "read",
  "printf",
  "sort",
  "uniq",
  "cut",
  "tr",
  "xargs",
  "du",
  "df",
  "stat",
  "chmod",
  "diff",
]);

/** 実体のコマンドの前に付くだけのラッパー。剥がして次の語を見る。 */
const WRAPPERS = new Set(["sudo", "env", "command", "nohup", "&", "timeout", "nice", "start"]);

/** 2語目まで見ないと何をしているか分からないコマンド。 */
const TWO_WORD = new Set([
  "npm",
  "npx",
  "pnpm",
  "yarn",
  "git",
  "gh",
  "docker",
  "cargo",
  "go",
  "dotnet",
  "pip",
  "uv",
  "uvx",
  "code",
  "pwsh",
  "poetry",
  "make",
]);

/**
 * コマンド文字列を「何をするコマンドか」に正規化する。
 * 数えるに値しないものは null。
 */
export function normalizeCommand(cmd: string): string | null {
  if (!cmd) return null;
  // 複合コマンドは先頭だけ見る（; && || | で切る）
  const head = cmd.split(/&&|\|\||[;|]/)[0].trim();
  if (!head) return null;
  // 環境変数プレフィックスを落とす
  const stripped = head.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/, "");
  // Windows のパスは空白を含んで引用されるので、引用符を1トークンとして扱う
  let tokens: string[] = stripped.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
  // sudo / timeout / PowerShell の & などは実体ではないので剥がす。
  // 剥がした後にラッパー自身の引数（timeout 30 など）が残るので、そこだけ読み飛ばす。
  let guard = 0;
  while (tokens.length > 1 && guard++ < 4) {
    const head0 = tokens[0].replace(/^["']|["']$/g, "").toLowerCase();
    if (!WRAPPERS.has(head0)) break;
    tokens = tokens.slice(1);
    while (tokens.length > 1 && /^(-|\d+$)/.test(tokens[0])) tokens = tokens.slice(1);
  }
  if (tokens.length === 0) return null;

  // パスと引用符を落として実行ファイル名だけにする
  let bin = tokens[0]
    .replace(/^["']|["']$/g, "")
    .replace(/^.*[\\/]/, "")
    .replace(/\.(exe|cmd|ps1|bat|sh)$/i, "")
    .toLowerCase();
  // コマンド名として成立しないもの（フラグ・記号・数値だけ等）は数えない。
  // ヒアドキュメントや複数行コマンドの断片がここに落ちてくることがある。
  if (!/^[a-z][a-z0-9._+-]*$/.test(bin)) return null;
  if (NOISE.has(bin)) return null;

  if (TWO_WORD.has(bin)) {
    // フラグではない次の語を探す
    const sub = tokens.slice(1).find((t) => !t.startsWith("-"));
    if (sub) {
      const clean = sub.replace(/^.*[\\/]/, "").toLowerCase();
      // バージョン付きパッケージ名などは揺れるので @ 以降を落とす
      const word = clean.split("@")[0];
      // ファイル名は毎回変わる（例 code --install-extension foo-0.6.0.vsix）。
      // 署名に混ぜると同じ手順が別物に見えるので、代わりにフラグで特徴づける。
      if (word && !/\.[a-z0-9]{1,6}$/.test(word)) return `${bin} ${word}`;
    }
    const flag = tokens.slice(1).find((t) => t.startsWith("--"));
    if (flag) return `${bin} ${flag.split("=")[0].toLowerCase()}`;
  }
  return bin;
}

/** 既存 skill のドキュメントを集める（グローバル＋プロジェクト）。 */
export function loadSkillTexts(projectDirs: string[]): string {
  const roots = [path.join(os.homedir(), ".claude", "skills")];
  for (const d of projectDirs) roots.push(path.join(d, ".claude", "skills"));
  let text = "";
  for (const root of roots) {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      try {
        text += fs.readFileSync(path.join(root, e.name, "SKILL.md"), "utf8").toLowerCase() + "\n";
      } catch {
        /* SKILL.md が無いディレクトリは無視 */
      }
    }
  }
  return text;
}

interface Occurrence {
  session: string;
  project: string;
  at: number;
}

export interface DetectOptions {
  /** 何日前までのログを見るか（既定14） */
  days?: number;
  /** 手順とみなす連続コマンド数（既定3） */
  gram?: number;
  /** 候補とする「別セッションでの繰り返し回数」の下限（既定3） */
  minSessions?: number;
  /** 返す最大件数（既定5） */
  limit?: number;
  /** 既存 skill の本文（covered 判定用） */
  skillText?: string;
}

/**
 * 会話ログから skill 化候補を検出する。
 * 全ログ走査は重いので、呼ぶ側で間隔を空けてキャッシュすること。
 */
export function detectSkillCandidates(claudeDir: string, opts: DetectOptions = {}): SkillCandidate[] {
  const days = opts.days ?? 14;
  const gram = Math.max(2, opts.gram ?? 3);
  const minSessions = Math.max(2, opts.minSessions ?? 3);
  const limit = opts.limit ?? 5;
  const from = Date.now() - days * 24 * 3600 * 1000;
  const skillText = opts.skillText ?? "";

  const projectsRoot = path.join(claudeDir, "projects");
  let projDirs: fs.Dirent[] = [];
  try {
    projDirs = fs.readdirSync(projectsRoot, { withFileTypes: true });
  } catch {
    return [];
  }

  // n-gram -> 出現
  const grams = new Map<string, Occurrence[]>();

  for (const p of projDirs) {
    if (!p.isDirectory()) continue;
    const pdir = path.join(projectsRoot, p.name);
    let files: fs.Dirent[] = [];
    try {
      files = fs.readdirSync(pdir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const f of files) {
      if (!f.isFile() || !f.name.endsWith(".jsonl")) continue;
      const full = path.join(pdir, f.name);
      try {
        if (fs.statSync(full).mtimeMs < from) continue;
      } catch {
        continue;
      }
      let text: string;
      try {
        text = fs.readFileSync(full, "utf8");
      } catch {
        continue;
      }

      // そのセッションで叩いたコマンドを時系列に並べる
      const seq: Array<{ cmd: string; at: number }> = [];
      for (const raw of text.split("\n")) {
        if (raw.indexOf('"Bash"') === -1) continue;
        let o: { timestamp?: string; message?: { content?: unknown } };
        try {
          o = JSON.parse(raw);
        } catch {
          continue;
        }
        const at = o.timestamp ? Date.parse(o.timestamp) : NaN;
        if (Number.isNaN(at) || at < from) continue;
        const content = o.message?.content;
        if (!Array.isArray(content)) continue;
        for (const b of content as Array<Record<string, unknown>>) {
          if (!b || b.type !== "tool_use" || b.name !== "Bash") continue;
          const input = b.input as { command?: string } | undefined;
          const n = normalizeCommand(input?.command || "");
          // 直前と同じコマンドは1つに畳む（リトライは手順ではない）
          if (n && (seq.length === 0 || seq[seq.length - 1].cmd !== n)) {
            seq.push({ cmd: n, at });
          }
        }
      }
      if (seq.length < gram) continue;

      const session = f.name.replace(/\.jsonl$/, "");
      // 同一セッション内の重複は1回と数える
      const seenHere = new Set<string>();
      for (let i = 0; i + gram <= seq.length; i++) {
        const slice = seq.slice(i, i + gram);
        // 同じコマンドの繰り返しだけの並びは手順ではない
        if (new Set(slice.map((x) => x.cmd)).size < 2) continue;
        const key = slice.map((x) => x.cmd).join(" → ");
        if (seenHere.has(key)) continue;
        seenHere.add(key);
        const arr = grams.get(key);
        const occ = { session, project: p.name, at: slice[slice.length - 1].at };
        if (arr) arr.push(occ);
        else grams.set(key, [occ]);
      }
    }
  }

  const out: SkillCandidate[] = [];
  for (const [key, occs] of grams) {
    const sessions = new Set(occs.map((o) => o.session)).size;
    if (sessions < minSessions) continue;
    const steps = key.split(" → ");
    const covered = steps.every((s) => skillText.includes(s));
    out.push({
      key,
      steps,
      sessions,
      occurrences: occs.length,
      projects: [...new Set(occs.map((o) => o.project))],
      lastAt: Math.max(...occs.map((o) => o.at)),
      covered,
    });
  }

  // 未カバー優先 → 繰り返し回数 → 手順の長さ
  out.sort((a, b) => {
    if (a.covered !== b.covered) return a.covered ? 1 : -1;
    if (b.sessions !== a.sessions) return b.sessions - a.sessions;
    return b.steps.length - a.steps.length;
  });
  return out.slice(0, limit);
}
