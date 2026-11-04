/**
 * Git カード用。`git status --porcelain=v2 --branch -z` の出力を読むだけの純粋関数。
 * 実行（execFile）は FlowView 側。ここはシェルも fs も使わない。
 */

export interface GitState {
  branch: string | null; // detached のときは null
  detached: boolean;
  upstream: string | null;
  ahead: number;
  behind: number;
  staged: number;
  unstaged: number;
  untracked: number;
  conflicts: number;
  /** 変更のあるファイル（最大 20 件）。表示と確認用 */
  files: Array<{ path: string; x: string; y: string }>;
}

export function parseGitStatus(out: string): GitState {
  const st: GitState = { branch: null, detached: false, upstream: null, ahead: 0, behind: 0, staged: 0, unstaged: 0, untracked: 0, conflicts: 0, files: [] };
  // -z 形式は NUL 区切り。改行区切りで来ても読めるようにする
  const recs = out.split(/\0|\r?\n/).filter((l) => l.length > 0);
  for (let i = 0; i < recs.length; i++) {
    const l = recs[i];
    if (l.startsWith("# branch.head ")) {
      const h = l.slice("# branch.head ".length);
      if (h === "(detached)") st.detached = true;
      else st.branch = h;
    } else if (l.startsWith("# branch.upstream ")) {
      st.upstream = l.slice("# branch.upstream ".length);
    } else if (l.startsWith("# branch.ab ")) {
      const m = /\+(\d+) -(\d+)/.exec(l);
      if (m) {
        st.ahead = +m[1];
        st.behind = +m[2];
      }
    } else if (l.startsWith("1 ") || l.startsWith("2 ")) {
      const xy = l.slice(2, 4);
      const x = xy[0], y = xy[1];
      if (x !== ".") st.staged++;
      if (y !== ".") st.unstaged++;
      // 通常の変更は 8 番目の空白の後がパス。名前変更（2）は次のレコードが元のパス（-z 時）
      const path = l.split(" ").slice(l.startsWith("2 ") ? 9 : 8).join(" ");
      if (st.files.length < 20) st.files.push({ path, x, y });
      if (l.startsWith("2 ") && out.includes("\0")) i++;
    } else if (l.startsWith("u ")) {
      st.conflicts++;
      const path = l.split(" ").slice(10).join(" ");
      if (st.files.length < 20) st.files.push({ path, x: "U", y: "U" });
    } else if (l.startsWith("? ")) {
      st.untracked++;
      if (st.files.length < 20) st.files.push({ path: l.slice(2), x: "?", y: "?" });
    }
  }
  return st;
}

export type GitWait = "clean" | "commit" | "push" | "conflict" | "detached";

/** カードに出す「承認待ち」の種類。コミット待ち → push 待ちの順で優先 */
export function gitWait(s: GitState): GitWait {
  if (s.conflicts > 0) return "conflict";
  if (s.staged + s.unstaged > 0) return "commit";
  if (s.detached) return "detached";
  if (s.ahead > 0 || (s.upstream === null && s.branch !== null)) return "push";
  return "clean";
}
