---
name: claude-monitor-release
description: claude-monitor 拡張の変更をパッケージしてローカル導入するリリース手順。「リリースして」「パッケージして入れて」「ビルドして導入」「vsix作って」等と言われた時に使う。バージョン上げ→CHANGELOG→型検査/テスト→ビルド→vsce package→code --install-extension まで一連。
---

# claude-monitor リリース手順

拡張のコード(`src/`)や表示(`media/`)を変更したら、この手順でパッケージ＆ローカル導入する。cwd はリポジトリ直下。

## 手順
1. **バージョン上げ**: `package.json` の `"version"` をパッチ上げ（例 0.4.17→0.4.18）。
2. **CHANGELOG**: `CHANGELOG.md` の先頭に新バージョンの項目を簡潔に追記。日付は `date "+%Y-%m-%d"` で確認してから書く（雰囲気で書かない）。
3. **検証**（変更箇所に応じて）:
   - TS(`src/`)を変えた → `npx tsc --noEmit`（型検査・EXIT 0 を確認）
   - `src/data/*` の純関数を変えた → `npm test`（node:test・全passを確認）
   - webview(`media/main.js`)を変えた → `node --check media/main.js`（構文）
4. **ビルド**: `npm run build`（tsup で `dist/extension.js` 生成）。
5. **パッケージ**: `npx @vscode/vsce package --allow-missing-repository`。
6. **導入**: `code --install-extension claude-monitor-<version>.vsix --force`。
7. **後始末**: 古い `.vsix` を削除。
8. ユーザーに「`Developer: Reload Window` で反映」と伝える。

## 注意
- **ラベル/表記を勝手に略さない**（CC/Mon 等の独断略は不可・確認する）。
- CHANGELOG は 1〜3 行で簡潔に。ユーザー視点の「何が変わったか」。
- `media/` のCSS/JSだけの変更でも、vsix は tsup(prepublish)でビルドされるので上記でOK。
- PowerShell で連結する場合は `;` で繋いで各コマンドの exit を確認する。
