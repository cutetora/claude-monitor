#!/usr/bin/env node
// 動画（ファイル または 公開の YouTube URL）を Gemini API に渡して、質問の答えを文章で受け取る。
// 使い方:
//   node gemini-video.mjs <動画ファイル|YouTubeのURL> "質問" [--start 10] [--end 40] [--fps 1] [--low] [--model <id>] [--keep]
//   node gemini-video.mjs --list-models
// 守ること:
//  - API キーは環境変数 GEMINI_API_KEY から読むだけ。表示しない・ファイルに書かない（エラー文からも伏せる）。
//  - アップロードした動画は、答えを受け取ったあとに削除する（--keep で残す）。
//  - 答えは Gemini の解釈であり、Claude が自分で見たわけではない。重要な判断は静止画（スクショ）でも確かめる。
import { readFileSync, statSync, existsSync } from "node:fs";
import { basename, extname } from "node:path";

const KEY = process.env.GEMINI_API_KEY;
const BASE = "https://generativelanguage.googleapis.com";
const MIME = { ".mp4": "video/mp4", ".mov": "video/mov", ".webm": "video/webm", ".avi": "video/avi", ".mpeg": "video/mpeg", ".mpg": "video/mpg", ".wmv": "video/wmv", ".flv": "video/x-flv", ".3gp": "video/3gpp" };

const fail = (m) => {
  console.error(m);
  process.exit(1);
};
const redact = (s) => (KEY ? String(s).split(KEY).join("<key>") : String(s));

if (!KEY) fail("環境変数 GEMINI_API_KEY が設定されていません。");

async function api(path, init = {}) {
  const r = await fetch(path.startsWith("http") ? path : BASE + path, { ...init, headers: { "x-goog-api-key": KEY, ...(init.headers || {}) } });
  if (!r.ok) {
    const t = redact(await r.text().catch(() => ""));
    fail(`API エラー ${r.status}: ${t.slice(0, 600)}`);
  }
  return r;
}

// ---- 引数 ----
const argv = process.argv.slice(2);
if (argv[0] === "--list-models") {
  const j = await (await api("/v1beta/models?pageSize=200")).json();
  for (const m of j.models || []) if ((m.supportedGenerationMethods || []).includes("generateContent")) console.log(m.name.replace("models/", ""));
  process.exit(0);
}
const flags = {};
const pos = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--low" || a === "--keep") flags[a.slice(2)] = true;
  else if (a.startsWith("--")) flags[a.slice(2)] = argv[++i];
  else pos.push(a);
}
const [src, question] = pos;
if (!src || !question) fail('使い方: node gemini-video.mjs <動画ファイル|YouTubeのURL> "質問" [--start 秒] [--end 秒] [--fps 数] [--low] [--model id] [--keep]');
const model = flags.model || process.env.GEMINI_VIDEO_MODEL || "gemini-3.8-flash";

// ---- 動画の部分を作る ----
const isUrl = /^https?:\/\//i.test(src);
let videoPart;
let uploaded = null;
if (isUrl) {
  if (!/^https:\/\/(www\.)?(youtube\.com|youtu\.be)\//i.test(src)) fail("URL は公開の YouTube の動画だけ対応しています。");
  videoPart = { file_data: { file_uri: src } };
} else {
  if (!existsSync(src)) fail("ファイルが見つかりません: " + src);
  const mime = MIME[extname(src).toLowerCase()];
  if (!mime) fail("対応していない形式です: " + extname(src));
  const size = statSync(src).size;
  if (size > 2 * 1024 ** 3) fail("2GB を超えるファイルは無料枠では送れません。");
  // File API（resumable）。start → 本体を送って finalize
  const start = await api("/upload/v1beta/files", {
    method: "POST",
    headers: { "X-Goog-Upload-Protocol": "resumable", "X-Goog-Upload-Command": "start", "X-Goog-Upload-Header-Content-Length": String(size), "X-Goog-Upload-Header-Content-Type": mime, "Content-Type": "application/json" },
    body: JSON.stringify({ file: { display_name: basename(src).slice(0, 60) } }),
  });
  const url = start.headers.get("x-goog-upload-url");
  if (!url) fail("アップロード先の URL が返りませんでした。");
  const up = await api(url, { method: "POST", headers: { "Content-Length": String(size), "X-Goog-Upload-Offset": "0", "X-Goog-Upload-Command": "upload, finalize" }, body: readFileSync(src) });
  uploaded = (await up.json()).file;
  // 処理が終わる（ACTIVE）まで待つ
  for (let i = 0; i < 60 && uploaded.state !== "ACTIVE"; i++) {
    if (uploaded.state === "FAILED") fail("動画の処理に失敗しました。");
    await new Promise((r) => setTimeout(r, 2000));
    uploaded = await (await api("/v1beta/" + uploaded.name)).json();
  }
  if (uploaded.state !== "ACTIVE") fail("動画の処理が終わりませんでした（2分待ちました）。");
  videoPart = { file_data: { mime_type: mime, file_uri: uploaded.uri } };
}
const vm = {};
if (flags.start) vm.start_offset = `${Number(flags.start)}s`;
if (flags.end) vm.end_offset = `${Number(flags.end)}s`;
if (flags.fps) vm.fps = Number(flags.fps);
if (Object.keys(vm).length) videoPart.video_metadata = vm;

// ---- 質問 ----
const body = { contents: [{ parts: [videoPart, { text: question }] }] };
if (flags.low) body.generationConfig = { mediaResolution: "MEDIA_RESOLUTION_LOW" };
let out;
try {
  const r = await api(`/v1beta/models/${model}:generateContent`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  out = await r.json();
} finally {
  if (uploaded && !flags.keep) await fetch(`${BASE}/v1beta/${uploaded.name}`, { method: "DELETE", headers: { "x-goog-api-key": KEY } }).catch(() => {});
}
const text = (out.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("").trim();
if (!text) fail("答えが空でした: " + redact(JSON.stringify(out.promptFeedback || out.candidates?.[0]?.finishReason || out).slice(0, 400)));
console.log(text);
const u = out.usageMetadata;
if (u) console.error(`[usage] model=${model} in=${u.promptTokenCount} out=${u.candidatesTokenCount ?? 0}${u.thoughtsTokenCount ? " thoughts=" + u.thoughtsTokenCount : ""}${uploaded ? " (アップロードした動画は削除済み)" : ""}`);
