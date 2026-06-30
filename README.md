# Claude Monitor

Claude Code の状態を **VSCode サイドバー**で監視する拡張機能。

> ローカル中心設計。読み取るのは自分の `~/.claude`（と一時フォルダ）だけ。外部送信は **為替レート(USD/JPY)の取得のみ**（プラン月額の円換算用、公開API・認証不要）。

## 機能

- **使用量** — 5時間窓 / 週間 / 月間 / モデル別。実効トークン(cache読除く)の上限ゲージ＋このペースでの到達予測。較正(/usage の%入力)で精度UP、未較正でも過去ログの実績ピークから自動推定
- **コンテキスト使用量** — 今の会話の文脈サイズ / モデル上限。圧縮(コンパクト)が近いか分かる
- **5h リセットまでの残り時間バー**
- **コスト / 費用対効果** — API従量換算の目安$、プラン月額(税込・円換算)との比で「何倍お得か」
- **ワークフロー** — 実行中はライブ進捗、完了は名前付きタイル＋詳細、古い履歴は折りたたみ
- **バックグラウンド処理** — 稼働中のタスクを件数＋生存(最終出力からの経過)＋出力プレビューで表示。停滞検知
- **MCP** — 設定済み/要認証
- **最近のプロジェクト** — クリックで新規ウィンドウで開く
- **TODO** — プロジェクト別・折りたたみ・優先度・期限・D&D並べ替え・ソート・完了アーカイブ
- セクションは見出しドラッグで並べ替え／折りたたみ可

## インストール（.vsix）

```bash
code --install-extension claude-monitor-<version>.vsix
```
または VSCode の拡張パネル → `...` → 「VSIX からインストール」。

インストール後、左のアクティビティバーに ⚡ アイコンが出る。

## 開発

```bash
npm i
npm run build      # tsup で dist/extension.js を生成
npx @vscode/vsce package --allow-missing-repository   # .vsix 作成
```
VSCode でこのフォルダを開き **F5**（Run Extension）でも動作確認できる。

## プライバシー

- 読むのは `~/.claude/projects/**`（使用量・ワークフロー）、`~/.claude.json`(MCP)、`~/.claude/.credentials.json`(プラン名のみ)、OS一時フォルダの `tasks/*.output`(バックグラウンド)。すべてローカル読み取り。
- 外部送信は **USD/JPY 為替レート取得のみ**。気になる場合は設定 `claudeMonitor.usdJpyRate` に固定値を入れれば完全オフライン。
- API キーやトークンを送信・保存しない。

## 設定（`claudeMonitor.*`）

`limit5hTokens` / `limitWeeklyTokens`（0=自動推定）, `reset5hAt` / `resetWeeklyAt`, `pricing`, `planMonthlyUsd`, `taxRate`, `usdJpyRate`, `contextWindowTokens`, `showCost`, `refreshDebounceMs` など。

## 任意: 料金の自動更新（Windows）

`tools/update-pricing.ps1` を月次タスクに登録すると、公式のプラン料金を web から取得して `~/.claude/claude-monitor-pricing.json` を更新する（claude CLI を使用）。設定しなくても既定値で動く。
