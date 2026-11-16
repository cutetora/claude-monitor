import * as fs from "fs";
import * as path from "path";
import type { Tok, UsageRow } from "./savings";

/**
 * Flow パネル用のデータ層。今のセッションで「誰が何をしているか」を会話ログから追う。
 *
 * ログ（~/.claude/projects/<proj>/<session>.jsonl）は数十MBになるため、
 * 毎回まるごと読まずに前回のバイト位置から後ろだけ読む（TailReader）。
 * 形式は公開仕様ではないので、知らない行・壊れた行は黙って飛ばす。
 * advisor の記録の形は docs/pitfalls.md に実測を残してある。
 */

export type Family = "sonnet" | "haiku" | "opus" | "fable" | "other";

export function familyOf(model: string | null | undefined): Family {
  const m = (model || "").toLowerCase();
  if (m.includes("sonnet")) return "sonnet";
  if (m.includes("haiku")) return "haiku";
  if (m.includes("opus")) return "opus";
  if (m.includes("fable")) return "fable";
  return "other";
}

/** ファイル末尾を差分で読む。書きかけの最終行は次回に回す。 */
export class TailReader {
  offset = 0;
  private rest: Buffer = Buffer.alloc(0);
  private birth = 0;

  /** reset=true はファイルが縮んだ・作り直された（＝呼び出し側は状態を捨てて読み直す） */
  readNew(file: string): { lines: string[]; reset: boolean } {
    let st: fs.Stats;
    try {
      st = fs.statSync(file);
    } catch {
      return { lines: [], reset: false };
    }
    let reset = false;
    if (st.size < this.offset || (this.birth !== 0 && st.birthtimeMs !== this.birth)) {
      this.offset = 0;
      this.rest = Buffer.alloc(0);
      reset = true;
    }
    this.birth = st.birthtimeMs;
    if (st.size === this.offset) return { lines: [], reset };

    const want = st.size - this.offset;
    const buf = Buffer.alloc(want);
    let got = 0;
    try {
      const fd = fs.openSync(file, "r");
      try {
        got = fs.readSync(fd, buf, 0, want, this.offset);
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return { lines: [], reset };
    }
    this.offset += got;
    const all = this.rest.length ? Buffer.concat([this.rest, buf.subarray(0, got)]) : buf.subarray(0, got);
    // 改行バイトで切るので、UTF-8 の多バイト文字が途中で割れることはない
    const nl = all.lastIndexOf(0x0a);
    if (nl < 0) {
      this.rest = Buffer.from(all);
      return { lines: [], reset };
    }
    this.rest = Buffer.from(all.subarray(nl + 1));
    const lines = all
      .subarray(0, nl)
      .toString("utf8")
      .split("\n")
      .map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l))
      .filter((l) => l.length > 0);
    return { lines, reset };
  }
}

export type EventKind = "prompt" | "notice" | "tool" | "spawn" | "subdone" | "subfail" | "advisor" | "unity" | "end";

export interface FlowEvent {
  id: number;
  at: number;
  kind: EventKind;
  family: Family;
  who: string;
  text: string;
  /** spawn / subdone / subfail は Agent 呼び出しの tool_use id */
  ref?: string;
}

export interface AdvisorCall {
  at: number;
  model: string;
  inputTokens: number;
  outputTokens: number;
}

interface RawUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  iterations?: Array<{ type?: string; model?: string; input_tokens?: number; output_tokens?: number; cache_creation_input_tokens?: number }>;
}

interface Block {
  type?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  text?: string;
  tool_use_id?: string;
  is_error?: boolean;
}

const MAX_EVENTS = 60;
/** Unity MCP のツール名。Claude Code は mcp__<サーバー名>__<ツール名> で記録する（サーバー名は ai-game-developer が標準） */
const UNITY_RE = /^mcp__(?:ai-game-developer|unity[a-z0-9_-]*)__/i;

function firstLine(s: string, max = 48): string {
  const line = s.split("\n").find((l) => l.trim()) || "";
  const t = line.trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
}

