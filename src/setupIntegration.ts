import * as vscode from "vscode";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/**
 * 「Claude Code連携をセットアップ」コマンドの実体。
 * 他人の環境でも opt-in で Claude Code から TODO を追加できるようにする。
 *  - 同梱の add-todo.mjs を ~/.claude 直下の安定パスへコピー（拡張バージョンに依存しない）
 *  - ~/.claude/skills/ に skill を設置（Claude Code が説明文で自動起動する仕組み）
 * どちらもユーザーが明示的にこのコマンドを実行した時だけ行う。
 * ユーザーの CLAUDE.md は無断で書き換えない。
 */
export async function setupClaudeCodeTodo(context: vscode.ExtensionContext) {
  const claudeDir = path.join(os.homedir(), ".claude");
  const stableScript = path.join(claudeDir, "claude-monitor-add-todo.mjs");
  const skillDir = path.join(claudeDir, "skills", "claude-monitor-todo");
  const skillFile = path.join(skillDir, "SKILL.md");
  const consultDir = path.join(claudeDir, "skills", "claude-monitor-consult");
  const consultFile = path.join(consultDir, "SKILL.md");
  const manualDir = path.join(claudeDir, "skills", "claude-monitor-consult-manual");
  const manualFile = path.join(manualDir, "SKILL.md");
  const src = context.asAbsolutePath(path.join("tools", "add-todo.mjs"));

  try {
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.copyFileSync(src, stableScript); // 毎回上書き＝常に現行版
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(skillFile, skillBody(stableScript), "utf8");
    fs.mkdirSync(consultDir, { recursive: true });
    fs.writeFileSync(consultFile, consultSkillBody(stableScript), "utf8");
    fs.mkdirSync(manualDir, { recursive: true });
    fs.writeFileSync(manualFile, consultManualSkillBody(stableScript), "utf8");
  } catch (e) {
    vscode.window.showErrorMessage(
      "Claude Monitor: Claude Code連携のセットアップに失敗 — " +
        (e instanceof Error ? e.message : String(e))
    );
    return;
  }

  const pick = await vscode.window.showInformationMessage(
    "Claude Monitor: Claude Code連携をセットアップしました。以後、Claude Code に「TODOに追加して」「TODOを整理して」と頼むと、追加(優先度・期限)や優先度整理(相談)を行います。",
    { modal: false, detail: `skills: ${skillFile}\n        ${consultFile}\n        ${manualFile}\nscript: ${stableScript}` },
    "skillを開く"
  );
  if (pick === "skillを開く") {
    try {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(skillFile));
      await vscode.window.showTextDocument(doc);
    } catch {
      /* 開けなくても致命的でない */
    }
  }
}

function skillBody(scriptPath: string): string {
  return `---
name: claude-monitor-todo
description: Claude Monitor 拡張のサイドバーTODOに項目を追加・編集する。ユーザーが「TODOに追加して」「これをTODOに入れておいて」等、TODO登録を頼んだ時に使う。追加時は優先度と期限を尋ねる。
---

# Claude Monitor: TODO 追加 / 編集

ユーザーが Claude Monitor 拡張のサイドバーTODOへの追加・編集を頼んだ時の手順。
データは \`~/.claude/claude-monitor-todos.json\`（拡張と共有・watcher で即サイドバー反映）。

## 追加
1. タイトルを文脈から確定（曖昧なら一言だけ確認）。
2. **優先度と期限を尋ねる**（ユーザーが既に指定していれば省略）。
   - 優先度: high / med / low / none
   - 期限: なし / 今日 / 明日 / 今週末 / 日付指定。**相対日付は必ず先に実日付(YYYY-MM-DD)を確認してから**渡す（雰囲気で日付を書かない）。
3. 次を実行:
   \`\`\`
   node "${scriptPath}" "<タイトル>" --project "<対象プロジェクトのcwd>" --priority <high|med|low|none> [--due YYYY-MM-DD] [--detail "<補足>"]
   \`\`\`
4. 追加結果を一言で報告。

## 一覧 / 編集
- 一覧: \`node "${scriptPath}" --list\`
- 既存を編集: \`node "${scriptPath}" set --match "<タイトル部分一致>" [--priority high|med|low|none] [--due YYYY-MM-DD|null] [--done true|false] [--title "..."]\`
`;
}

