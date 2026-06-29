import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/**
 * MCP サーバーの設定状況を読む（実地調査で確認済み・全ローカル）。
 *   ~/.claude.json の mcpServers: { <name>: {type?, command?, url?, args?} }
 *   ~/.claude/mcp-needs-auth-cache.json: { "<name>-...": {timestamp} } 認証要フラグ
 *
 * 取れるのは「設定済み一覧」と「認証要フラグ」まで。ライブ接続の真偽は
 * ファイルに無いので初版では持たない（設計どおり・正直な制約）。
 */

export type McpTransport = "stdio" | "http" | "sse" | "unknown";

export interface McpServer {
  name: string;
  transport: McpTransport;
  target: string; // command または url
  needsAuth: boolean;
}

export interface McpSummary {
  servers: McpServer[];
  needsAuthCount: number;
}

interface RawServer {
  type?: string;
  command?: string;
  url?: string;
}

function transportOf(v: RawServer): McpTransport {
  if (v.type === "http" || v.type === "sse" || v.type === "stdio") return v.type;
  if (v.command) return "stdio";
  if (v.url) return v.url.includes("sse") ? "sse" : "http";
  return "unknown";
}

export function collectMcp(claudeDir: string): McpSummary {
  const home = os.homedir();
  let servers: McpServer[] = [];

  // 認証要フラグ（キーがサーバー名と完全一致しない場合があるので部分一致で判定）
  const authKeys: string[] = [];
  try {
    const authRaw = JSON.parse(
      fs.readFileSync(path.join(claudeDir, "mcp-needs-auth-cache.json"), "utf8")
    );
    authKeys.push(...Object.keys(authRaw));
  } catch {
    /* 無ければ認証要ゼロ扱い */
  }
  const needsAuth = (name: string) =>
    authKeys.some(
      (k) => k === name || k.includes(name) || name.includes(k.replace(/-.*$/, ""))
    );

  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(home, ".claude.json"), "utf8"));
    const m: Record<string, RawServer> = cfg.mcpServers || {};
    servers = Object.entries(m).map(([name, v]) => ({
      name,
      transport: transportOf(v),
      target: v.command || v.url || "",
      needsAuth: needsAuth(name),
    }));
  } catch {
    /* .claude.json が読めなければ空 */
  }

  servers.sort((a, b) => a.name.localeCompare(b.name));
  return {
    servers,
    needsAuthCount: servers.filter((s) => s.needsAuth).length,
  };
}
