/**
 * Claude Code の設定ファイル（~/.claude/settings.json）の advisorModel を読み書きする純粋関数。
 * 書き換えるのはユーザーの全プロジェクトに効く設定なので、他のキー・インデント・改行はそのまま残す。
 * コメント付き JSON（JSONC）は壊すので扱わず、読めなければ例外にして呼び出し側で中止する。
 */

const BOM = /^﻿/;

export function readAdvisorModel(raw: string): string | null {
  const o = JSON.parse(raw.replace(BOM, "")) as { advisorModel?: unknown };
  return typeof o.advisorModel === "string" && o.advisorModel ? o.advisorModel : null;
}

/**
 * next が null なら advisorModel を消す。
 * まず文字列として該当の1行だけを足す・直す・消す（他の行は1文字も変えない）。
 * 結果が JSON として読めて advisorModel が期待どおりでなければ、全体を作り直す方式に切り替える。
 */
export function writeAdvisorModel(raw: string, next: string | null): string {
  const text = raw.replace(BOM, "");
  const obj = JSON.parse(text) as Record<string, unknown>; // 読めなければここで例外（コメント付き JSON など）
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) throw new Error("settings.json の最上位がオブジェクトではない");
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const indent = /^\{\r?\n([ \t]+)"/.exec(text)?.[1] ?? "  ";
  const hasKey = /^[ \t]*"advisorModel"[ \t]*:/m.test(text);

  let edited: string | null = null;
  if (next && hasKey) {
    edited = text.replace(/^([ \t]*"advisorModel"[ \t]*:[ \t]*)"[^"\r\n]*"/m, (_m, head: string) => head + JSON.stringify(next));
  } else if (next && /^\{\r?\n/.test(text) && Object.keys(obj).length > 0) {
    edited = text.replace(/^\{\r?\n/, (m) => m + indent + '"advisorModel": ' + JSON.stringify(next) + "," + eol);
  } else if (!next && hasKey) {
    edited = text.replace(/^[ \t]*"advisorModel"[ \t]*:[ \t]*"[^"\r\n]*"[ \t]*,?[ \t]*\r?\n/m, "");
  } else if (!next) {
    return raw; // もともと無い
  }
  if (edited !== null) {
    try {
      if (readAdvisorModel(edited) === next) return edited;
    } catch {
      /* 下の作り直しへ */
    }
  }
  if (next) obj.advisorModel = next;
  else delete obj.advisorModel;
  let out = JSON.stringify(obj, null, indent);
  if (eol === "\r\n") out = out.replace(/\n/g, eol);
  return out + (/\r?\n$/.test(text) ? eol : "");
}
