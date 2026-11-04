/**
 * 相談役サブエージェント（~/.claude/agents/opus-advisor.md）の frontmatter の effort を読み書きする純粋関数。
 * 書き換えるのは effort の1行だけで、本文や他のキーは1文字も変えない。
 */

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

function frontmatterRange(text: string): { start: number; end: number } | null {
  const m = /^---[ \t]*\r?\n/.exec(text);
  if (!m) return null;
  const rest = text.slice(m[0].length);
  const e = /^---[ \t]*\r?$/m.exec(rest);
  if (!e) return null;
  return { start: m[0].length, end: m[0].length + e.index };
}

export function readEffort(text: string): Effort | null {
  const r = frontmatterRange(text.replace(/^﻿/, ""));
  if (!r) return null;
  const fm = text.replace(/^﻿/, "").slice(r.start, r.end);
  const m = /^effort:[ \t]*([a-z]+)[ \t]*\r?$/m.exec(fm);
  return m && (EFFORTS as readonly string[]).includes(m[1]) ? (m[1] as Effort) : null;
}

export function setEffort(text: string, level: Effort): string {
  if (!(EFFORTS as readonly string[]).includes(level)) throw new Error("effort が不正: " + level);
  const bom = /^﻿/.test(text) ? "﻿" : "";
  const t = text.replace(/^﻿/, "");
  const r = frontmatterRange(t);
  if (!r) throw new Error("frontmatter が見つからない");
  const fm = t.slice(r.start, r.end);
  const eol = t.includes("\r\n") ? "\r\n" : "\n";
  let nf: string;
  if (/^effort:/m.test(fm)) nf = fm.replace(/^effort:[^\r\n]*/m, "effort: " + level);
  else if (/^model:/m.test(fm)) nf = fm.replace(/^(model:[^\r\n]*)(\r?\n|$)/m, (_m, a: string, b: string) => a + eol + "effort: " + level + (b || eol));
  else nf = fm + "effort: " + level + eol;
  return bom + t.slice(0, r.start) + nf + t.slice(r.end);
}
