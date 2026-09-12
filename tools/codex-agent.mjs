#!/usr/bin/env node
// Codex を「サブエージェント」として使うランナー。
// 新規セッションを立てるか既存を継続するかを自動で判定し、実行して結果を返す。
//
// 使い方:
//   node codex-agent.mjs plan "タスク"                    判定だけ見る（実行しない）
//   node codex-agent.mjs run  "タスク" [オプション]        判定して実行し、結果を出す
//   node codex-agent.mjs send "メッセージ"                 実行中セッションへ割り込むだけ（queue）
//   node codex-agent.mjs sessions                          今あるセッションの一覧
//
// オプション:
//   --cwd <DIR>       作業ディレクトリ（既定: process.cwd()）
//   --parallel        並列前提。必ず新規 + git worktree で隔離する
//   --no-wait         結果を待たない（実行中なら queue で割り込む）
//   --schema <FILE>   最終応答の形を JSON Schema で指定（--output-schema）
//   --ref <FILE>      参照画像（繰り返し指定可）。キャラの一貫性を保つのに使う
//   --domain <KEY>    振り分け台帳に載せる分野（route.mjs の分野キー）
//   --timeout <SEC>   実行のタイムアウト（既定 900秒）
//   --dry-run         組み立てたコマンドを表示するだけ
//
// 設計メモは docs/pitfalls.md を見ること。特に:
//   - 実行中セッションへの resume はしない（挙動未検証）
//   - --dangerously-* 系のフラグは意図的に一切渡さない
//   - queue は即時実行ではない（次のターンで消費される）
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const CODEX_HOME = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
const STORAGE = path.join(
  os.homedir(), "AppData", "Roaming", "Code", "User", "globalStorage", "cutetora.claude-monitor"
);
const ROUTING_LOG = path.join(STORAGE, "routing-log.jsonl");

// --- codexdecide.ts と同じ値。片方だけ変えるとズレるので、変える時は両方 ---
const CONTEXT_WINDOW = 258_400;
const CONTEXT_SWITCH_RATIO = 0.8;
const STALE_MINUTES = 120;
const TOPIC_THRESHOLD = 0.15;

/**
 * codex の起動方法を決める。
 *
 * ⚠️ .cmd を cmd.exe 経由で起動すると **改行以降のプロンプトが捨てられる**（実測）。
 *    codex.cmd は中で `node <codex.js> %*` を呼ぶだけなので、codex.js を
 *    node で直接叩けば cmd.exe を挟まずに済み、改行も空白もそのまま渡る。
 * 戻り値: { cmd, prefix } … 実行は spawn(cmd, [...prefix, ...args])
 */
function resolveCodexLauncher() {
  const isWin = process.platform === "win32";
  const cmdName = isWin ? "codex.cmd" : "codex";

  // ① codex.js を直接叩く（最優先）
  const jsCandidates = [
    process.env.CODEX_JS,
    "I:/AI_Claud/npm-global/node_modules/@openai/codex/bin/codex.js",
    process.env.npm_config_prefix &&
      path.join(process.env.npm_config_prefix, "node_modules", "@openai", "codex", "bin", "codex.js"),
    process.env.APPDATA &&
      path.join(process.env.APPDATA, "npm", "node_modules", "@openai", "codex", "bin", "codex.js"),
  ];
  for (const c of jsCandidates) {
    try { if (c && fs.existsSync(c)) return { cmd: process.execPath, prefix: [c], label: "codex.js" }; } catch {}
  }

  // ② 見つからなければ従来の .cmd（改行入りプロンプトは渡せないので警告する）
  for (const c of [
    process.env.CODEX_BIN,
    process.env.npm_config_prefix && path.join(process.env.npm_config_prefix, cmdName),
    "I:/AI_Claud/npm-global/" + cmdName,
    process.env.APPDATA && path.join(process.env.APPDATA, "npm", cmdName),
  ]) {
    try { if (c && fs.existsSync(c)) return { cmd: c, prefix: [], label: cmdName, viaCmd: isWin }; } catch {}
  }
  return { cmd: cmdName, prefix: [], label: cmdName, viaCmd: isWin };
}

/* ---------- セッション読み取り（codexsession.ts の簡易版） ---------- */

