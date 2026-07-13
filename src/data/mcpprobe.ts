import { spawn } from "child_process";
import * as http from "http";
import * as https from "https";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/**
 * MCP サーバーの「実プローブ」。設定にあるだけでなく、実際に initialize ハンドシェイクが
 * 通るかを確認する。stdio はプロセスを起動して JSON-RPC の initialize を1往復、
 * http/sse は initialize を POST して応答を見る。いずれも短いタイムアウトで必ず後始末する。
 *
 * 重い&副作用があり得るため、呼び出しは「接続確認」ボタン押下時のみ（自動連射しない）。
 * env にはトークン等が入り得るので、この結果(ProbeResult)には秘密を含めない。
 */

export type ProbeStatus = "ok" | "fail" | "timeout" | "auth" | "unsupported";

export interface ProbeResult {
  status: ProbeStatus;
  detail: string; // 短い説明（serverInfo名 or エラー要旨）。秘密は含めない
  atMs: number;
}

interface ProbeTarget {
  name: string;
  transport: "stdio" | "http" | "sse" | "unknown";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
}

/**
 * プローブ用に起動した子プロセスを「ツリーごと」確実に終了する。
 * Windows は shell(cmd.exe)経由で孫プロセスが残り得るので taskkill /T /F で木ごと。
 * POSIX は detached 起動でプロセスグループ長にしてあるので -pid でグループを殺す。
 */
function killTree(child: ReturnType<typeof spawn> | undefined) {
  if (!child || child.pid == null) return;
  try {
    if (process.platform === "win32") {
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
    } else {
      try {
        process.kill(-child.pid, "SIGKILL"); // プロセスグループごと
      } catch {
        child.kill("SIGKILL");
      }
    }
  } catch {
    try {
      child.kill();
    } catch {
      /* すでに死んでいる */
    }
  }
}

const INIT_REQ =
  JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "claude-monitor", version: "0.1.1" },
    },
  }) + "\n";

/** ~/.claude.json の mcpServers から、プローブに必要な生設定を読む（env含む・非公開）。 */
export function loadProbeTargets(): ProbeTarget[] {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".claude.json"), "utf8"));
    const m: Record<string, { type?: string; command?: string; url?: string; args?: string[]; env?: Record<string, string> }> =
      cfg.mcpServers || {};
    return Object.entries(m).map(([name, v]) => {
      let transport: ProbeTarget["transport"] = "unknown";
      if (v.type === "http" || v.type === "sse" || v.type === "stdio") transport = v.type;
      else if (v.command) transport = "stdio";
      else if (v.url) transport = v.url.includes("sse") ? "sse" : "http";
      return { name, transport, command: v.command, args: v.args, env: v.env, url: v.url };
    });
  } catch {
    return [];
  }
}

function probeStdio(
  command: string,
  args: string[],
  env: Record<string, string>,
  timeoutMs: number
): Promise<Omit<ProbeResult, "atMs">> {
  return new Promise((resolve) => {
    let done = false;
    let buf = "";
    const finish = (r: Omit<ProbeResult, "atMs">) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      killTree(child);
      resolve(r);
    };
    const timer = setTimeout(() => finish({ status: "timeout", detail: "応答なし(タイムアウト)" }), timeoutMs);

    let child: ReturnType<typeof spawn> | undefined;
    try {
      child = spawn(command, args, {
        env: { ...process.env, ...env },
        shell: process.platform === "win32", // Windowsは .cmd 解決のため
        detached: process.platform !== "win32", // POSIX はグループ長にして木ごと殺せるように
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (e) {
      finish({ status: "fail", detail: "起動不可: " + (e as Error).message });
      return;
    }
    if (!child) return;

    child.on("error", (e: Error) => finish({ status: "fail", detail: "起動不可: " + e.message }));
    child.stdout?.on("data", (d: Buffer) => {
      buf += d.toString("utf8");
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        let msg: { id?: unknown; result?: { serverInfo?: { name?: string; version?: string } }; error?: { message?: string } };
        try {
          msg = JSON.parse(line);
        } catch {
          continue; // JSON-RPC 以外のログ行は無視
        }
        if (msg.id === 1 && msg.result) {
          const info = msg.result.serverInfo;
          const name = info?.name ? `${info.name}${info.version ? " " + info.version : ""}` : "接続OK";
          finish({ status: "ok", detail: name });
          return;
        }
        if (msg.id === 1 && msg.error) {
          finish({ status: "fail", detail: "初期化エラー: " + (msg.error.message || "unknown") });
          return;
        }
      }
    });
    child.on("exit", (code) => {
      if (!done) finish({ status: "fail", detail: `プロセス早期終了(code=${code})` });
    });
    try {
      child.stdin?.write(INIT_REQ);
    } catch {
      /* 書けなければ error/exit 側で拾う */
    }
  });
}

function probeHttp(url: string, timeoutMs: number): Promise<Omit<ProbeResult, "atMs">> {
  return new Promise((resolve) => {
    let done = false;
    const body = INIT_REQ.trim();
    const finish = (r: Omit<ProbeResult, "atMs">) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        req.destroy();
      } catch {
        /* ignore */
      }
      resolve(r);
    };
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      resolve({ status: "fail", detail: "URL不正" });
      return;
    }
    const lib = u.protocol === "https:" ? https : http;
    const req = lib.request(
      u,
      {
        method: "POST",
        timeout: timeoutMs,
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "Content-Length": Buffer.byteLength(body),
          "User-Agent": "claude-monitor-vscode",
        },
      },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c.length > 4096 ? "" : c)); // 応答は先頭だけで十分
        res.on("end", () => {
          const code = res.statusCode || 0;
          if (code === 401 || code === 403) return finish({ status: "auth", detail: `要認証(HTTP ${code})` });
          if (code >= 200 && code < 300) {
            if (data.includes('"result"')) return finish({ status: "ok", detail: "接続OK" });
            return finish({ status: "ok", detail: `応答あり(HTTP ${code})` });
          }
          return finish({ status: "fail", detail: `HTTP ${code}` });
        });
      }
    );
    const timer = setTimeout(() => finish({ status: "timeout", detail: "応答なし(タイムアウト)" }), timeoutMs);
    req.on("timeout", () => finish({ status: "timeout", detail: "応答なし(タイムアウト)" }));
    req.on("error", (e) => finish({ status: "fail", detail: e.message }));
    req.write(body);
    req.end();
  });
}

async function probeOne(t: ProbeTarget, timeoutMs: number): Promise<ProbeResult> {
  let r: Omit<ProbeResult, "atMs">;
  if (t.transport === "stdio" && t.command) {
    r = await probeStdio(t.command, t.args || [], t.env || {}, timeoutMs);
  } else if ((t.transport === "http" || t.transport === "sse") && t.url) {
    r = await probeHttp(t.url, timeoutMs);
  } else {
    r = { status: "unsupported", detail: "プローブ非対応の設定" };
  }
  return { ...r, atMs: Date.now() };
}

/** 全サーバーを同時実行数を絞ってプローブし、name→結果 を返す。 */
export async function probeAll(timeoutMs = 6000, concurrency = 4): Promise<Record<string, ProbeResult>> {
  const targets = loadProbeTargets();
  const out: Record<string, ProbeResult> = {};
  let i = 0;
  async function worker() {
    while (i < targets.length) {
      const t = targets[i++];
      out[t.name] = await probeOne(t, timeoutMs);
    }
  }
  const workers = Array.from({ length: Math.min(concurrency, targets.length) }, () => worker());
  await Promise.all(workers);
  return out;
}