/**
 * api-request 行（数十KBある）から、送ったモデルと effort だけを正規表現で抜く。JSON.parse はしない。
 * effort は params.output_config.effort に入る（2.1.312 で実測）。
 */
export function parseApiRequest(raw: string): { model: string; effort: string | null } | null {
  if (!raw.startsWith('{"type":"api-request"')) return null;
  const m = /"params":\{"model":"([^"]+)"/.exec(raw);
  if (!m) return null;
  const i = raw.indexOf('"output_config"');
  const e = i >= 0 ? /"effort":"([a-z]+)"/.exec(raw.slice(i, i + 200)) : null;
  return { model: m[1], effort: e ? e[1] : null };
}

/** ツール呼び出しを「Edit auth.ts」のような短い表示にする */
export function describeTool(name: string, input: Record<string, unknown> | undefined): string {
  const i = input || {};
  const str = (k: string) => (typeof i[k] === "string" ? (i[k] as string) : "");
  const base = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() || p;
  switch (name) {
    case "Read":
    case "Edit":
    case "Write":
    case "NotebookEdit":
      return `${name} ${base(str("file_path") || str("notebook_path"))}`.trim();
    case "Bash":
    case "PowerShell":
      return `${name} ${firstLine(str("description") || str("command"), 36)}`.trim();
    case "Grep":
    case "Glob":
      return `${name} ${firstLine(str("pattern"), 30)}`.trim();
    case "Agent":
    case "Task":
      return `${name} ${firstLine(str("description"), 30)}`.trim();
    default:
      // mcp__claude-in-chrome__browser_batch → browser_batch
      return name.startsWith("mcp__") ? name.split("__").slice(2).join("__") || name : name;
  }
}

/**
 * 親セッション1本の状態。行を順に流し込むだけの純粋なクラス（ファイルを触らない）。
 */
export class SessionState {
  model: string | null = null;
  turn: "idle" | "run" | "end" = "idle";
  turnStartedAt = 0;
  endedAt = 0;
  lastAt = 0;
  lastTool: string | null = null;
  toolCalls = 0;
  ctxTokens = 0;
  /** メイン（サブエージェントを除く）が使ったトークン。モデル名 → 種別ごとの合計 */
  usage = new Map<string, { in: number; out: number; cacheRead: number; cacheWrite: number }>();
  title = "";
  /** モデル → 直近のリクエストの effort（タイトル生成など別モデルの要求も混ざるので、モデルごとに持つ） */
  efforts = new Map<string, string>();
  get effort(): string | null {
    return (this.model && this.efforts.get(this.model)) || null;
  }
  advisorEnabled = false;
  advisorModel: string | null = null;
  advisorCalls: AdvisorCall[] = [];
  /** 続きメモ用: 会話ログから拾う事実だけ（要約はしない） */
  cwd: string | null = null;
  gitBranch: string | null = null;
  sessionId: string | null = null;
  prompts: string[] = [];
  todos: Array<{ content: string; status: string }> = [];
  edited: string[] = [];
  commands: string[] = [];
  lastText = "";
  /** Unity MCP（ai-game-developer）の呼び出し。Claude が呼んだ分だけ見える（エディタ側の状態は見えない） */
  unity = { calls: 0, errors: 0, lastAt: 0, lastTool: null as string | null, lastError: false, pending: new Set<string>() };
  /** Agent 呼び出しの tool_use id → 起動情報 */
  spawns = new Map<string, { at: number; type: string; desc: string; error: boolean }>();
  events: FlowEvent[] = [];

  private seq = 0;
  // 1つの応答は content ブロックごとに別の行へ書かれ、全行に同じ usage が付く。id で1回にまとめる
  private seenMsg = new Set<string>();
  private advisorIters = new Map<string, { iters: AdvisorCall[]; used: number }>();
  private seenBlock = new Set<string>();
  private endedMsg = new Set<string>();

  pushEvent(e: Omit<FlowEvent, "id">) {
    this.events.push({ ...e, id: ++this.seq });
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
  }

