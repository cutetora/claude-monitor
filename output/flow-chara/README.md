# Flow パネルのキャラ（表情シート）

Flow パネルに出す女の子のキャラの元画像。拡張には同梱されない（vsix には入らない）。
パネルは、設定 `claudeMonitor.flow.charaDir` で指定したフォルダの画像を読む（未設定なら頭文字の丸で表示）。

## 画像の用意（シート → 切り出し）

```
python tools/cut_chara.py <シート> <出力フォルダ> <表情名,…> [大きさ=256] [列=2] [行=2] [keepred]
```

出力フォルダの名前が、そのままキャラの名前になる。`charaDir` の中に、次の名前のフォルダを並べる。

| シート | フォルダ名 | 表情（左上から、右へ、下へ） | 格子 |
|---|---|---|---|
| sonnet_sheet.png | `sonnet/` | idle, run, done, fail | 2×2 |
| haiku_sheet_v2.png | `haiku/` | idle, run, done, fail | 2×2 |
| opus_sheet_v2.png | `opus/` | idle, read, think, done | 2×2 |
| fable_sheet.png | `fable/` | idle, run, read, think, done, fail | 3×2（`python tools/cut_chara.py … idle,run,read,think,done,fail 256 3 2`） |
| unity_sheet.png | `unity/` | idle, run, done, fail | 2×2 |
| codex_sheet.png | `codex/` | idle, run, done, fail | 2×2 |
| sched_sheet.png | `sched/` | idle, wait, run, ask, done, fail | 3×2 |
| git_sheet.png | `git/` | idle, wait, done, fail | 2×2（赤い服なので `keepred`） |

例: `python tools/cut_chara.py output/flow-chara/sched_sheet.png <charaDir>/sched idle,wait,run,ask,done,fail 256 3 2`

各表情について、全身（`idle.png`）と胸から上（`idle_bust.png`）が作られる。

## 注意

- `keepred` は、輪郭の赤いフチを消す処理を止める。赤い服のキャラ（git）は、これを付けないと服の縁が消える。
- 生成画像のうち、`haiku_sheet.png` と `opus_sheet.png`（最初の版）は、女の子の指定が抜けていたため使っていない。リポジトリには入れていない。
- 画像は Codex の組み込み skill（imagegen）で生成した。切り出しの前に、キャラが格子の境界をまたいでいないかを確かめること（またいでいると欠ける）。
