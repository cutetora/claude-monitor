# Claude Monitor

Claude Code の状態を **VSCode サイドバー**で監視する拡張機能。

> ローカル中心設計。読み取るのは自分の `~/.claude`（と一時フォルダ）だけ。外部送信は **①為替レート(USD/JPY)の取得**（公開API・認証不要）と、**②Anthropic の使用量API取得（既定OFF・オプトイン）**（`/usage` と同じ実測%。有効化した時のみ、自分のOAuthトークンを公式APIへ送信）だけ。

> **動作環境**: 開発・動作確認は **Windows のみ**で行っています。macOS / Linux は未検証です（`fs.watch` はポーリングにフォールバック、MCPプローブの `spawn` 等はOS差の影響を受け得ます）。

## 機能

- **使用量** — 5時間窓 / 週間 / 月間 / モデル別。実効トークン(cache読除く)の上限ゲージ＋このペースでの到達予測。ツール行の **実測 / 簡易 / 超簡易 / 自動 / 較正** で表示密度と上限モードを切替。**実測**（同意付き・既定OFF）で Anthropic 使用量API から本物の%とリセット時刻を取得。未較正でも過去ログの実績ピークから自動推定
- **コンテキスト使用量** — 今の会話の文脈サイズ / モデル上限。圧縮(コンパクト)が近いか分かる
- **5h リセットまでの残り時間バー**
- **コスト / 費用対効果** — API従量換算の目安$、プラン月額(税込・円換算)との比で「何倍お得か」
- **ワークフロー** — 実行中はライブ進捗、完了は名前付きタイル＋詳細、古い履歴は折りたたみ
- **バックグラウンド処理** — 稼働中のタスクを件数＋生存(最終出力からの経過)＋出力プレビューで表示。停滞検知
- **MCP** — 設定済み一覧。既定は「未確認(中立)」表示で、**緑=稼働は名乗らない**（ライブ接続はファイルに無いため）。「接続確認」ボタンで各サーバーへ実際に `initialize` して**本当に稼働しているか**を確認（stdioは起動して1往復、http/sseはPOST）。押した時だけ実行・自動連射しない
- **通知（プッシュ・既定OFF）** — ①使用量が閾値(80/90%)超 ②BGタスク停滞/ワークフロー完了・失敗 ③5hリセット・コンテキスト圧縮間近、を個別ON/OFFでトースト通知。`notifyTts` で noaTTS(Sara Player) 読み上げも可
- **最近のプロジェクト** — クリックで新規ウィンドウで開く
- **TODO** — プロジェクト別/横断トグル、優先度4段階＋**本当の優先度 score(1–100)**、期限は**色付きバッジ**（超過赤→余裕緑のグラデーション）、完了アーカイブ。**横断ビュー**は全プロジェクトを真の優先度順に一列＋**D&D並べ替え**（置いた位置＝優先度）＋先頭を「▶次にやる」強調。**相談ボタン**（自動＝WSJF / 手動＝比較質問で裁定）で Claude が対話整理して score を振る。**クリア**で全アクティブを一括アーカイブ。CLI(`tools/add-todo.mjs`)からも操作可
- セクションは見出しドラッグで並べ替え／折りたたみ可

## インストール

### 推奨: GitHub Release から VSIX をダウンロード＆1コマンドインストール