  apply(lines: string[]) {
    for (const l of lines) this.applyLine(l);
  }

  applyLine(raw: string) {
    const req = parseApiRequest(raw);
    if (req) {
      if (req.effort) this.efforts.set(req.model, req.effort);
      return;
    }
    // 関係する行だけ JSON パースする（ログの大半は api-request 等の大きな行）
    if (
      !raw.includes('"type":"assistant"') &&
      !raw.includes('"type":"user"') &&
      !raw.includes('"ai-title"') &&
      !raw.includes('"advisor_tool"')
    )
      return;
    let o: {
      type?: string;
      timestamp?: string;
      isSidechain?: boolean;
      isMeta?: boolean;
      aiTitle?: string;
      cwd?: string;
      gitBranch?: string;
      sessionId?: string;
      attachment?: { type?: string; available?: boolean; model?: string };
      message?: { id?: string; model?: string; stop_reason?: string | null; usage?: RawUsage; content?: unknown };
    };
    try {
      o = JSON.parse(raw);
    } catch {
      return;
    }
    if (o.isSidechain) return;
    if (typeof o.cwd === "string") this.cwd = o.cwd;
    if (typeof o.gitBranch === "string") this.gitBranch = o.gitBranch;
    if (typeof o.sessionId === "string") this.sessionId = o.sessionId;
    const t = Date.parse(o.timestamp || "") || this.lastAt;
    switch (o.type) {
      case "ai-title":
        if (typeof o.aiTitle === "string") this.title = o.aiTitle;
        return;
      case "attachment":
        if (o.attachment?.type === "advisor_tool") {
          this.advisorEnabled = o.attachment.available !== false;
          this.advisorModel = o.attachment.model ?? this.advisorModel;
        }
        return;
      case "assistant":
        this.onAssistant(o.message || {}, t);
        return;
      case "user":
        if (!o.isMeta) this.onUser(o.message || {}, t);
        return;
    }
  }

  private onAssistant(
    m: { id?: string; model?: string; stop_reason?: string | null; usage?: RawUsage; content?: unknown },
    t: number
  ) {
    if (m.model && m.model !== "<synthetic>") this.model = m.model;
    this.lastAt = t;
    const mid = m.id || "";
    // 終わった応答の残りの行（同じ id）で「作業中」に戻さない
    if (this.turn !== "run" && !this.endedMsg.has(mid)) {
      this.turn = "run";
      if (!this.turnStartedAt || this.endedAt >= this.turnStartedAt) this.turnStartedAt = t;
    }
    if (mid && !this.seenMsg.has(mid)) {
      this.seenMsg.add(mid);
      const u = m.usage;
      if (u) {
        const ctx = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
        if (ctx > 0) this.ctxTokens = ctx;
        // メインの消費をモデル別に積む（節約カードの計算用）。advisor の分は usage 直下に入らないので二重にならない
        if (m.model && m.model !== "<synthetic>") {
          const cur = this.usage.get(m.model) || { in: 0, out: 0, cacheRead: 0, cacheWrite: 0 };
          cur.in += u.input_tokens || 0;
          cur.out += u.output_tokens || 0;
          cur.cacheRead += u.cache_read_input_tokens || 0;
          cur.cacheWrite += u.cache_creation_input_tokens || 0;
          this.usage.set(m.model, cur);
        }
        // advisor の分は usage 直下に入らず、iterations[] に type:"advisor_message" で入る
        const iters = (u.iterations || [])
          .filter((it) => it.type === "advisor_message")
          .map((it) => ({ at: t, model: it.model || "", inputTokens: it.input_tokens || 0, outputTokens: it.output_tokens || 0 }));
        if (iters.length) this.advisorIters.set(mid, { iters, used: 0 });
      }
    }

    const blocks = Array.isArray(m.content) ? (m.content as Block[]) : [];
    for (const b of blocks) {
      const bid = b.id || "";
      if (bid && this.seenBlock.has(bid)) continue;
      if (bid) this.seenBlock.add(bid);
      if (b.type === "tool_use" && b.name) {
        this.toolCalls++;
        this.lastTool = describeTool(b.name, b.input);
        this.noteForHandoff(b.name, b.input);
        if (UNITY_RE.test(b.name)) {
          const tool = b.name.replace(UNITY_RE, "");
          this.unity.calls++;
          this.unity.lastAt = t;
          this.unity.lastTool = tool;
          if (bid) this.unity.pending.add(bid);
          this.pushEvent({ at: t, kind: "unity", family: "other", who: "unity", text: tool });
        } else if ((b.name === "Agent" || b.name === "Task") && bid) {
          const type = typeof b.input?.subagent_type === "string" ? (b.input.subagent_type as string) : "general-purpose";
          const desc = typeof b.input?.description === "string" ? (b.input.description as string) : "";
          this.spawns.set(bid, { at: t, type, desc, error: false });
          this.pushEvent({ at: t, kind: "spawn", family: familyOf(this.model), who: type, text: desc || "起動", ref: bid });
        } else {
          this.pushEvent({ at: t, kind: "tool", family: familyOf(this.model), who: familyOf(this.model), text: this.lastTool });
        }
      } else if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
        this.lastText = b.text.trim().slice(0, 2000);
      } else if (b.type === "server_tool_use" && b.name === "advisor") {
        const slot = this.advisorIters.get(mid);
        const it = slot && slot.used < slot.iters.length ? slot.iters[slot.used++] : undefined;
        const call: AdvisorCall = it ?? { at: t, model: this.advisorModel || "", inputTokens: 0, outputTokens: 0 };
        call.at = t;
        this.advisorCalls.push(call);
        const k = call.inputTokens ? ` · 読込 ${Math.round(call.inputTokens / 1000)}k` : "";
        this.pushEvent({ at: t, kind: "advisor", family: familyOf(call.model || this.advisorModel), who: "advisor", text: `相談${k}` });
      }
    }

