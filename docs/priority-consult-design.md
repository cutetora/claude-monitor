# 設計書 — TODO 100段階優先度 ＋ 相談整理 ＋ プロジェクト横断ビュー

対象: Claude Monitor 拡張の TODO 機能拡張。本書は**設計のみ**（実装は別途）。
確定した方針と、Phase 1/2 で実装に直行できる粒度の仕様をまとめる。

## 0. 目的

- 現行の粗い4段階 `priority`(high/med/low/none) に加え、**1〜100 の"本当の優先度" `score`** を持たせる。
- **「相談」ボタン**を起点に、Claude が対話で TODO を整理し、`score` を振って**やる順**を確定する。
- TODO 表示を **プロジェクト別 / プロジェクト横断** でトグル切替。横断では**全プロジェクトを1本の真の優先度順**に並べる。

## 1. 確定した決定事項

| # | 決定 | 内容 |
|---|---|---|
| 1 | score の向き | **1 = 最優先**（小さいほど先にやる）。横断は score **昇順**。 |
| 2 | priority との関係 | `priority`(4段階) は**残す**（サッと付ける粗タグ）。`score`(1–100) を**追加**（本当の優先度）。 |
| 3 | 相談の起点 | 拡張から Claude は召喚できない。**ボタン=お膳立て**、実整理は Claude Code 側の **skill**。 |
| 4 | 相談アルゴリズム | 上位(高/期日近い)は**自動確定**、中以下は**AIがざっくり順序を提案**、**一覧でOKを1回**。項目ごとの尋問はしない。 |

## 2. 優先度 1〜100 ルーブリック（1=最優先）

| 帯 | 意味 | 着手 |
|---|---|---|
| **1–10 今すぐ** | ブロッカー／期限が今日明日／落ちると他が全部止まる／金銭・信用直結 | 最優先 |
| **11–29 高** | 今週やらないと詰む／依存の起点／影響大 | 近日必須 |
| **30–49 中** | 重要だが数週間の猶予／単独で進む | 計画的に |
| **50–69 低** | あると良い／改善・快適さ | 余裕あれば |
| **70–89 保留** | いつか／気が向いたら | 塩漬け候補 |
| **90–100 氷漬け** | ほぼやらない | 削除検討 |

**採点5因子**（相談で読む軸）: ①緊急度(期限) ②重要度(損失/価値) ③依存(他を何個ブロックするか) ④手間(大→分割提案) ⑤鮮度(時間で価値が腐るか)。score はこれらの合成（小さいほど"今すぐ"）。

## 3. データモデル

`src/data/todos.ts` の `Todo` に2フィールド追加（後方互換・既存JSONはそのまま読める）:

```ts
interface Todo {
  // ...existing: id, project, title, detail, done, priority, importance, due, order, createdMs
  score?: number;    // 1–100。1=最優先。未設定 = 未採点
  scoredAt?: number; // 採点時刻(ms)。相談の鮮度表示に使う・任意
}
```

- `patchTodo` は汎用マージなので `score`/`scoredAt` はそのまま流れる。`load/saveTodos` は変更不要。
- 既存TODO（score 無し）= **未採点**として扱い、横断ビュー末尾にまとめる。

### CLI（`tools/add-todo.mjs`）
- 追加: `--score N`（1–100 検証、範囲外は無視）。
- 編集: `set --score N`（設定）/ `set --score null`（解除）。設定時 `scoredAt=Date.now()`。
- 一覧: `--list` に `score` を表示。

## 4. 表示: プロジェクト別 / 横断トグル

- TODO ツール行（並びドロップダウンの横）に **セグメント「表示: プロジェクト別｜横断」** を追加。
- 状態 `todoView ∈ {"byProject","flat"}` を `saveState()/loadState()`（webview state）で永続化。既定は設定 `todoDefaultView`（既定 `byProject`）。

### プロジェクト別（現状維持）
グループ表示。グループ内ソートは既存の `sortMode`(manual/priority/due/created)。

### 横断（新規）
- 全プロジェクトの**アクティブTODO**を1本のフラットリストに（完了は各プロジェクトのアーカイブのまま）。
- **並び順**: 未採点は末尾。採点済みは **score 昇順**。同 score のタイブレーク: **超過 → 期日昇順 → priorityランク → createdMs**。
- 各行に **「やる順」番号(1,2,…)** ＋ **プロジェクトバッジ** ＋ **score バッジ**。
- 並びドロップダウンに「**本当の優先度(score)**」を追加（横断では既定でこれ）。
- **ドラッグ微調整**: Phase 1 では横断ビューのD&Dは無効（計算順のため）。並べ替えは相談 or score編集で。※将来: 近傍の中間scoreに補間して上書き、は Phase 2 以降の任意拡張。

## 5. 相談フロー（確定アルゴリズム）

### ① 自動タイア分け（質問なし）
- **Tier A 自動確定（上位）**: `priority==="high"` **または** 期日が近い/超過（既定 3日以内＋超過）。
  並び: **超過 → 期日昇順 → priority高い順**。score を上位帯(1..k)に自動割当。ここは"さっと"、議論しない。
