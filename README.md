# Claude Monitor (VSCode 拡張)

Claude Code の状態を VSCode サイドバーで監視する自作拡張。**完全ローカル・ネット送信ゼロ・APIキー不要**。

設計書: `../Lets_bArABarA/docs/claude-monitor-extension-design.md`

## 現状 (M1–M5 実装済み)

- ✅ サイドバー WebView の骨組み（activitybar アイコン + ビュー、CSP+nonce）
- ✅ **使用量**: 5h窓 / 週間(7日) / 直近1h / モデル別。in/out/cache作/cache読の内訳。「簡易」トグルで短縮表示
- ✅ **上限ゲージ + 到達予測**: 推定上限(設定)に対する%バー。直近1hレートから「このペースで約X後に上限」(ローリング窓の定常状態モデル)
- ✅ **較正ボタン**: `/usage` の%を手入力 → 現集計から推定上限を逆算保存(自動取得は不可のため)
- ✅ **コスト$**: モデル別単価表(設定)× トークン = API従量換算の目安(定額プランでは実請求ではない)
- ✅ **ワークフロー**: 実行中=縦カード(ライブ進捗) / 完了=名前付き正方形タイル(クリックで詳細) / 古い履歴は折りたたみ。2データ源併用(wf_*.json + journal.jsonl)
- ✅ **MCP**: 設定済み一覧 + 要認証フラグ(●/○)
- ✅ ファイル監視(`fs.watch` recursive)→デバウンス再集計→更新。設定変更でも即更新。テーマ追従

### 今後の候補
- MCP のライブ接続判定(stdioプロセス/httpポート疎通) ※初版は持たない
- 週次リセット基準の設定化、上限の自動較正(将来 /usage 取込手段ができれば)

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
