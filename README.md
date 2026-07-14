# Claude Monitor

**Claude Code の状態を VSCode サイドバーで監視する拡張機能。**

使用量・コンテキスト・コスト・ワークフロー・バックグラウンド処理・MCP・TODO を、左のアクティビティバー（⚡）から一目で確認できます。

> 🔒 **ローカル中心設計** — 読み取るのは自分の `~/.claude`（と一時フォルダ）だけ。外部送信は「為替レート取得」と「Anthropic 使用量API（既定OFF・オプトイン）」の2つのみ。詳しくは [プライバシー](#プライバシー) を参照。
>
> 🖥 **動作環境** — 開発・動作確認は **Windows のみ**。macOS / Linux は未検証です。

---

## 目次

- [機能](#機能)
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
| ✅ **TODO** | プロジェクト別/横断、優先度＋score、期限バッジ、D&D並べ替え、Claude との相談整理 |

各セクションは見出しドラッグで並べ替え／折りたたみできます。

<details>
<summary>📖 各機能の詳細</summary>

- **使用量** — 実効トークン(cache読除く)の上限ゲージ＋このペースでの到達予測。ツール行の **実測 / 簡易 / 超簡易 / 自動 / 較正** で表示密度と上限モードを切替。**実測**（同意付き・既定OFF）で Anthropic 使用量API から本物の%とリセット時刻を取得。未較正でも過去ログの実績ピークから自動推定。
- **MCP** — 既定は「未確認(中立)」表示で、**緑=稼働は名乗らない**（ライブ接続はファイルに無いため）。「接続確認」ボタンで各サーバーへ実際に `initialize` して本当に稼働しているかを確認（stdioは起動して1往復、http/sseはPOST）。押した時だけ実行し、自動連射はしない。
- **通知** — ①使用量が閾値(80/90%)超 ②BGタスク停滞/ワークフロー完了・失敗 ③5hリセット・コンテキスト圧縮間近 を個別ON/OFFでトースト通知。`notifyTts` で noaTTS(Sara Player) 読み上げも可。
- **TODO** — 優先度4段階＋**本当の優先度 score(1–100)**、期限は**色付きバッジ**（超過赤→余裕緑のグラデーション）、完了アーカイブ。**横断ビュー**は全プロジェクトを真の優先度順に一列＋**D&D並べ替え**（置いた位置＝優先度）＋先頭を「▶次にやる」強調。**相談ボタン**（自動＝WSJF / 手動＝比較質問で裁定）で Claude が対話整理して score を振る。**クリア**で全アクティブを一括アーカイブ。CLI(`tools/add-todo.mjs`)からも操作可。

</details>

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