    // stop_reason は応答が終わってから全行に付く。tool_use 以外で止まった＝このターンの作業は終わり
    const sr = m.stop_reason;
    if (sr && sr !== "tool_use" && sr !== "pause_turn" && mid && !this.endedMsg.has(mid)) {
      this.endedMsg.add(mid);
      this.turn = "end";
      this.endedAt = t;
      this.lastTool = null;
      this.pushEvent({ at: t, kind: "end", family: familyOf(this.model), who: familyOf(this.model), text: "作業終了" });
    }
  }

  private noteForHandoff(name: string, input: Record<string, unknown> | undefined) {
    const i = input || {};
    if (name === "TodoWrite" && Array.isArray(i.todos)) {
      this.todos = (i.todos as Array<{ content?: unknown; status?: unknown }>)
        .filter((x) => typeof x.content === "string")
        .map((x) => ({ content: String(x.content).slice(0, 200), status: String(x.status || "pending") }));
    } else if ((name === "Edit" || name === "Write" || name === "NotebookEdit") && (typeof i.file_path === "string" || typeof i.notebook_path === "string")) {
      const f = String(i.file_path || i.notebook_path);
      this.edited = this.edited.filter((x) => x !== f);
      this.edited.push(f);
      if (this.edited.length > 40) this.edited.shift();
    } else if ((name === "Bash" || name === "PowerShell") && typeof i.command === "string") {
      this.commands.push(String(i.description || i.command).replace(/\s+/g, " ").slice(0, 160));
      if (this.commands.length > 10) this.commands.shift();
    }
  }

  private onUser(m: { content?: unknown }, t: number) {
    this.lastAt = t;
    const c = m.content;
    if (typeof c === "string") {
      this.startTurn(c, t);
      return;
    }
    if (!Array.isArray(c)) return;
    let text = "";
    for (const b of c as Block[]) {
      if (b.type === "tool_result" && b.tool_use_id) {
        if (this.unity.pending.delete(b.tool_use_id)) {
          this.unity.lastAt = t;
          this.unity.lastError = !!b.is_error;
          if (b.is_error) this.unity.errors++;
        }
        const sp = this.spawns.get(b.tool_use_id);
        if (sp && b.is_error && !sp.error) {
          sp.error = true;
          this.pushEvent({ at: t, kind: "subfail", family: "other", who: sp.type, text: "失敗", ref: b.tool_use_id });
        }
      } else if (b.type === "text" && typeof b.text === "string" && !text) {
        text = b.text;
      }
    }
    if (text) this.startTurn(text, t);
  }

  private startTurn(text: string, t: number) {
    this.turn = "run";
    this.turnStartedAt = t;
    this.lastTool = null;
    // 通知やフックが差し込むユーザー行（<task-notification> 等）は指示と分けて出す
    const s = text.trimStart();
    if (s.startsWith("<") || s.startsWith("[Request interrupted")) {
      this.pushEvent({ at: t, kind: "notice", family: "other", who: "通知", text: firstLine(s.replace(/<[^>]+>/g, " ")) || "通知" });
    } else {
      this.pushEvent({ at: t, kind: "prompt", family: "other", who: "you", text: firstLine(s) });
      this.prompts.push(s.slice(0, 1500));
      if (this.prompts.length > 6) this.prompts.shift();
    }
  }
}

