# 落とし穴メモ

着手前に「後から直すと作り直しになる箇所」を書き出す場所。実装中に気づくのでは遅いものだけ書く。

---

## codex-agent（Codex をサブエージェントとして使う） 2026-09-13

### 一度決めると変えられない形式

| 項目 | 決めたこと | 変えると何が壊れるか |
|---|---|---|
| 台帳のスキーマ | `routing-log.jsonl` に追記のみ・同一idは後勝ち | 形を変えると既存の評価履歴が読めなくなる。フィールド追加は可、削除・改名は不可 |
| 判定の入力 | cwd / 待機状態 / 最終更新 / 文脈使用率 の4つ | 増やすのは可。**既存の判定結果を再現できなくなる変更**（重み付けの変更等）は台帳の実績と食い違う |
| 画像の返し方 | パスのみ（バイナリは返さない） | パスを返す前提で skill を書くので、後からバイナリ返しに変えると受け手側も全部直す |

### 既存資産を壊す操作

- **`--worktree` なしで並列実行するとファイルが衝突する。** 同じリポジトリで2体走らせると、片方の編集が片方の前提を壊す。
  → 並列で走らせるなら `--worktree` を必須にする。逐次なら不要。
- **`codex exec` は既定でサンドボックスが効く**が、`--dangerously-bypass-approvals-and-sandbox` を渡すと素で実行される。**このフラグは実装に入れない。**
- **`_AIGallery` のルート直下 212 ファイルは動かさない。** star / order が相対パスキーで保存されているため（`image-gallery-output` skill に記載）。

### 再現性を失う操作

- **`--ephemeral` を使うとセッションログが残らない** → 後から結果を読めない・台帳と紐付けられない。
  → 既定では使わない。使い捨てにしたい時だけ明示。
- **既存セッションを使い回すと文脈が溜まる。** 実測の窓は **258,400**。8割超えたら新規に切る（圧縮で前半が消えると、途中から嘘の前提で作業される）。

### 後戻りコスト

- **`queue` は即時実行ではない**（次のターンで消費される）。「投げて結果を待つ」用途に使うと無言でハングしたように見える。
  → 待って結果が欲しい時は `exec` / `exec resume`、割り込みだけなら `queue`。ここを混ぜると呼び出し側の設計がやり直しになる。
- **`exec` は同期**。並列にしたい時はバックグラウンド起動＋ポーリングになる。最初から「1体だけ」の前提で書くと並列化で書き直しになるので、**セッションIDを返して外から待てる形**にしておく。

### Windows から codex を起動する（実装中に3回踏んで確定させた）

**結論: `.cmd` を経由せず `codex.js` を node で直接叩く。**
`codex.cmd` は中身が `node <codex.js> %*` だけなので、これで等価かつ安全。

```js
spawn(process.execPath, [".../node_modules/@openai/codex/bin/codex.js", ...args])
```

`.cmd` 経由で試した4方式と、それぞれの失敗:

| 方式 | 結果 |
|---|---|
| `spawn(bin, args, {shell: true})` | ❌ 空白で単語分割（`"a b c"` → `unexpected argument 'b'`） |
| `spawn(bin, args, {shell: false})` | ❌ `EINVAL`。`.cmd` は起動できない |
| `spawn("cmd.exe", ["/c", 自前クォートした1本の文字列])` | ❌ Node が二重エスケープして `\"` になりパスが壊れる |
| `spawn("cmd.exe", ["/c", bin, ...args])` | ⚠️ 空白は通るが **改行以降が捨てられる** |
| **`spawn(node, [codex.js, ...args])`** | ✅ **空白も改行もそのまま通る** |

**改行落ちは気づきにくい。** 複数行の要件を書いたプロンプトを投げると、Codex には
1行目だけが届き「必須要件がまだ記載されていません」と返ってくる。
実測で確認した比較:

```
cmd.exe /c + 配列 : 届いた行数=1 → ["1行目"]
node 直接         : 届いた行数=3 → ["1行目","2行目","3行目"]
```

**フラグは位置引数(PROMPT)より前に置く。** `exec resume <id> "<プロンプト>" --json` は
プロンプトの一部を引数と解釈して落ちる（`unexpected argument 'package.json'`）。

### `exec --json` と rollout ログでイベント形式が違う

同じ「agent_message」でも入れ物が違う。**片方しか見ないと応答が取れない。**

| 出どころ | 形 |
|---|---|
| rollout ログ（`~/.codex/sessions/**`） | `{type:"event_msg", payload:{type:"agent_message", message:"…"}}` |
| `exec --json` の stdout | `{type:"item.completed", item:{type:"agent_message", text:"…"}}` |

`exec --json` のイベント型は実測で `thread.started` / `turn.started` / `item.completed` / `turn.completed`。
最終応答は `item.completed` の `item.text`、使用量は `turn.completed` の `usage` にある。
→ パーサは `o.item || o.payload || o` の順で剥がし、`message || text` の両方を見る。

