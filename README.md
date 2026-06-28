# Claude Monitor (VSCode 拡張)

Claude Code の状態を VSCode サイドバーで監視する自作拡張。**完全ローカル・ネット送信ゼロ・APIキー不要**。

設計書: `../Lets_bArABarA/docs/claude-monitor-extension-design.md`

## 現状 (M1)

- ✅ サイドバー WebView の骨組み（activitybar アイコン + ビュー）
- ✅ **ワークフロー進捗パネル**: `~/.claude/projects/*/subagents/workflows/*/journal.jsonl` を集計し、起動/完了エージェント数・進捗%・実行中/完了/refused/error を表示
- ✅ `chokidar` でファイル監視 → デバウンス再集計 → WebView 更新（+手動更新ボタン）

### 次マイルストーン
- M2: トークン使用量（5h窓 / 週間 / モデル別）
- M3: コスト$換算
- M4: MCP 一覧/認証状態
- M5: 上限バー・残時間など磨き込み

## 開発

```bash
npm i
npm run build      # tsup で dist/extension.js を生成
```

VSCode でこのフォルダを開き **F5**（Run Extension）で Extension Development Host が起動。
左の ⚡ アイコンから Claude Monitor を開く。

`.vsix` 化:
```bash
npx vsce package
code --install-extension claude-monitor-0.1.0.vsix
```

## 設定 (`claudeMonitor.*`)
- `claudeDir` — `~/.claude` のパス（空なら自動）
- `refreshDebounceMs` — 監視再集計のデバウンス(ms)
