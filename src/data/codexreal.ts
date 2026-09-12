import * as fs from "fs";
import * as https from "https";
import * as path from "path";
import { spawn } from "child_process";

import { CodexAuth, readCodexAuth, resolveCodexDir } from "./codexplan";
import { CodexWindow, extractCodexWindows } from "./codexparse";

export { extractCodexWindows };
export type { CodexWindow };

/**
 * Codex(ChatGPT) の「今の使用率(%)」を取る。Claude 側の realusage.ts に対応する層。
 *
 * 重要: ローカルの rollout JSONL に入る rate_limits は null になることが多く
 *   (openai/codex#14880, exec モードでは常に null)、%の算出には使えない。
 *   さらにローカルのトークン数はプランのメーターと一致しない（モデル重み付け・
 *   キャッシュ・クラウド実行・他端末・遅延精算）。よって%は必ずサーバーから取る。
 *
 * 取得経路は2つ:
 *   http      GET https://chatgpt.com/backend-api/wham/usage
 *             Authorization: Bearer <~/.codex/auth.json の tokens.access_token>
 *             軽い。ただし非公開APIなのでスキーマが変わり得る。
 *   appserver codex -s read-only -a never app-server に JSON-RPC で
 *             initialize -> account/rateLimits/read
 *             公式チャネルだが毎回プロセスを起こすので重い。
 *
 * どちらもスキーマが揺れるため、パーサは「キー名の候補集合」で寛容に拾う。
 * 送信先は OpenAI 公式ドメインのみ。送るのは自分のトークンだけで、会話内容は送らない。
 */

export interface CodexRealUsage {
  primary: CodexWindow | null; // 5時間窓
  secondary: CodexWindow | null; // 週次窓
  source: "http" | "appserver";
  fetchedAt: number;
}

export type CodexUsageSource = "auto" | "http" | "appserver";

/* ------------------------------------------------------------------ */
/* 経路1: HTTP                                                         */
/* ------------------------------------------------------------------ */

const USAGE_HOST = "chatgpt.com";
const USAGE_PATH = "/backend-api/wham/usage";

function httpGetUsage(auth: CodexAuth, timeoutMs: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${auth.accessToken}`,
      Accept: "application/json",
      "User-Agent": "claude-monitor",
    };
    if (auth.accountId) headers["chatgpt-account-id"] = auth.accountId;

    const req = https.request(
      { host: USAGE_HOST, path: USAGE_PATH, method: "GET", headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const body = Buffer.concat(chunks).toString("utf8");
          if ((res.statusCode ?? 0) >= 400) {
            reject(new Error(`HTTP ${res.statusCode}`));
            return;
          }
          try {
            resolve(JSON.parse(body));
          } catch {
            reject(new Error("JSON parse failed"));
          }
        });
      }
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end();
  });
}

/* ------------------------------------------------------------------ */
/* 経路2: app-server (JSON-RPC over stdio)                             */
/* ------------------------------------------------------------------ */

/** codex 実行ファイルを解決する。設定 > PATH > npm グローバル配下の順。 */
export function resolveCodexBin(configured?: string): string {
  if (configured && configured.trim()) return configured.trim();
  const isWin = process.platform === "win32";
  const name = isWin ? "codex.cmd" : "codex";
  const prefix = process.env.npm_config_prefix;
  const candidates: string[] = [];
  if (prefix) candidates.push(path.join(prefix, name));
  if (process.env.APPDATA) candidates.push(path.join(process.env.APPDATA, "npm", name));
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return c;
    } catch {
      /* ignore */
    }
  }
  return isWin ? "codex.cmd" : "codex";
}

/**
 * app-server を起動して account/rateLimits/read を1回だけ叩く。
 * ハンドシェイク直後は空応答になるので、initialize の応答を待ってから投げる
 * （応答が来ない実装向けに 600ms のタイムアウトでも投げる）。
 */
function appServerRateLimits(bin: string, timeoutMs: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let proc: ReturnType<typeof spawn>;
    try {
      proc = spawn(bin, ["-s", "read-only", "-a", "never", "app-server"], {
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
        shell: process.platform === "win32" && bin.endsWith(".cmd"),
      });
    } catch (e) {
      reject(e instanceof Error ? e : new Error(String(e)));
      return;
    }

    let done = false;
    let buf = "";
    let asked = false;

    const finish = (err: Error | null, value?: unknown) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(fallbackTimer);
      try {
        proc.kill();
      } catch {
        /* ignore */
      }
      if (err) reject(err);
      else resolve(value);
    };

    const send = (msg: unknown) => {
      try {
        proc.stdin?.write(JSON.stringify(msg) + "\n");
      } catch {
        /* ignore */
      }
    };

    const askRateLimits = () => {
      if (asked) return;
      asked = true;
      send({ jsonrpc: "2.0", method: "initialized", params: {} });
      send({ jsonrpc: "2.0", id: 1, method: "account/rateLimits/read", params: {} });
    };

    const timer = setTimeout(() => finish(new Error("app-server timeout")), timeoutMs);
    // initialize の応答が来ない実装向けの保険（CodexBar の知見どおり 500ms 未満だと空になる）
    const fallbackTimer = setTimeout(askRateLimits, 600);

    proc.stdout?.on("data", (c: Buffer) => {
      buf += c.toString("utf8");
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg: { id?: unknown; result?: unknown; error?: { message?: string } };
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id === 0) {
          askRateLimits();
        } else if (msg.id === 1) {
          if (msg.error) finish(new Error(msg.error.message || "app-server error"));
          else finish(null, msg.result);
        }
      }
    });

    proc.on("error", (e) => finish(e instanceof Error ? e : new Error(String(e))));
    proc.on("exit", () => finish(new Error("app-server exited")));

    send({
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: { clientInfo: { name: "claude-monitor", version: "1.0" } },
    });
  });
}

/* ------------------------------------------------------------------ */
/* 公開API                                                             */
/* ------------------------------------------------------------------ */

export interface FetchCodexOptions {
  source?: CodexUsageSource; // 既定 "auto"（http を試して駄目なら app-server）
  codexDir?: string;
  codexBin?: string;
  timeoutMs?: number;
}

/**
 * 現在の使用率を取る。取れなければ null（未ログイン・期限切れ・両経路失敗）。
 * トークン更新はしない。期限切れは codex CLI 側に任せる（使えば auth.json が更新される）。
 */
export async function fetchCodexUsage(opts: FetchCodexOptions = {}): Promise<CodexRealUsage | null> {
  const source = opts.source ?? "auto";
  const timeoutMs = opts.timeoutMs ?? 10000;
  const codexDir = opts.codexDir ?? resolveCodexDir();
  const now = Date.now();

  if (source !== "appserver") {
    const auth = readCodexAuth(codexDir);
    if (auth?.accessToken) {
      try {
        const json = await httpGetUsage(auth, timeoutMs);
        const w = extractCodexWindows(json, now);
        if (w) return { ...w, source: "http", fetchedAt: now };
      } catch {
        /* 非公開APIなので失敗は想定内。app-server へ落ちる */
      }
    }
    if (source === "http") return null;
  }

  try {
    const result = await appServerRateLimits(resolveCodexBin(opts.codexBin), timeoutMs);
    const w = extractCodexWindows(result, now);
    if (w) return { ...w, source: "appserver", fetchedAt: now };
  } catch {
    /* codex 未インストール / 未ログイン / 応答なし */
  }
  return null;
}
