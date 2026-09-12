#!/usr/bin/env node
// 振り分け台帳ツール。Claude Monitor 拡張の globalStorage に追記するので、
// サイドバーの「振り分け」セクションにそのまま現れる（○×△ で評価できる）。
//
// 使い方:
//   node route.mjs pick <domain>                 その分野の推奨先と根拠を出す（記録しない）
//   node route.mjs log <domain> "タスク" --to claude|codex [--reason "..."]
//   node route.mjs list                          未評価の一覧
//   node route.mjs stats                         分野別の的中率と、表と実測のズレ
//   node route.mjs rules                         振り分け表を出す
//
// 表の差し替え: ~/.claude/claude-monitor-routing.json に配列を置く
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const STORAGE = path.join(
  os.homedir(),
  "AppData",
  "Roaming",
  "Code",
  "User",
  "globalStorage",
  "cutetora.claude-monitor"
);
const LOG = path.join(STORAGE, "routing-log.jsonl");
const RULES_OVERRIDE = path.join(os.homedir(), ".claude", "claude-monitor-routing.json");

// 拡張の DEFAULT_RULES と同じ内容。片方だけ直すとズレるので、変える時は両方。
const DEFAULT_RULES = [
  { key: "bugfix", label: "既存コードのバグ修正", recommend: "claude", confidence: "medium", basis: "SWE-bench Verified: Fable 5 = 95.0%" },
  { key: "refactor", label: "リファクタ・設計", recommend: "claude", confidence: "low", basis: "Coding Agent Index: Fable 5.1 70 vs Astra 67（僅差）" },
  { key: "longcontext", label: "大規模コードベース読解・長文脈", recommend: "claude", confidence: "low", basis: "AA-LCR: Opus 5 82% vs Astra 80%（僅差）" },
  { key: "research", label: "調査・知識の統合（ツール使用）", recommend: "claude", confidence: "medium", basis: "HLE(ツール有): Fable 5.1 65.0% vs Astra 57.2%" },
  { key: "agent-long", label: "長時間の自律作業・ターミナル", recommend: "codex", confidence: "high", basis: "Terminal-Bench 4.0: Astra 57.7 > Fable 55.8 > Opus 52.3" },
  { key: "webapp", label: "Webアプリ・UI構築", recommend: "codex", confidence: "medium", basis: "Code Arena WebDev: Astra 1797 vs Fable 5.1 1762" },
  { key: "math", label: "数学・アルゴリズム", recommend: "codex", confidence: "high", basis: "FrontierMath T4: Astra 97.6% vs Fable 87.8%" },
  { key: "security", label: "セキュリティ監査・脆弱性", recommend: "codex", confidence: "high", basis: "ExploitBench: Astra 100% vs Opus 5 70%" },
  { key: "browser", label: "ブラウザ操作・E2E", recommend: "codex", confidence: "high", basis: "Browser-use v2: Astra 77.3% vs Claude 50.5%" },
  { key: "automation", label: "業務自動化・SaaS操作", recommend: "codex", confidence: "high", basis: "AutomationBench-AA: Astra 67% vs Opus 5 54%" },
  { key: "review", label: "コードレビュー", recommend: "codex", confidence: "medium", basis: "能力差ではなく独立性（実装した側にレビューさせない）" },
  { key: "docs", label: "ドキュメント・日本語の文章", recommend: "claude", confidence: "low", basis: "該当ベンチなし。実績で決める" },
  // 以下は機能・導入の手間で決まるもの（2026-09-12 に codex 0.154.0 実機で確認）
  // 当初 Claude 専用とした skill/hook/subagent は Codex にもあった。片側限定は mcp-server のみ。
  { key: "game-asset", label: "ゲーム画像(スプライト/アイコン/テクスチャ)", recommend: "codex", confidence: "high", basis: "Codexの組み込みskill imagegen が game assets/sprites/透過切り抜きを明示対象にし、透過はアルファ保持の手順が規定済み(APIキー不要)。透過・複数枚の統一・指定サイズが要件になるので汎用画像と分ける" },
  { key: "image-gen", label: "画像生成(汎用・一枚絵)", recommend: "codex", confidence: "medium", basis: "Codexは組み込みskill imagegen(既定 gpt-image-2・APIキー不要)。最新は GPT-Image-2.5(2026-09-08)。Claude側も image-generator MCP 導入済みで Gemini flash/pro/imagen-4.0 が選べ、プレビュー→upgrade の二段はこちらが速い。優劣が用途次第なので medium" },
  { key: "saas-connect", label: "業務SaaS連携", recommend: "codex", confidence: "medium", basis: "公式プラグインで1コマンド導入(github/drive/calendar導入済)。ClaudeもMCPで可＝手間の差" },
  { key: "cloud-task", label: "クラウド作業・PR自動レビュー", recommend: "codex", confidence: "low", basis: "Codex Cloud + AGENTS.md。Claudeにも claude.ai/code あり。クラウドは枠の消費が速い" },
  { key: "mcp-server", label: "MCPサーバーとして公開", recommend: "claude", confidence: "high", exclusive: true, basis: "claude mcp serve がある。codex mcp は外部管理のみ・app-serverはMCPではない" },
];