// ===================== サブエージェント =====================

export type SubState = "run" | "done" | "fail" | "stalled";

export interface SubInfo {
  id: string;
  toolUseId: string;
  agentType: string;
  description: string;
  model: string | null;
  family: Family;
  state: SubState;
  startedAt: number;
  lastAt: number;
  toolCalls: number;
  lastTool: string | null;
  /** 直近のリクエストの effort（api-request 行から。取れなければ null） */
  effort: string | null;
  /** このエージェントが使ったトークン（message.id で重複を除いた合計） */
  tokens: { in: number; out: number; cacheRead: number; cacheWrite: number };
}

/** 相談役サブエージェントの名前。Flow はこの名前で見分けて、サブの枠ではなく専用のカードに出す。 */
export const CONSULT_AGENT = "opus-advisor";

export function splitConsult(subs: SubInfo[]): { subs: SubInfo[]; consult: SubInfo[] } {
  return { subs: subs.filter((x) => x.agentType !== CONSULT_AGENT), consult: subs.filter((x) => x.agentType === CONSULT_AGENT) };
}

/** これを超えて更新が無い実行中エージェントは「止まってる？」扱い */
const STALL_MS = 10 * 60 * 1000;

interface SubTrack {
  file: string;
  metaFile: string;
  metaMtime: number;
  tail: TailReader;
  info: SubInfo;
  finished: boolean;
  seenBlock: Set<string>;
  seenMsg: Set<string>;
}

function findAgentFiles(dir: string, depth = 0, out: string[] = []): string[] {
  if (depth > 3) return out;
  let ents: fs.Dirent[];
  try {
    ents = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) findAgentFiles(p, depth + 1, out);
    else if (e.name.startsWith("agent-") && e.name.endsWith(".jsonl")) out.push(p);
  }
  return out;
}

/** セッション1本と、その配下のサブエージェントを追う。ファイルを読むのはここだけ。 */
export class FlowSession {
  readonly file: string;
  readonly sessionId: string;
  readonly project: string;
  state = new SessionState();
  private tail = new TailReader();
  private subs = new Map<string, SubTrack>();
  private lastSubScan = 0;

  constructor(file: string) {
    this.file = file;
    this.sessionId = path.basename(file, ".jsonl");
    this.project = path.basename(path.dirname(file));
  }

  /** 変化があれば true */
  poll(now = Date.now()): boolean {
    let changed = false;
    const r = this.tail.readNew(this.file);
    if (r.reset) {
      this.state = new SessionState();
      changed = true;
    }
    if (r.lines.length) {
      this.state.apply(r.lines);
      changed = true;
    }
    if (now - this.lastSubScan > 1500 || changed) {
      this.lastSubScan = now;
      if (this.scanSubs(now)) changed = true;
    }
    for (const tr of this.subs.values()) if (this.pollSub(tr, now)) changed = true;
    return changed;
  }