function loadNames() {
  const out = new Map();
  try {
    for (const line of fs.readFileSync(path.join(CODEX_HOME, "session_index.jsonl"), "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const o = JSON.parse(line);
        if (o.id && o.thread_name) out.set(o.id, o.thread_name);
      } catch {}
    }
  } catch {}
  return out;
}

// 既定 12 だと、こちらが exec を連投した直後に VS Code 拡張のセッションが
// 走査窓から押し出される（実測: 画像生成を12回回したら拡張の4本が全部消えた）。
// send の宛先は押し出されやすい側なので、広めに見る。
function listRollouts(limit = 40) {
  const root = path.join(CODEX_HOME, "sessions");
  const found = [];
  const walk = (dir, depth) => {
    if (depth > 3) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full, depth + 1);
      else if (e.isFile() && e.name.startsWith("rollout-") && e.name.endsWith(".jsonl")) {
        try { found.push({ file: full, mtime: fs.statSync(full).mtimeMs }); } catch {}
      }
    }
  };
  walk(root, 0);
  found.sort((a, b) => b.mtime - a.mtime);
  return found.slice(0, limit).map((x) => x.file);
}

function parseSession(file, names) {
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch { return null; }
  let id = "", cwd = "", originator = "", lastAt = 0, lastUser = "", started = null, completed = null;
  let inputTokens = 0, contextWindow = null;
  for (const raw of text.split("\n")) {
    if (!raw) continue;
    let o;
    try { o = JSON.parse(raw); } catch { continue; }
    const t = o.timestamp ? Date.parse(o.timestamp) : NaN;
    if (!Number.isNaN(t) && t > lastAt) lastAt = t;
    const p = o.payload;
    if (!p || typeof p !== "object") continue;
    if (o.type === "session_meta") {
      if (p.session_id) id = p.session_id;
      if (p.cwd) cwd = p.cwd;
      // codex_vscode = VS Code 拡張が開いているセッション / codex_exec = CLI
      if (p.originator) originator = p.originator;
      continue;
    }
    if (o.type !== "event_msg") continue;
    if (p.type === "task_started") {
      started = p.turn_id ?? started;
      if (typeof p.model_context_window === "number") contextWindow = p.model_context_window;
    } else if (p.type === "task_complete") {
      completed = p.turn_id ?? completed;
    } else if (p.type === "user_message" && typeof p.message === "string" && p.message.trim()) {
      lastUser = p.message.replace(/\s+/g, " ").trim().slice(0, 200);
    } else if (p.type === "token_count") {
      const tt = p.info?.total_token_usage;
      if (tt && typeof tt.input_tokens === "number") inputTokens = tt.input_tokens;
    }
  }
  if (!lastAt) return null;
  if (!id) id = path.basename(file).replace(/^rollout-.*?-/, "").replace(/\.jsonl$/, "");
  const busy = started && started !== completed;
  const status = !busy ? "idle" : Date.now() - lastAt > 5 * 60 * 1000 ? "stalled" : "running";
  return { id, name: names.get(id) || lastUser.slice(0, 40) || "(無題)", cwd, originator, status, lastAt, lastUser, inputTokens, contextWindow };
}

function sessions() {
  const names = loadNames();
  return listRollouts().map((f) => parseSession(f, names)).filter(Boolean)
    .sort((a, b) => b.lastAt - a.lastAt);
}

/* ---------- 判定（codexdecide.ts と同じ規則） ---------- */

const normalizePath = (p) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