最新ビルドの `.vsix` は [GitHub Releases](https://github.com/cutetora/claude-monitor/releases) に置いてあります。

**1 コマンド（URL 直指定）でインストール:**
```bash
code --install-extension https://github.com/cutetora/claude-monitor/releases/download/v0.4.19/claude-monitor-0.4.19.vsix
```

**または、手動ダウンロード後:**
```bash
code --install-extension ./claude-monitor-0.4.19.vsix
```

**または VSCode UI から:**
拡張パネル → `...` → 「VSIX からインストール」 → ダウンロード済みの `.vsix` を選択。

インストール後、左のアクティビティバーに ⚡ アイコンが出ます。

## 有効化・前提（はじめに読む）

- **動作環境**: 開発・確認は **Windows のみ**。macOS / Linux は未検証（`fs.watch` はポーリングにフォールバック）。
- **プライバシー配慮の機能は既定オフ（オプトイン）**。使う分だけパネルのボタン/トグルでオンにする:
  - **実測使用量%** … 使用量パネルの「実測を有効化」ボタン（同意ダイアログ付き）
  - **通知** … 使用量パネルの 🔔 トグル（`使用量` / `BG/WF` / `リセット`）。押すとON/OFF
  - **MCP接続確認** … MCP欄の「接続確認」ボタン（or `mcpProbeIntervalMin` で定期）
  - **Claude Code連携（TODO追加・相談）** … コマンドパレット「Claude Monitor: Claude Code連携をセットアップ」を1回実行
- **通知の読み上げ（🔊TTS）には、ローカルのTTSサーバーが別途必要**。`POST /say` で `{"text":"..."}`(UTF-8) を受けるサーバーを想定（既定 `http://127.0.0.1:7870/say`＝noaTTS/Sara Player）。**無くても他機能に影響はなく、TTSが無反応になるだけ**。エンドポイントは `notifyTtsEndpoint` で変更可。

## 開発

### セットアップ＆ビルド

```bash
npm i
npm run build      # tsup で dist/extension.js を生成
```

### VSIX パッケージを作成

```bash
npx vsce package --no-dependencies
```

生成されたファイル例: `claude-monitor-0.4.19.vsix` → `code --install-extension ./claude-monitor-0.4.19.vsix` で即インストール可。

### ローカル動作確認

VSCode でこのフォルダを開き **F5**（Run Extension）で拡張を読み込んで動作確認できます。

## プライバシー

- 読むのは `~/.claude/projects/**`（使用量・ワークフロー）、`~/.claude.json`(MCP)、`~/.claude/.credentials.json`(プラン名 + OAuthトークン)、OS一時フォルダの `tasks/*.output`(バックグラウンド)。すべてローカル読み取り。
- 外部送信は2つだけ:
  - **USD/JPY 為替レート取得**（公開API・認証不要）。設定 `claudeMonitor.usdJpyRate` に固定値を入れれば止まる。
  - **Anthropic 使用量API (`/api/oauth/usage`)** — **既定OFF（オプトイン）**。パネルの「実測を有効化」ボタン（または設定 `claudeMonitor.useOAuthUsage=true`）で有効化した時のみ、`~/.claude/.credentials.json` の自分のOAuthトークンを Anthropic 公式APIへ送る（`/usage` 機能と同じ）。**会話内容・ログは一切送らない。** いつでも `false` に戻せば止まり、従来の較正/推定に戻る。
    - **同意事項（有効化ボタンにも明記）**: このエンドポイントは**非公開（公式ドキュメント外）**であり、**Anthropic が予告なく変更・廃止する場合がある**。廃止された場合、実測は取得できなくなり自動で従来の推定表示に戻る（拡張の不具合ではない）。
- 上記トークンは Anthropic 公式API以外へは送らず、拡張側で保存もしない。
- MCP「接続確認」ボタンを押した時のみ、設定済みMCPサーバーへ `initialize` を1回送る（stdioはローカルプロセス起動、http/sseは設定のURLへPOST）。ボタン押下時だけで、自動では実行しない。
- `notifyTts` をONにした時のみ、通知テキストを `notifyTtsEndpoint`（既定はローカル `127.0.0.1`）へ POST する。既定OFF。会話内容は送らない。

## 設定（`claudeMonitor.*`）

`useOAuthUsage`（既定false=オプトイン。true or パネルの「実測を有効化」で使用量APIから実測%を取得）, `mcpProbeIntervalMin`（既定0=自動しない。値を入れるとパネル表示中のみN分ごとにMCP実接続確認。推奨10以上）, `todoDefaultView`（byProject/flat）, `consultDueSoonDays`, `notifyUsage` / `notifyUsageThresholds`（既定80/90）/ `notifyTasks` / `notifyBgStallSec` / `notifyReset` / `notifyTts` / `notifyTtsEndpoint`（通知・すべて既定オフ、🔔トグルで切替）, `limit5hTokens` / `limitWeeklyTokens`（0=自動推定）, `reset5hAt` / `resetWeeklyAt`, `pricing`, `planMonthlyUsd`, `taxRate`, `usdJpyRate`, `contextWindowTokens`（0=自動判定）, `showCost`, `refreshDebounceMs` など。

## CLI / Claude Code からTODOを追加

`tools/add-todo.mjs` で、サイドバーのTODOをコマンドから追加・編集できる（拡張と同じ `~/.claude/claude-monitor-todos.json` に書くので、watcherが即反映）。

```bash
# 追加（優先度・期限つき）
node tools/add-todo.mjs "リリースノートを書く" --project "/path/to/proj" --priority high --due 2026-07-20
# 一覧
node tools/add-todo.mjs --list
# 既存を編集（id か タイトル部分一致で対象指定）
node tools/add-todo.mjs set --match "リリースノート" --priority med --due null
```

### Claude Code から追加する（配布物でもOK）

コマンドパレットで **「Claude Monitor: Claude Code連携をセットアップ (TODO追加)」** を一度実行すると:

- 同梱スクリプトを安定パス `~/.claude/claude-monitor-add-todo.mjs` へコピー（拡張バージョンに依存しない）
- `~/.claude/skills/` に **skill を3つ**設置（Claude Code が説明文で自動起動）:
  - `claude-monitor-todo` … 「TODOに追加して」→ 優先度・期限を尋ねて登録
  - `claude-monitor-consult` … 「TODOを整理して」→ WSJF で score(1–100) を自動整理
  - `claude-monitor-consult-manual` … 「TODOを手動で整理して」→ 上位を比較質問で裁定

opt-in（このコマンドを押した時だけ）で、ユーザーの `CLAUDE.md` は書き換えません。

## 任意: 料金の自動更新（Windows）

`tools/update-pricing.ps1` を月次タスクに登録すると、公式のプラン料金を web から取得して `~/.claude/claude-monitor-pricing.json` を更新する（claude CLI を使用）。設定しなくても既定値で動く。