  private scanSubs(now: number): boolean {
    const dir = path.join(path.dirname(this.file), this.sessionId, "subagents");
    let changed = false;
    for (const f of findAgentFiles(dir)) {
      if (this.subs.has(f)) continue;
      const id = path.basename(f, ".jsonl");
      this.subs.set(f, {
        file: f,
        metaFile: f.replace(/\.jsonl$/, ".meta.json"),
        metaMtime: 0,
        tail: new TailReader(),
        finished: false,
        seenBlock: new Set(),
        seenMsg: new Set(),
        info: {
          id,
          toolUseId: "",
          agentType: "",
          description: "",
          model: null,
          family: "other",
          state: "run",
          startedAt: 0,
          lastAt: now,
          toolCalls: 0,
          lastTool: null,
          tokens: { in: 0, out: 0, cacheRead: 0, cacheWrite: 0 },
          effort: null,
        },
      });
      changed = true;
    }
    return changed;
  }

  private pollSub(tr: SubTrack, now: number): boolean {
    let changed = false;
    const info = tr.info;
    // meta.json の finished が完了の権威（バックグラウンド起動だと親の tool_result はすぐ返るため）
    try {
      const mt = fs.statSync(tr.metaFile).mtimeMs;
      if (mt !== tr.metaMtime) {
        tr.metaMtime = mt;
        const meta = JSON.parse(fs.readFileSync(tr.metaFile, "utf8").replace(/^﻿/, "")) as {
          agentType?: string;
          description?: string;
          toolUseId?: string;
          finished?: boolean;
          pickedEffortModel?: string;
        };
        info.agentType = meta.agentType || info.agentType;
        info.description = meta.description || info.description;
        info.toolUseId = meta.toolUseId || info.toolUseId;
        if (!info.model && meta.pickedEffortModel) info.model = meta.pickedEffortModel;
        if (meta.finished && !tr.finished) {
          tr.finished = true;
          const sp = this.state.spawns.get(info.toolUseId);
          const fail = !!sp?.error;
          // 初回読み込みで昔の完了を拾った時も、時刻は meta の更新時刻にする（ログの並びが崩れないように）
          if (!fail)
            this.state.pushEvent({ at: Math.min(now, mt), kind: "subdone", family: familyOf(info.model), who: info.agentType || "agent", text: "完了", ref: info.toolUseId });
        }
        changed = true;
      }
    } catch {
      /* meta がまだ無い・書き途中 */
    }

    const r = tr.tail.readNew(tr.file);
    for (const raw of r.lines) {
      const req = parseApiRequest(raw);
      if (req) {
        if (req.effort) info.effort = req.effort;
        if (!info.model) info.model = req.model;
        changed = true;
        continue;
      }
      if (!raw.includes('"type":"assistant"')) {
        if (!info.startedAt && raw.includes('"timestamp"')) {
          try {
            info.startedAt = Date.parse((JSON.parse(raw) as { timestamp?: string }).timestamp || "") || 0;
          } catch {
            /* skip */
          }
        }
        continue;
      }
      let o: { timestamp?: string; message?: { id?: string; model?: string; usage?: RawUsage; content?: unknown } };
      try {
        o = JSON.parse(raw);
      } catch {
        continue;
      }
      const t = Date.parse(o.timestamp || "") || now;
      if (!info.startedAt) info.startedAt = t;
      info.lastAt = t;
      if (o.message?.model && o.message.model !== "<synthetic>") info.model = o.message.model;
      const mid = o.message?.id;
      const u = o.message?.usage;
      if (u && mid && !tr.seenMsg.has(mid)) {
        tr.seenMsg.add(mid);
        info.tokens.in += u.input_tokens || 0;
        info.tokens.out += u.output_tokens || 0;
        info.tokens.cacheRead += u.cache_read_input_tokens || 0;
        info.tokens.cacheWrite += u.cache_creation_input_tokens || 0;
      }
      const blocks = Array.isArray(o.message?.content) ? (o.message!.content as Block[]) : [];
      for (const b of blocks) {
        if (b.type !== "tool_use" || !b.name) continue;
        if (b.id && tr.seenBlock.has(b.id)) continue;
        if (b.id) tr.seenBlock.add(b.id);
        info.toolCalls++;
        info.lastTool = describeTool(b.name, b.input);
      }
      changed = true;
    }

    info.family = familyOf(info.model);
    const sp = this.state.spawns.get(info.toolUseId);
    const next: SubState = sp?.error ? "fail" : tr.finished ? "done" : now - info.lastAt > STALL_MS ? "stalled" : "run";
    if (next !== info.state) {
      info.state = next;
      changed = true;
    }
    return changed;
  }