function consultSkillBody(scriptPath: string): string {
  return `---
name: claude-monitor-consult
description: Claude Monitor のTODOを対話で優先度整理する。「TODOを整理して」「TODOの優先度をつけて」「相談（TODO）」等と言われた時に使う。WSJF(価値÷手間)を主軸に本当の優先度 score(1-100・1=最優先) を振り、一覧で1回OKを取る。

---

# Claude Monitor: TODO 相談整理（プロ方法論版）

## 0. データ取得（必須）
\`node "${scriptPath}" --list\` は **id と detail を出さない**。内容判断と id 特定のため、必ず
\`~/.claude/claude-monitor-todos.json\`（\`{version, todos[]}\`）を直読し、各 \`id/title/detail/project/priority/importance/due/createdMs/score\` を得る。
ユーザーの priority/importance は**弱い事前分布（粗タグ）**として扱い、内容(detail)と矛盾すれば上書きしてよい（理由を1行残す）。

## 1. 方法論: WSJF主軸 ＋ 割り込みレーン
各TODOに 価値V(1-10) と 手間J(1-10) を見積り、**WSJF = V ÷ J** を主指標にする。ただし次は WSJF を上書きして最上位に隔離（Tier0割り込み）:
- **実害が今進行中**（漏洩・課金流出・本番停止・データ破損の継続）
- **ハード締切が近い**（due ≤ 3日 or 超過、かつ detail 上ほんとうの締切）

手順:
1. **Tier0隔離**: detail を読み、上記の割り込み該当を最上位へ。
2. **V採点(1-10)**: 実害予防 ×1.5 / ブロッカー度(片付くと他N件が動く土台) ×1.5 / 対外約束 ×1.2 / 内在重要度(importance＋detailの本気度) ×1.0。上限10でクリップ。
3. **J採点(手間)**: **3段階に丸める** S=1-2 / M=4-5 / L=8-10。手掛かりが無ければ **J=M(仮定)** とし「手間は仮定」と根拠に明記。細かい数値化はしない（過信回避）。
4. **WSJF = V / J**。ブロッカーは V に依存解消ボーナス(+1〜2)を含める。
5. Tier0 → WSJF降順 で全体を仮並び。

## 2. score(1-100) マッピング
| 帯 | 意味 | 条件 |
|---|---|---|
| 1–10 今すぐ | 実害進行中/今日明日のハード締切 | Tier0 |
| 11–29 高 | WSJF上位・重要ブロッカー | V高·J小 or 土台 |
| 30–49 中 | 価値相応・手間相応 | WSJF中位 |
| 50–69 低 | 価値低 or 手間過大 | WSJF下位 |
| 70–89 保留 | 今期やらない(消さない) | 待ち/様子見 |
| 90–100 氷漬け | 事実上凍結 | 依存未達・陳腐化 |

- 帯は満杯にせず**中央寄せ**（後の割り込み挿入余地を残す）。
- **上位5件のみ** detail 精読で最終微調整し、根拠を1行添える。中位以下は WSJF 順のまま一覧提示。

## 3. 手間/依存の安全推定・タイブレーク
- **依存**: 「〜してから/〜待ち/前提/Xが要る」等の**明示語がある時だけ**依存とみなす。語が無ければ依存ゼロと仮定（推測でクリティカルパスを作らない）。土台(多数を塞ぐ)は V を +1〜2。
- **タイブレーク（WSJF同点）**: ①Tier0側 → ②ブロッカー土台 → ③importance高 → ④J小(手間小) → ⑤due近い → ⑥createdMs古(FIFO・塩漬け防止)。

## 4. 質問は最小
- 原則、最後に**全体の並びを AskUserQuestion で1回だけOK確認**。
- 例外的に聞いてよいのは次のみ、かつ**1問に束ねる**: (a) 締切がハードか努力目標か detail から判別不能で上位順位を変える時 / (b) ブロッカーの向きが逆にも読め Tier0級に影響する時。
- それ以外は**質問不要**。手間・依存を毎回聞きに行かない。

## 5. 書き戻し
OK なら各TODOに \`node "${scriptPath}" set --id <id> --score <1-100>\`（id は todos.json から。未採点へ戻すなら \`--score null\`）。最後に「やる順トップN」＋(上位は根拠1行)を提示して完了報告。以後サイドバーの横断ビューがこの順で並ぶ。

## 6. 落とし穴（禁止）
- **quick winの過大評価**（V低×J小は中帯止まり。速いから先で価値を食い潰さない）
- **締切だけソート**（due は割り込みレーンと V の一因子。ソフト締切を実害級に扱わない）
- **sunk cost**（着手済みを優先根拠にしない。残V/残Jで再評価）
- **AI依存推定の暴走**（明示語なき依存・想像上の連鎖を作らない）
- **タグ盲信も全面無視も×**（矛盾時だけ上書き＋理由1行）
- **帯の詰め込み / 氷漬けの乱用**（90–100は依存未達・陳腐化が明確な時のみ）
`;
}

