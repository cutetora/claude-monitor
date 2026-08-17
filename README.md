[![Release](https://img.shields.io/github/v/release/cutetora/NoaTTS?color=ff69b4)](https://github.com/cutetora/NoaTTS/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/cutetora/NoaTTS/total?color=success)](https://github.com/cutetora/NoaTTS/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-Windows-0078D6)](#)
[![Engine](https://img.shields.io/badge/engine-Irodori--TTS%20%7C%20Qwen3--TTS-8A2BE2)](#)


<div align="left">
  <img src="https://count.getloli.com/get/@cutetora-noatts?theme=moebooru" alt="visitors" height="32">
</div>

# Claude Monitor

**Claude Code の状態を VSCode サイドバーで監視する拡張機能。**

使用量・コンテキスト・コスト・ワークフロー・バックグラウンド処理・MCP・TODO を、左のアクティビティバー（⚡）から一目で確認できます。

> 🔒 **ローカル中心設計** — 読み取るのは自分の `~/.claude`（と一時フォルダ）だけ。外部送信は「為替レート取得」と「Anthropic 使用量API（既定OFF・オプトイン）」の2つのみ。詳しくは [プライバシー](#プライバシー) を参照。
>
> 🖥 **動作環境** — 開発・動作確認は **Windows のみ**。macOS / Linux は未検証です。

---

## 目次

- [機能](#機能)
- [TODO 機能](#-todo-機能)
- [インストール](#インストール)
- [はじめに（有効化・前提）](#はじめに有効化前提)
- [設定](#設定)
- [CLI / Claude Code から TODO を追加](#cli--claude-code-から-todo-を追加)
- [開発](#開発)
- [プライバシー](#プライバシー)

---

## 機能

| 機能 | 概要 |
|---|---|
| 📊 **使用量** | 5時間窓 / 週間 / 月間 / モデル別の実効トークンを上限ゲージで表示。到達予測つき |
| 🧠 **コンテキスト使用量** | 今の会話の文脈サイズ / モデル上限。自動圧縮が近いか分かる |
| ⏳ **リセット残り時間** | 5時間窓のリセットまでの残り時間バー |
| 💰 **コスト / 費用対効果** | API従量換算の目安 $ と、プラン月額（税込・円換算）との比で「何倍お得か」 |
| 🔄 **ワークフロー** | 実行中はライブ進捗、完了は名前付きタイル＋詳細、古い履歴は折りたたみ |
| ⚙️ **バックグラウンド処理** | 稼働中タスクを件数＋生存時間＋出力プレビューで表示。停滞検知 |
| 🔌 **MCP** | 設定済み一覧。「接続確認」ボタンで実際に稼働しているかをチェック |
| 🔔 **通知（既定OFF）** | 使用量閾値超過 / BG停滞・WF完了 / リセット・圧縮間近 をトースト通知。TTS読み上げも可 |
| 📁 **最近のプロジェクト** | クリックで新規ウィンドウで開く |
| ✅ **TODO** | プロジェクト別/横断、優先度＋score、期限バッジ、D&D並べ替え、Claude との相談整理 → [詳細](#-todo-機能) |

各セクションは見出しドラッグで並べ替え／折りたたみできます。

<details>
<summary>📖 使用量・MCP・通知 の詳細</summary>

#### 📊 使用量

- 集計するのは **実効トークン**（cache読を除いた input + output + cache書き込み）。これを上限ゲージで表示し、直近のペースから **上限到達の予測時刻** を出します。
- ツール行のモードで表示密度と上限の決め方を切替：
  - **実測** … Anthropic 使用量APIから本物の % とリセット時刻を取得（同意付き・既定OFF）
  - **簡易 / 超簡易** … 表示する情報量を絞る
  - **自動** … 過去ログの実績ピークから上限を自動推定
  - **較正** … `/usage` の残り時間などを手入力して上限・リセット時刻を固定
- 較正していなくても、**過去ログの実績ピーク** から上限を自動推定するので初期状態で動きます。

#### 🔌 MCP

- 設定済みの MCP サーバー一覧を表示します。
- 既定は **「未確認（中立）」** 表示。ライブの接続状態はファイルに残らないため、**勝手に「緑＝稼働中」とは名乗りません**。
- **「接続確認」ボタン** を押すと、各サーバーへ実際に `initialize` を送って**本当に稼働しているか**を確かめます：
  - stdio … ローカルプロセスを起動して1往復
  - http / sse … 設定のURLへ POST
- 実行はボタンを押した時だけ。自動連射はしません（設定 `mcpProbeIntervalMin` で定期実行も可）。

#### 🔔 通知（すべて既定OFF・オプトイン）

🔔 トグルで種類ごとに ON/OFF できます：

| 種類 | 発火条件 |
|---|---|
| **使用量** | 5時間窓 / 週間の使用量が閾値（既定 80 / 90%）を超えた時 |
| **BG / WF** | バックグラウンドタスクの停滞、ワークフローの完了・失敗 |
| **リセット** | 5時間ウィンドウのリセット、コンテキスト圧縮間近（85%） |

`notifyTts` を ON にすると、各通知テキストを noaTTS(Sara Player) で読み上げます。

</details>

---

## ✅ TODO 機能

サイドバーに、Claude Code と連携する軽量な TODO 管理を内蔵しています。保存先は `~/.claude/claude-monitor-todos.json`（完全ローカル）。

### 追加と編集

- 入力欄から **現在のプロジェクト**（開いているワークスペース）に紐づけて追加。
- 各TODOに設定できる項目：
  - **優先度**（着手順）… high / med / low / none の4段階
  - **重要度**（本質的な重み）… high / med / low / none の4段階
  - **期限**（YYYY-MM-DD）
  - **詳細メモ**（展開で表示）

### 2つの表示ビュー

| ビュー | 内容 |
|---|---|
| **プロジェクト別** | プロジェクト（cwd）ごとにグループ分けして表示 |
| **横断** | 全プロジェクトを **本当の優先度 score 順** に一列で表示。先頭を「▶次にやる」として強調 |

### 並び替え

「並び」ドロップダウンで切替：

| 並び | 説明 |
|---|---|
| **手動 (D&D)** | ドラッグ&ドロップで自由に並べ替え。**置いた位置がそのまま優先度**になる |
| **優先度** | high → none の順 |
| **優先度 (score)** | 本当の優先度 score（1–100・1=最優先）順 |
| **期限** | 期限が近い順 |
| **作成順** | 作った順 |

横断ビューでの D&D は、置いた位置に応じて score を自動で振り直します（既存の score はできるだけ温存）。

### 🗣 相談 — Claude に優先度を整理してもらう

現在の TODO をスナップショットに書き出し、Claude Code で対話的に整理してもらいます。整理結果は score(1–100) として書き戻されます。

| ボタン | 動作 |
|---|---|
| **🗣 相談**（自動） | **WSJF**（価値 ÷ 手間）を主軸に優先度を自動で振り、一覧で1回だけ OK を取る |
| **🗣 手動** | 上位の項目を**材料付きの比較質問（どっちが重要?）**で1つずつ裁定してもらう |

> ボタンを押すと相談用ファイル（`~/.claude/claude-monitor-consult.json`）へ書き出し、Claude Code で「TODOを整理して」/「TODOを手動で整理して」と言うよう促します。実際の整理は連携 skill が担当します。

### 期限バッジ

期限は**色付きバッジ**で表示され、緊急度が一目で分かります：

- 🔴 **超過** … 赤
- 🟡 **間近** … 黄
- 🟢 **余裕** … 緑（超過赤 → 余裕緑のグラデーション）

### 🧹 クリア（一括アーカイブ）

**アクティブな TODO を全プロジェクトまとめてアーカイブ（完了）へ移動**します（確認ダイアログ付き）。削除ではないので、アーカイブから各TODOのチェックを外せば元に戻せます。

---

## インストール

### ✅ 推奨: GitHub Release から 1 コマンドでインストール

最新ビルドの `.vsix` は [GitHub Releases](https://github.com/cutetora/claude-monitor/releases) にあります。

```bash
code --install-extension https://github.com/cutetora/claude-monitor/releases/download/v0.4.19/claude-monitor-0.4.19.vsix
```

<details>
<summary>その他のインストール方法</summary>

**手動ダウンロード後:**
```bash
code --install-extension ./claude-monitor-0.4.19.vsix
```

**VSCode UI から:**
拡張パネル → `...` → 「VSIX からインストール」 → ダウンロード済みの `.vsix` を選択。

</details>

インストール後、左のアクティビティバーに **⚡ アイコン** が出ます。

---

## はじめに（有効化・前提）

**プライバシー配慮の機能は既定オフ（オプトイン）です。** 使う分だけパネルのボタン/トグルでオンにしてください。

| 機能 | 有効化方法 |
|---|---|
| **実測使用量%** | 使用量パネルの「実測を有効化」ボタン（同意ダイアログ付き） |
| **通知** | 使用量パネルの 🔔 トグル（`使用量` / `BG/WF` / `リセット`） |
| **MCP接続確認** | MCP欄の「接続確認」ボタン（or 設定 `mcpProbeIntervalMin` で定期） |
| **Claude Code連携** | コマンドパレット「Claude Monitor: Claude Code連携をセットアップ」を1回実行 |

> 🔊 **通知の読み上げ（TTS）には、ローカルのTTSサーバーが別途必要です。**
> `POST /say` で `{"text":"..."}`(UTF-8) を受けるサーバーを想定（既定 `http://127.0.0.1:7870/say`＝noaTTS/Sara Player）。**無くても他機能に影響はなく、TTSが無反応になるだけ**。エンドポイントは `notifyTtsEndpoint` で変更可。

---

## 設定

設定キーはすべて `claudeMonitor.*` 名前空間です。

| キー | 既定 | 説明 |
|---|---|---|
| `useOAuthUsage` | `false` | 使用量APIから実測%を取得（オプトイン。パネルの「実測を有効化」でも可） |
| `mcpProbeIntervalMin` | `0` | MCP実接続確認の間隔（分）。0=自動しない。推奨10以上 |
| `todoDefaultView` | `byProject` | TODO初期表示（`byProject` / `flat`） |
| `consultDueSoonDays` | `3` | 「期限が近い」とみなす日数 |
| `notifyUsage` | `false` | 使用量アラート通知 |
| `notifyUsageThresholds` | `[80, 90]` | 使用量アラートの閾値(%) |
| `notifyTasks` | `false` | BG停滞・WF完了/失敗の通知 |
| `notifyBgStallSec` | `120` | BGタスクを「停滞」とみなす秒数 |
| `notifyReset` | `false` | 5hリセット・コンテキスト圧縮間近の通知 |
| `notifyTts` | `false` | 通知テキストをTTSで読み上げ |
| `notifyTtsEndpoint` | `http://127.0.0.1:7870/say` | TTS送信先 |
| `limit5hTokens` / `limitWeeklyTokens` | `0` | 上限（0=自動推定） |
| `reset5hAt` / `resetWeeklyAt` | — | リセット時刻 |
| `pricing` | — | モデル別単価表 |
| `planMonthlyUsd` / `taxRate` | — | プラン月額・税率 |
| `usdJpyRate` | `0` | USD/JPY レート（0=自動取得） |
| `contextWindowTokens` | `0` | コンテキスト上限（0=自動判定） |
| `showCost` | `true` | コスト表示 |
| `refreshDebounceMs` | — | 更新デバウンス(ms) |

---

## CLI / Claude Code から TODO を追加

`tools/add-todo.mjs` で、サイドバーのTODOをコマンドから追加・編集できます（拡張と同じ `~/.claude/claude-monitor-todos.json` に書くので、watcherが即反映）。

```bash
# 追加（優先度・期限つき）
node tools/add-todo.mjs "リリースノートを書く" --project "/path/to/proj" --priority high --due 2026-07-20

# 一覧
node tools/add-todo.mjs --list

# 既存を編集（id か タイトル部分一致で対象指定）
node tools/add-todo.mjs set --match "リリースノート" --priority med --due null
```

### Claude Code から追加する（配布物でもOK）

コマンドパレットで **「Claude Monitor: Claude Code連携をセットアップ (TODO追加)」** を一度実行すると：

- 同梱スクリプトを安定パス `~/.claude/claude-monitor-add-todo.mjs` へコピー（拡張バージョンに依存しない）
- `~/.claude/skills/` に **skill を3つ** 設置（Claude Code が説明文で自動起動）：

| skill | トリガー | 動作 |
|---|---|---|
| `claude-monitor-todo` | 「TODOに追加して」 | 優先度・期限を尋ねて登録 |
| `claude-monitor-consult` | 「TODOを整理して」 | WSJF で score(1–100) を自動整理 |
| `claude-monitor-consult-manual` | 「TODOを手動で整理して」 | 上位を比較質問で裁定 |

> opt-in（このコマンドを押した時だけ）で、ユーザーの `CLAUDE.md` は書き換えません。

### 任意: 料金の自動更新（Windows）

`tools/update-pricing.ps1` を月次タスクに登録すると、公式のプラン料金を web から取得して `~/.claude/claude-monitor-pricing.json` を更新します（claude CLI を使用）。設定しなくても既定値で動きます。

---

## 開発

```bash
npm i
npm run build                    # tsup で dist/extension.js を生成
npx vsce package --no-dependencies   # .vsix を作成
```

生成された `.vsix` は `code --install-extension ./claude-monitor-0.4.19.vsix` で即インストールできます。

VSCode でこのフォルダを開き **F5**（Run Extension）でも動作確認できます。

---

## プライバシー

**読み取り（すべてローカル）:**

- `~/.claude/projects/**` … 使用量・ワークフロー
- `~/.claude.json` … MCP
- `~/.claude/.credentials.json` … プラン名 + OAuthトークン
- OS一時フォルダの `tasks/*.output` … バックグラウンド

**外部送信は2つだけ:**

1. **USD/JPY 為替レート取得**（公開API・認証不要）
   設定 `claudeMonitor.usdJpyRate` に固定値を入れれば止まります。

2. **Anthropic 使用量API (`/api/oauth/usage`)** — **既定OFF（オプトイン）**
   パネルの「実測を有効化」ボタン（または設定 `useOAuthUsage=true`）で有効化した時のみ、`~/.claude/.credentials.json` の自分のOAuthトークンを Anthropic 公式APIへ送ります（`/usage` 機能と同じ）。**会話内容・ログは一切送りません。** いつでも `false` に戻せば止まり、従来の較正/推定に戻ります。

> ⚠️ **同意事項** — このエンドポイントは**非公開（公式ドキュメント外）**であり、**Anthropic が予告なく変更・廃止する場合があります**。廃止された場合、実測は取得できなくなり自動で従来の推定表示に戻ります（拡張の不具合ではありません）。

**その他:**

- OAuthトークンは Anthropic 公式API以外へは送らず、拡張側で保存もしません。
- MCP「接続確認」ボタンを押した時のみ、設定済みMCPサーバーへ `initialize` を1回送ります（自動では実行しません）。
- `notifyTts` をONにした時のみ、通知テキストを `notifyTtsEndpoint`（既定はローカル `127.0.0.1`）へ POST します。既定OFF。会話内容は送りません。