  /** 表示用: 実行中を先に、次に最近終わったもの */
  subList(): SubInfo[] {
    return [...this.subs.values()]
      .map((s) => s.info)
      .sort((a, b) => {
        const ra = a.state === "run" ? 1 : 0;
        const rb = b.state === "run" ? 1 : 0;
        if (ra !== rb) return rb - ra;
        return (b.lastAt || b.startedAt) - (a.lastAt || a.startedAt);
      });
  }
}

// ===================== セッションの選び方 =====================

/** Claude Code がプロジェクトのフォルダ名に使う形（英数字以外を - に置き換える） */
export function encodeProjectDir(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

function newestJsonl(dir: string): { file: string; mtime: number } | null {
  let best: { file: string; mtime: number } | null = null;
  let ents: fs.Dirent[];
  try {
    ents = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const e of ents) {
    if (!e.isFile() || !e.name.endsWith(".jsonl")) continue;
    const p = path.join(dir, e.name);
    try {
      const mt = fs.statSync(p).mtimeMs;
      if (!best || mt > best.mtime) best = { file: p, mtime: mt };
    } catch {
      /* skip */
    }
  }
  return best;
}

/**
 * 表示するセッションを選ぶ。開いているフォルダのセッションを優先し、
 * 無ければ直近 fallbackMs 以内に動いた全プロジェクトの中で最新のもの。
 * 同じフォルダで複数のセッションが同時に動いていると、最後に書かれた方に切り替わる。
 */
export function pickSessionFile(projectsDir: string, workspaceDirs: string[], now = Date.now(), fallbackMs = 60 * 60 * 1000): string | null {
  let dirs: string[];
  try {
    dirs = fs.readdirSync(projectsDir);
  } catch {
    return null;
  }
  // ドライブレターの大小（i: / I:）が揺れるので小文字で比べる
  const wanted = new Set(workspaceDirs.map((w) => encodeProjectDir(w).toLowerCase()));
  let best: { file: string; mtime: number } | null = null;
  for (const d of dirs) {
    if (!wanted.has(d.toLowerCase())) continue;
    const n = newestJsonl(path.join(projectsDir, d));
    if (n && (!best || n.mtime > best.mtime)) best = n;
  }
  if (best) return best.file;
  for (const d of dirs) {
    const n = newestJsonl(path.join(projectsDir, d));
    if (n && now - n.mtime < fallbackMs && (!best || n.mtime > best.mtime)) best = n;
  }
  return best?.file ?? null;
}

// ===================== 5時間枠のモデル別内訳 =====================

/**
 * 直近の窓で、モデル系統ごとに何トークン使ったか。全セッション＋サブエージェントを数える。
 * Monitor 側の usage.ts とは数え方が違う（こちらは message.id で重複を除き、advisor の分も足す）。
 * Monitor 側の調整値を壊さないため、こちらは内訳の比率にだけ使う。
 */
export class ModelWindow {
  private readers = new Map<string, TailReader>();
  private entries: Array<{ t: number; fam: Family; tok: number; model: string; u: Tok; adv: boolean }> = [];
  private seen = new Map<string, number>();

  scan(projectsDir: string, sinceMs: number) {
    for (const f of this.listFiles(projectsDir, sinceMs)) {
      let tr = this.readers.get(f);
      if (!tr) {
        tr = new TailReader();
        this.readers.set(f, tr);
      }
      const r = tr.readNew(f);
      for (const raw of r.lines) this.addLine(raw, sinceMs);
    }
    this.entries = this.entries.filter((e) => e.t >= sinceMs);
    for (const [k, t] of this.seen) if (t < sinceMs) this.seen.delete(k);
  }

  addLine(raw: string, sinceMs: number) {
    if (!raw.includes('"usage"')) return;
    let o: { timestamp?: string; message?: { id?: string; model?: string; usage?: RawUsage } };
    try {
      o = JSON.parse(raw);
    } catch {
      return;
    }
    const u = o.message?.usage;
    const t = Date.parse(o.timestamp || "");
    if (!u || Number.isNaN(t) || t < sinceMs) return;
    const id = o.message?.id;
    if (id) {
      if (this.seen.has(id)) return;
      this.seen.set(id, t);
    }
    const eff = (x: { input_tokens?: number; output_tokens?: number; cache_creation_input_tokens?: number }) =>
      (x.input_tokens || 0) + (x.output_tokens || 0) + (x.cache_creation_input_tokens || 0);
    const main = eff(u);
    const mModel = o.message?.model || "";
    if ((main > 0 || (u.cache_read_input_tokens || 0) > 0) && mModel !== "<synthetic>") {
      const full = { in: u.input_tokens || 0, out: u.output_tokens || 0, cacheRead: u.cache_read_input_tokens || 0, cacheWrite: u.cache_creation_input_tokens || 0 };
      this.entries.push({ t, fam: familyOf(mModel), tok: main, model: mModel, u: full, adv: false });
    }
    for (const it of u.iterations || []) {
      if (it.type === "advisor_message") {
        const full = { in: it.input_tokens || 0, out: it.output_tokens || 0, cacheRead: 0, cacheWrite: it.cache_creation_input_tokens || 0 };
        this.entries.push({ t, fam: familyOf(it.model), tok: eff(it), model: it.model || "", u: full, adv: true });
      }
    }
  }

  /**
   * 節約カード用。窓の中の消費を、モデルと種別（相談役か）でまとめて返す。
   * 注意: opus-advisor サブエージェントの分は、ログ上ふつうのサブエージェントと区別できないので相談役扱いにならない
   * （節約が実際よりわずかに多く出る）。セッション単位の集計では区別している。
   */
  usageRows(): UsageRow[] {
    const m = new Map<string, UsageRow>();
    for (const e of this.entries) {
      if (!e.model) continue;
      const k = e.model + (e.adv ? "|a" : "");
      const cur = m.get(k) || { model: e.model, tok: { in: 0, out: 0, cacheRead: 0, cacheWrite: 0 }, advisor: e.adv };
      cur.tok.in += e.u.in;
      cur.tok.out += e.u.out;
      cur.tok.cacheRead += e.u.cacheRead;
      cur.tok.cacheWrite += e.u.cacheWrite;
      m.set(k, cur);
    }
    return [...m.values()];
  }

  totals(): Record<Family, number> {
    const r: Record<Family, number> = { sonnet: 0, haiku: 0, opus: 0, fable: 0, other: 0 };
    for (const e of this.entries) r[e.fam] += e.tok;
    return r;
  }

  private listFiles(projectsDir: string, sinceMs: number): string[] {
    const out: string[] = [];
    const walk = (dir: string, depth: number) => {
      let ents: fs.Dirent[];
      try {
        ents = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of ents) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (depth < 5) walk(p, depth + 1);
        } else if (e.name.endsWith(".jsonl")) {
          try {
            if (fs.statSync(p).mtimeMs >= sinceMs) out.push(p);
          } catch {
            /* skip */
          }
        }
      }
    };
    walk(projectsDir, 0);
    return out;
  }
}