function consultManualSkillBody(scriptPath: string): string {
  return `---
name: claude-monitor-consult-manual
description: Claude Monitor のTODOを「手動相談」で整理する。「TODOを手動で整理して」「上位を比較で決めたい」「手動相談」等と言われた時に使う。上位5件を材料付きの比較質問（どっちが重要?）でユーザーに裁定してもらい、その回答でソートしてscoreを振る。

---

# Claude Monitor: TODO 手動相談（比較質問で上位を決める）

自動相談(claude-monitor-consult)との違い: **上位の僅差をAIが決めず、ユーザーに材料を出して裁定してもらう**。決めやすい所はAIが決め、割れる所だけ質問に回す。

## 0. データ取得
自動相談と同じ。\`~/.claude/claude-monitor-todos.json\` を直読し id/title/detail/priority/importance/due/createdMs/score を得る（\`--list\` は id/detail を出さない）。

## 手順
1. **WSJFで全体を下書き**（claude-monitor-consult の §1 と同じ: V/J採点・Tier0割り込み・タイブレーク）。
2. **上位5件を精査**。AIが自信を持てる順位はそのまま確定。**僅差で判断が割れる隣接ペアだけ**を抽出（通常2〜4組）。
3. **僅差ペアを AskUserQuestion で裁定**してもらう。1回の呼び出しに**最大4問まで束ねる**。各質問はこう作る:
   - 質問文: 「A と B、どっちを先にやるべき？」
   - 選択肢A: Aのタイトル ＋ 決め手(材料)を description に1行（例「実害進行中・他3件を塞ぐ」）
   - 選択肢B: 同上（例「対外約束・明日15時ハード締切」）
   - 迷い所の**トレードオフ材料**（実害/ブロッカー/締切/手間）を必ず添える。
4. **回答で上位5件を確定ソート**（ユーザーの裁定を最優先。矛盾する回答があれば推移律で解消し、残る循環だけ1問追加）。
5. **全体の並び**（上位=ユーザー裁定順、下位=WSJF順）を提示し、**最終OKを1回**もらう。
6. **OK→書き戻し**: 各TODOに \`node "${scriptPath}" set --id <id> --score <1-100>\`。やる順トップNを提示して完了。

## 原則
- **総当たりにしない**（5件で10問は禁止）。AIが迷う僅差だけ質問に回し、質問数を最小化する。
- 質問には**必ず材料**を添える（材料なしの「どっち?」は聞かない）。
- 下位（6位以降）は質問しない。WSJF順のまま。
- score のマッピング・落とし穴は claude-monitor-consult と共通。
`;
}