function topicOverlap(a, b) {
  const grams = (s) => {
    const out = new Set();
    const t = (s || "").toLowerCase();
    for (const w of t.match(/[a-z0-9_.-]{3,}/g) ?? []) out.add(w);
    const jp = t.replace(/[^ぁ-んァ-ヶ一-龠]/g, "");
    for (let i = 0; i + 2 <= jp.length; i++) out.add(jp.slice(i, i + 2));
    return out;
  };
  const A = grams(a), B = grams(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / Math.min(A.size, B.size);
}

function decide({ task, cwd, sessions: list, needResult, parallel }) {
  const now = Date.now();
  const dir = normalizePath(cwd);
  if (parallel) return { action: "new", sessionId: null, worktree: true, reason: "並列指定: 編集衝突を避けるため worktree で隔離" };

  const same = list.filter((s) => normalizePath(s.cwd) === dir);
  if (!same.length) return { action: "new", sessionId: null, worktree: false, reason: "同じ作業ディレクトリのセッションが無い" };

  const running = same.find((s) => s.status === "running");
  if (running && !needResult) {
    return { action: "queue", sessionId: running.id, worktree: false, reason: `実行中(${running.name})へ割り込み: 結果待ち不要なため queue` };
  }

  const idle = same.filter((s) => s.status !== "running")
    .filter((s) => now - s.lastAt <= STALE_MINUTES * 60 * 1000)
    .sort((a, b) => b.lastAt - a.lastAt);
  if (!idle.length) {
    return { action: "new", sessionId: null, worktree: false,
      reason: running ? `既存は実行中で結果待ちが必要なため新規（${running.name} は触らない）` : `待機中の新しいセッションが無い（${STALE_MINUTES}分以内が対象）` };
  }

  const best = idle[0];
  const win = best.contextWindow ?? CONTEXT_WINDOW;
  const used = win > 0 ? best.inputTokens / win : 0;
  if (used >= CONTEXT_SWITCH_RATIO) {
    return { action: "new", sessionId: null, worktree: false, reason: `既存(${best.name})の文脈が ${Math.round(used * 100)}% で圧縮が入るため新規` };
  }
  // 名前（スレッド要約）と直近の依頼の両方を見る。codexdecide.ts と同じ規則。
  const ov = Math.max(topicOverlap(task, best.name), topicOverlap(task, best.lastUser));
  if (ov < TOPIC_THRESHOLD) {
    return { action: "new", sessionId: null, worktree: false, reason: `既存(${best.name})と話題が離れている（一致度 ${ov.toFixed(2)}）ため新規` };
  }
  return { action: "resume", sessionId: best.id, worktree: false,
    reason: `既存(${best.name})を継続: 同ディレクトリ・待機中・文脈 ${Math.round(used * 100)}%・話題一致度 ${ov.toFixed(2)}` };
}

function buildArgs(d, task, cwd, schemaPath, images = []) {
  const common = ["--json"];
  if (schemaPath) common.push("--output-schema", schemaPath);
  // -i は可変長(`-i <FILE>...`)。フラグより後ろの PROMPT まで画像として食うので、
  // 画像を渡す時は PROMPT の直前に `--` を入れて位置引数の開始を明示する。
  // 実測: `-i ref.png "プロンプト"` → No prompt provided via stdin. で落ちる
  for (const f of images) common.push("-i", f);
  const sep = images.length ? ["--"] : [];
  // queue は --thread/--message のみ。-i は受け付けない（実測: codex queue --help）
  if (d.action === "queue") return ["queue", "--thread", d.sessionId, "--message", task];
  // ⚠️ フラグは PROMPT より前。後ろに置くとプロンプトの一部が引数として解釈される
  if (d.action === "resume") return ["exec", "resume", d.sessionId, ...common, ...sep, task];
  const args = ["exec", "-C", cwd, ...common];
  if (d.worktree) args.push("--worktree");
  args.push(...sep, task);
  return args;
}

/* ---------- 実行 ---------- */

function run(launcher, args, timeoutSec) {
  return new Promise((resolve) => {
    // codex.js を直接叩く場合は cmd.exe を挟まない（改行が保たれる）。
    // .cmd fallback の時だけ cmd.exe /c 経由になり、その場合は改行が落ちる。
    let cmd = launcher.cmd;
    let argv = [...launcher.prefix, ...args];
    if (launcher.viaCmd && String(cmd).toLowerCase().endsWith(".cmd")) {
      argv = ["/c", cmd, ...args];
      cmd = "cmd.exe";
    }
    // stdin は ignore のまま（pipe にすると空の <stdin> ブロックが足される）
    const proc = spawn(cmd, argv, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let out = "", err = "";
    const events = [];
    const timer = setTimeout(() => { try { proc.kill(); } catch {} }, timeoutSec * 1000);

    proc.stdout.on("data", (c) => {
      const s = c.toString("utf8");
      out += s;
      // --json は JSONL。進捗を拾って標準エラーへ流す（結果と混ぜない）
      for (const line of s.split("\n")) {
        if (!line.trim()) continue;
        try {
          const o = JSON.parse(line);
          events.push(o);
          // イベント形式が2系統ある（実測 2026-09-13）:
          //   rollout ログ : {type:"event_msg", payload:{type:"agent_message", message}}
          //   exec --json  : {type:"item.completed", item:{type:"agent_message", text}}
          const b = o.item || o.payload || o;
          const t = b.type || o.type;
          const msg = b.message || b.text;
          if (t === "agent_message" && msg) process.stderr.write(`  … ${String(msg).replace(/\s+/g, " ").slice(0, 90)}\n`);
          else if (t === "web_search_end" && b.query) process.stderr.write(`  ⚙ 検索: ${String(b.query).slice(0, 70)}\n`);
          else if ((t === "custom_tool_call" || t === "command_execution") && (b.name || b.command))
            process.stderr.write(`  ⚙ ${String(b.name || b.command).slice(0, 70)}\n`);
        } catch {}
      }
    });
    proc.stderr.on("data", (c) => { err += c.toString("utf8"); });
    proc.on("error", (e) => { clearTimeout(timer); resolve({ code: -1, out, err: String(e), events }); });
    proc.on("close", (code) => { clearTimeout(timer); resolve({ code, out, err, events }); });
  });
}

/** 生成された画像のパスを拾う（バイナリは返さない。パスだけ渡す） */
function findGeneratedImages(sinceMs) {
  const root = path.join(CODEX_HOME, "generated_images");
  const out = [];
  const walk = (d, depth) => {
    if (depth > 2) return;
    let entries = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full, depth + 1);
      else if (/\.(png|jpe?g|webp)$/i.test(e.name)) {
        try { if (fs.statSync(full).mtimeMs >= sinceMs) out.push(full); } catch {}
      }
    }
  };
  walk(root, 0);
  return out;
}