- **Tier B AI提案（残り）**: それ以外（med/low/none かつ 期日が遠い/無し）。
  AI がタイトル・詳細・依存の匂い・手間を読み、ざっくり順序と帯を割当（k+1..N）。

### ② 一覧提示 → OK を1回
```
やる順（この順でOK？）
─ 自動確定（高/期日近い）─
 1  [monitor] MCPゾンビ対策を出す        期日7/15 ⏰
 2  [NoaTTS]  speed受付を追加            高
─ AI提案（中以下）─
 3  [monitor] README英語化
 4  [foo]     ログ整理
 …
[OK] / [直したい]
```

### ③ 反映
- **OK** → その順に `set --score` で書き戻し → watcher が拾って横断ビュー即再ソート。
- **直したい** → 自由入力（例「4を2の上に」「XとY入替」「これは氷漬け」）→ AIが再提案 → 再提示。納得までループ。
- **未採点が残る限り**、横断ビュー上部に「N件 未採点 — 相談で整理」導線。

> 原則: 全件尋問しない。自動下書き＋一覧1回OK。どうしても割れる僅差だけ最小限の追加質問。

## 6. 拡張 ↔ Claude 連携

- **相談ボタン**（TODO見出し付近）→ `postMessage {type:"consultTodos"}` → 拡張が
  `~/.claude/claude-monitor-consult.json`（`{requestedAt, todos:[snapshot], status:"pending"}`）を書き出し、
  トースト「Claude Code で『TODOを整理して』と言ってください」を表示（＝お膳立て）。任意でプロンプトをクリップボードへ。
- **`claude-monitor-consult` skill**（連携セットアップで同梱設置）が §5 を実行。書き戻しは安定パスの `add-todo.mjs set --score`。
- **制約（正直に）**: 拡張から Claude の会話は開始できない。ボタンは"お膳立て"止まりで、ユーザーが1回 Claude Code 側で起動する必要がある。

## 7. UI 配置

- TODOツール行: `[＋追加] [🗣相談]  表示:[プロジェクト別|横断]  並び:[▼]`
- 横断ビュー行: `やる順 | scoreバッジ | プロジェクトバッジ | タイトル | 期日/⏰`
- score バッジ: 帯で色分け（1–10 赤 / 11–29 橙 / 30–49 黄 / 50–69 緑 / 70+ 灰）。
- 未採点: 淡色「未採点」タグ＋末尾ブロック。

## 8. 設定パラメータ（`claudeMonitor.*`）

| キー | 既定 | 意味 |
|---|---|---|
| `todoDefaultView` | `"byProject"` | 起動時のTODO表示（byProject/flat） |
| `consultDueSoonDays` | `3` | 「期日が近い」とみなす日数（Tier A 判定） |

## 9. 実装フェーズ（ファイル単位タスク）

### Phase 1 — 見える化（すぐ効く・相談なしでも成立）
- `src/data/todos.ts`: `Todo` に `score?`, `scoredAt?` 追加。
- `tools/add-todo.mjs`: `--score`（add）/ `set --score N|null` / `--list` 表示。
- `media/main.js`: `todoView` state ＋ トグルUI ＋ フラット描画（やる順・score・projバッジ・未採点）＋ score ソート。
- `media/main.css`: トグル / score バッジ / フラット行のスタイル。
- `src/providers/MonitorView.ts` `getHtml`: 表示トグル ＋ 「相談」ボタン要素を配置。
- `package.json`: `todoDefaultView`, `consultDueSoonDays` 設定追加。
- テスト(`test/`): score ソート順・タイブレーク・未採点末尾 の純関数を追加（`node:test`）。

**Phase 1 完了時点で**「横断で全部並べる」「手動/CLIで score を振る」が成立。

### Phase 2 — 相談の知能
- `media/main.js`: 「相談」ボタン → `postMessage {type:"consultTodos"}`。
- `src/providers/MonitorView.ts`: `consultTodos` ハンドラ（consult.json 書き出し＋トースト）。
- `src/setupIntegration.ts`: `claude-monitor-consult` skill も設置（§5 のアルゴリズムを記述）。
- skill 本文: Tier分け → 一覧OK → `set --score` 書き戻し → 直したいループ。
- （任意）横断ビューのD&D＝中間score補間で上書き。

## 10. リスク / 未決

- **拡張から Claude を召喚不可** → ボタンは"お膳立て"、1アクション必要（設計上の制約・許容済み）。
- **長いリスト**の一覧OKの見やすさ → 番号＋帯色＋Tier見出しで対応。
- **未採点の新規TODO**の扱い → 末尾「未採点」。追加時に軽い自動下書きを入れるかは将来検討。
- **score の粒度衝突**（100件超で帯が詰まる）→ 実運用のアクティブ数では問題になりにくい。必要なら帯を相対配分。

---

（本書は設計のみ。実装は Phase 1 から着手予定。確定した決定 §1 と アルゴリズム §5 が中核。）