function rules() {
  try {
    const d = JSON.parse(fs.readFileSync(RULES_OVERRIDE, "utf8"));
    if (Array.isArray(d) && d.length) return d;
  } catch {}
  return DEFAULT_RULES;
}

function read() {
  let txt;
  try {
    txt = fs.readFileSync(LOG, "utf8");
  } catch {
    return [];
  }
  const byId = new Map();
  for (const line of txt.split("\n")) {
    if (!line.trim()) continue;
    try {
      const o = JSON.parse(line);
      if (o && o.id) byId.set(o.id, o);
    } catch {}
  }
  return [...byId.values()].sort((a, b) => b.t - a.t);
}

function append(e) {
  fs.mkdirSync(STORAGE, { recursive: true });
  fs.appendFileSync(LOG, JSON.stringify(e) + "\n", "utf8");
}

const [, , cmd, ...rest] = process.argv;
const flag = (name, def = null) => {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 && rest[i + 1] ? rest[i + 1] : def;
};
const positional = rest.filter((a, i) => !a.startsWith("--") && !(i > 0 && rest[i - 1].startsWith("--")));

if (cmd === "rules") {
  for (const r of rules()) {
    console.log(`${r.key.padEnd(14)} ${r.recommend.padEnd(7)} ${r.exclusive ? "排他  " : `確度:${r.confidence.padEnd(6)}`} ${r.label}`);
    console.log(`             └ ${r.basis}`);
  }
} else if (cmd === "pick") {
  const r = rules().find((x) => x.key === positional[0]);
  if (!r) {
    console.error(`不明な分野: ${positional[0]}\n使える分野: ${rules().map((x) => x.key).join(", ")}`);
    process.exit(1);
  }
  console.log(JSON.stringify(r, null, 2));
} else if (cmd === "log") {
  const domain = positional[0];
  const task = positional[1] || "";
  const r = rules().find((x) => x.key === domain);
  const to = flag("to") || (r ? r.recommend : null);
  if (!domain || !task || !to) {
    console.error('使い方: node route.mjs log <domain> "タスク" [--to claude|codex] [--reason "..."]');
    process.exit(1);
  }
  const now = Date.now();
  const e = {
    id: `r${now.toString(36)}${Math.random().toString(36).slice(2, 7)}`,
    t: now,
    domain,
    task: task.slice(0, 300),
    routed: to,
    reason: flag("reason") || (r ? `table:${domain}` : "manual"),
    verdict: null,
    verdictAt: null,
    note: "",
  };
  if (r && r.exclusive) {
    console.log(`※ ${domain} は「機能の有無」で決まる項目。${r.recommend} でしかできないので、評価しても意味がないよ。`);
    console.log(`  ${r.basis}`);
    process.exit(0);
  }
  append(e);
  console.log(`記録: [${e.routed}] ${e.domain} — ${e.task}`);
  if (r) console.log(`根拠: ${r.basis}（確度 ${r.confidence}）`);
} else if (cmd === "eval") {
  const id = positional[0];
  const v = positional[1];
  if (!["win", "lose", "draw"].includes(v)) {
    console.error("使い方: node route.mjs eval <id> win|lose|draw [--note '...']");
    process.exit(1);
  }
  const cur = read().find((e) => e.id === id);
  if (!cur) {
    console.error(`見つからない id: ${id}`);
    process.exit(1);
  }
  append({ ...cur, verdict: v, verdictAt: Date.now(), note: flag("note") || "" });
  console.log(`評価: ${id} → ${v}`);
} else if (cmd === "list") {
  const pend = read().filter((e) => !e.verdict);
  if (!pend.length) console.log("未評価はありません");
  for (const e of pend) {
    console.log(`${e.id}  [${e.routed}] ${e.domain}  ${e.task}`);
  }
} else if (cmd === "stats") {
  const all = read();
  for (const r of rules().filter((x) => !x.exclusive)) {
    const mine = all.filter((e) => e.domain === r.key && e.verdict);
    if (!mine.length) continue;
    const win = mine.filter((e) => e.verdict === "win").length;
    let c = 0, x = 0;
    for (const e of mine) {
      if (e.verdict === "draw") continue;
      const w = e.verdict === "win" ? e.routed : e.routed === "claude" ? "codex" : "claude";
      if (w === "claude") c++; else x++;
    }
    const measured = c + x >= 5 && c !== x ? (c > x ? "claude" : "codex") : null;
    const mark = measured && measured !== r.recommend ? "  ← 表とズレ" : "";
    console.log(
      `${r.key.padEnd(12)} 推奨:${r.recommend.padEnd(7)} 的中 ${win}/${mine.length}` +
        (measured ? ` 実測:${measured}` : "") + mark
    );
  }
  const ev = all.filter((e) => e.verdict);
  console.log(`\n合計 ${all.length}件 / 評価済み ${ev.length}件` +
    (ev.length ? ` / 的中率 ${Math.round((ev.filter((e) => e.verdict === "win").length / ev.length) * 100)}%` : ""));
} else {
  console.log("route.mjs rules | pick <domain> | log <domain> \"task\" [--to X] | eval <id> win|lose|draw | list | stats");
}