function logRouting(domain, task, reason) {
  if (!domain) return null;
  const now = Date.now();
  const e = {
    id: `r${now.toString(36)}${Math.random().toString(36).slice(2, 7)}`,
    t: now, domain, task: task.slice(0, 300), routed: "codex",
    reason: `codex-agent: ${reason}`.slice(0, 300),
    verdict: null, verdictAt: null, note: "",
  };
  try {
    fs.mkdirSync(STORAGE, { recursive: true });
    fs.appendFileSync(ROUTING_LOG, JSON.stringify(e) + "\n", "utf8");
    return e.id;
  } catch { return null; }
}

/* ---------- CLI ---------- */

const [, , cmd, ...rest] = process.argv;
const flag = (n, d = null) => { const i = rest.indexOf(`--${n}`); return i >= 0 && rest[i + 1] ? rest[i + 1] : d; };
const has = (n) => rest.includes(`--${n}`);
// --ref は繰り返し指定できる（参照画像）
const flags = (n) => rest.flatMap((a, i) => (a === `--${n}` && rest[i + 1] ? [rest[i + 1]] : []));
const positional = rest.filter((a, i) => !a.startsWith("--") && !(i > 0 && rest[i - 1].startsWith("--") && !["parallel", "no-wait", "dry-run"].includes(rest[i - 1].slice(2))));

const task = positional[0] || "";
const cwd = flag("cwd", process.cwd());
const needResult = !has("no-wait");
const parallel = has("parallel");
const refs = flags("ref");