### stdin は ignore のままにする（pipe で開いてはいけない）

実行すると stderr に `Reading additional input from stdin...` が出るが、**これは無害**。
exit 0・最終応答・使用量はいずれも正常に取れる（実測確認済み）。

**pipe で開くと逆に壊れる。** 公式ヘルプ:
> "If stdin is piped and a prompt is also provided, stdin is appended as a `<stdin>` block"

プロンプトは常に引数で渡すので、pipe にすると**空の `<stdin>` ブロックがプロンプトに足される**。
メッセージを消したくて pipe + `end()` にするのは誤り（一度やって戻した）。

### 拡張が開いているセッションは resume できない

`thread-store conflict: thread <id> already has an active writer` が出る。
**ログ上は待機(idle)でも、VS Code 拡張がパネルで掴んでいると CLI から触れない。**
writer を持っているかはログから判別できないので、事前に避けるのは不可能。
→ resume を試して、このエラーで落ちたら新規に切り替える（`fallbackToNew`）。

### 判定を間違えた時の影響

| 誤判定 | 症状 | 重さ |
|---|---|---|
| 新規にすべきを既存で継続 | 無関係な文脈が混ざる・258Kを圧迫 | 中（作り直しは要らない） |
| 既存でいいのに新規 | 前提を再説明する手間・トークン増 | 軽 |
| 実行中セッションに `exec resume` | 競合。挙動未検証 | **重** → 待機中のみ resume する |

## 参照画像（-i）を渡す時の落とし穴

**`-i <FILE>...` は可変長。** フラグの後ろに置いた PROMPT まで画像パスとして食う。
実測: `exec -C . --json -i ref.png "プロンプト"` → `No prompt provided via stdin.` で exit 1。
画像あり・なしで引数の形が変わるので、**画像がある時だけ PROMPT の直前に `--` を入れる**
（`buildArgs` の `sep`）。`--` を常に付ける形にはしない（画像なしの既存動作を変えたくない）。

**参照画像を渡さないと Codex は黙って劣化しない — 拒否する。**
実測: 「添付した参照画像と同一キャラで」と書いたまま `-i` を付け忘れた生成は
「参照画像が確認できません」と返して画像を作らなかった（in 15,883 / out 56 を無駄に消費）。
プロンプト文に「参照画像」と書く時は `--ref` が付いているか必ず確認する。

**`--parallel` は画像生成では使わない。**
`--worktree` は feature 扱いで、既定では
`Error: --worktree requires the worktrees feature; enable it with --enable worktrees` で落ちる。
画像生成はリポジトリのファイルを書かないので隔離の意味がない。3件同時に投げて3件とも無駄にした。

## VS Code 拡張のセッションへ流し込む（send）

**拡張のセッションは `originator: "codex_vscode"` で判別できる**（`session_meta`）。CLI は `codex_exec`。
拡張が掴んでいるセッションは `resume` できない（active writer 衝突）が、**`queue --thread` なら通る**。
これが「Claude が投げた作業を VS Code の画面に流す」唯一の実用経路。
`codex exec` で作ったセッションを拡張側に**開かせる**コマンドは存在しない（`codex --help` で確認済み）。

**`queue` は `--thread` と `--message` だけ。`-i` は受け付けない。**
画像を添えたい時は queue ではなく exec / resume を使う。

**走査窓に注意。** `listRollouts` の既定が 12 だと、こちらが `exec` を連投した直後に
拡張のセッションが押し出されて `send` の宛先が見つからなくなる
（実測: 画像生成を12回回したら拡張の4本が全部窓から消えた）。40 に広げた。

## ドット絵

**生成モデルは「ドット絵風のイラスト」しか返さない。** アンチエイリアスが乗っていて1ドットが正方形でない。
**高解像度で生成 → ローカルで NEAREST 縮小 + 色量子化**（`tools/pixelize.py`）が要る。
背景はマゼンタ(#FF00FF)で出させて透過に抜く。

**サイズごとに絵を分ける。** 128px 用の等身の絵を 64px に機械縮小するとノイズになる
（全身を64pxに入れると頭が15px しかなく、鎧の装飾が潰れずに点として残る）。
64px は **2.5頭身のデフォルメ・装飾は全省略**で描き直させる。実測で不透明ドットが 979 → 1592 に増えた。

**`queue` に画像は添付できない（明示的に拒否される）。**
`codex queue --thread <id> -i <FILE> --message ...` は
`Error: codex queue does not support image attachments` で落ちる。
`send`（＝queue）で画像を渡したい時は、**メッセージ本文にファイルパスを書いて Codex 自身に読ませる**。
拡張側は同じマシン上で動いているのでローカルパスがそのまま通る。