if (cmd === "sessions") {
  const list = sessions();
  if (!list.length) console.log("セッションがありません");
  for (const s of list) {
    const win = s.contextWindow ?? CONTEXT_WINDOW;
    const pct = win ? Math.round((s.inputTokens / win) * 100) : 0;
    const via = s.originator === "codex_vscode" ? " ★VS Code" : "";
    console.log(`[${s.status.padEnd(7)}] ${s.id}${via}`);
    console.log(`   名前: ${s.name}`);
    console.log(`   cwd : ${s.cwd}`);
    console.log(`   文脈: ${s.inputTokens.toLocaleString()} / ${win.toLocaleString()} (${pct}%)   最終: ${new Date(s.lastAt).toLocaleString()}`);
  }
} else if (cmd === "plan" || cmd === "run" || cmd === "send") {
  if (!task) {
    console.error('使い方: node codex-agent.mjs plan|run|send "タスク" [--cwd DIR] [--parallel] [--no-wait] [--schema FILE] [--domain KEY]');
    process.exit(1);
  }
  const list = sessions();
  const d = cmd === "send"
    ? (() => {
        const dir = normalizePath(cwd);
        const here = list.filter((s) => normalizePath(s.cwd) === dir);
        // VS Code 拡張のセッション(codex_vscode)を最優先で狙う。
        // これに queue すると、拡張のパネルにこちらの依頼がそのまま流れる＝画面で見える。
        // CLI 側(codex_exec)に投げても拡張には何も表示されないので、順序が重要。
        const target = here.find((s) => s.originator === "codex_vscode")
          || list.find((s) => s.originator === "codex_vscode")
          || here[0] || list[0];
        if (!target) {
          return { action: "new", sessionId: null, worktree: false, reason: "send: 対象セッションが無いので新規" };
        }
        const via = target.originator === "codex_vscode" ? "VS Code 拡張" : "CLI";
        return { action: "queue", sessionId: target.id, worktree: false,
          reason: `send: ${via}のセッション(${target.name})へ流し込み` };
      })()
    : decide({ task, cwd, sessions: list, needResult, parallel });

  const launcher = resolveCodexLauncher();
  const args = buildArgs(d, task, cwd, flag("schema"), refs);
  if (launcher.viaCmd) {
    console.log("⚠️ codex.js が見つからず .cmd 経由で起動します。改行入りプロンプトは1行目しか届きません。");
  }

  console.log(`判断: ${d.action}${d.sessionId ? ` (${d.sessionId})` : ""}${d.worktree ? " +worktree" : ""}`);
  console.log(`理由: ${d.reason}`);
  const brief1 = (a) => (/[\s]/.test(a) ? `"${a.replace(/\s+/g, " ").slice(0, 50)}…"` : a);
  console.log(`コマンド: ${launcher.label} ${args.map(brief1).join(" ")}`);

  if (cmd === "plan" || has("dry-run")) process.exit(0);

  const logged = logRouting(flag("domain"), task, d.reason);
  if (logged) console.log(`台帳: ${logged}（パネルで ○×△ を付けてね）`);

  const startedAt = Date.now();
  let r = await run(launcher, args, Number(flag("timeout", "900")));

  // 拡張がパネルで掴んでいるセッションは resume できない（ログからは判別不能）。
  // その理由で落ちた時だけ新規に切り替えて再実行する。
  if (r.code !== 0 && d.action === "resume" && /active writer|thread-store conflict/i.test(r.err + r.out)) {
    console.log("→ 拡張がセッションを開いているため resume 不可。新規に切り替えて再実行");
    const d2 = { action: "new", sessionId: null, worktree: d.worktree, reason: `${d.reason} → writer競合で新規に切替` };
    r = await run(launcher, buildArgs(d2, task, cwd, flag("schema"), refs), Number(flag("timeout", "900")));
  }
  console.log(`\n--- 終了 (exit ${r.code}) ---`);

  if (d.action === "queue") {
    console.log(r.out.trim() || "(キューに積みました。次のターンで処理されます)");
  } else {
    // 最終応答を取り出す。イベント形式が2系統あるので両方見る（docs/pitfalls.md 参照）
    let text = "";
    for (const o of [...r.events].reverse()) {
      const b = o.item || o.payload || o;
      const t = b.type || o.type;
      if (t === "task_complete" && b.last_agent_message) { text = b.last_agent_message; break; }
      if (t === "agent_message" && (b.text || b.message)) { text = b.text || b.message; break; }
    }
    console.log(text || "(応答が取れませんでした)");
    // Codex 側の枠消費を把握するため使用量も出す
    const usage = [...r.events].reverse().find((o) => o.type === "turn.completed" && o.usage)?.usage;
    if (usage) {
      console.log(
        `\n[使用量] in ${(usage.input_tokens ?? 0).toLocaleString()}` +
        ` (cached ${(usage.cached_input_tokens ?? 0).toLocaleString()})` +
        ` / out ${(usage.output_tokens ?? 0).toLocaleString()}`
      );
    }
  }
  if (r.err.trim()) console.log(`\n[stderr] ${r.err.trim().slice(0, 400)}`);

  const imgs = findGeneratedImages(startedAt);
  if (imgs.length) {
    console.log(`\n生成画像 ${imgs.length}件（パスのみ。必要な1枚だけ読むこと）:`);
    for (const f of imgs) console.log(`  ${f}`);
  }
} else {
  console.log('codex-agent.mjs sessions | plan "タスク" | run "タスク" | send "メッセージ"');
  console.log("  --cwd DIR / --parallel / --no-wait / --schema FILE / --domain KEY / --timeout SEC / --dry-run");
}
