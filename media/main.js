(function () {
  const vscode = acquireVsCodeApi();
  const runningList = document.getElementById("wf-running");
  const recent = document.getElementById("wf-recent");
  const recentCount = document.getElementById("wf-recent-count");
  const oldWrap = document.getElementById("wf-old-wrap");
  const oldToggle = document.getElementById("wf-old-toggle");
  const oldCaret = document.getElementById("wf-old-caret");
  const oldCount = document.getElementById("wf-old-count");
  const oldList = document.getElementById("wf-old");
  const detail = document.getElementById("wf-detail");
  const usageBody = document.getElementById("usage-body");
  const usageSection = document.getElementById("usage");
  const modeCompactBtn = document.getElementById("mode-compact");
  const modeUltraBtn = document.getElementById("mode-ultra");
  const mcpList = document.getElementById("mcp-list");
  const mcpCount = document.getElementById("mcp-count");
  const bgList = document.getElementById("bg-list");
  const bgCount = document.getElementById("bg-count");
  const projList = document.getElementById("proj-list");
  const todoGroups = document.getElementById("todo-groups");
  const todoCount = document.getElementById("todo-count");
  const todoInput = document.getElementById("todo-input");
  const todoAddBtn = document.getElementById("todo-add-btn");
  const statusEl = document.getElementById("status");

  const RECENT_N = 8; // 直近これ件数は常時タイル表示、残りは「古い履歴」へ畳む

  const prev = vscode.getState() || {};
  let oldOpen = !!prev.oldOpen;
  let selectedId = prev.selectedId || null;
  // 使用量の表示モード: "full"(詳細) → "compact"(簡易) → "ultra"(超簡易)
  let viewMode = prev.viewMode || (prev.compact ? "compact" : "full");
  let lastUsage = null, lastLimits = null, lastCost = null, lastResets = null, lastMonthly = null;
  let lastPlanUsd = 0, lastMonthlyCost = null, lastUsdJpy = null, lastPlanTaxIncl = false, lastContextMax = 1000000;
  let allDone = []; // 完了系（running以外）の全配列
  let collapsedGroups = prev.collapsedGroups || {}; // TODOグループの畳み状態(project→true)
  let archiveOpen = prev.archiveOpen || {}; // アーカイブ(完了)の展開状態(projkey→true)
  let expandedTodos = prev.expandedTodos || {}; // TODO詳細の展開状態(id→true)
  let collapsedSections = prev.collapsedSections || {}; // セクション畳み状態(secId→true)
  let sectionOrder = prev.sectionOrder || null; // セクション並び順(id配列)
  let sortMode = prev.sortMode || "manual"; // TODOの並び基準
  let dragKind = null, draggedSecId = null, draggedTodoId = null; // D&D状態
  let todoEditing = false; // TODO入力にフォーカス中は再描画を抑止
  let lastTodos = [], lastCurrentProject = "";

  document.getElementById("refresh").addEventListener("click", () => {
    vscode.postMessage({ type: "refresh" });
  });

  const calBtn = document.getElementById("calibrate");
  if (calBtn) {
    calBtn.addEventListener("click", () => {
      vscode.postMessage({ type: "calibrate" });
    });
  }
  const autoBtn = document.getElementById("auto-calib");
  if (autoBtn) {
    autoBtn.addEventListener("click", () => {
      vscode.postMessage({ type: "autoCalibrate" });
    });
  }

  function setMode(target) {
    // 同じボタンを再度押したら full に戻す（トグル動作）
    viewMode = viewMode === target ? "full" : target;
    saveState();
    applyViewMode();
    renderUsage(lastUsage, lastLimits, lastCost, lastResets);
  }
  if (modeCompactBtn) modeCompactBtn.addEventListener("click", () => setMode("compact"));
  if (modeUltraBtn) modeUltraBtn.addEventListener("click", () => setMode("ultra"));

  // TODO 追加（上部入力＝現プロジェクト）
  function submitTopAdd() {
    const v = (todoInput.value || "").trim();
    if (!v) return;
    vscode.postMessage({ type: "todoAdd", title: v, project: lastCurrentProject || "" });
    todoInput.value = "";
  }
  if (todoAddBtn) todoAddBtn.addEventListener("click", submitTopAdd);
  if (todoInput)
    todoInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") submitTopAdd();
    });
  // テキスト入力(input/textarea)にフォーカス中だけ再描画を抑止（編集中の取りこぼし防止）。
  // ボタンやselectは抑止しない（抑止するとグループ開閉やチェック等が更新されない）。
  function isTextField(el) {
    if (!el) return false;
    if (el.tagName === "TEXTAREA") return true;
    return el.tagName === "INPUT" && (el.type === "text" || el.type === "search");
  }
  document.getElementById("todos").addEventListener("focusin", (e) => {
    todoEditing = isTextField(e.target);
  });
  document.getElementById("todos").addEventListener("focusout", () => {
    setTimeout(() => { todoEditing = false; }, 50);
  });

  function applyViewMode() {
    usageSection.classList.toggle("compact", viewMode === "compact");
    usageSection.classList.toggle("ultra", viewMode === "ultra");
    if (modeCompactBtn) modeCompactBtn.classList.toggle("active", viewMode === "compact");
    if (modeUltraBtn) modeUltraBtn.classList.toggle("active", viewMode === "ultra");
  }

  oldToggle.addEventListener("click", () => {
    oldOpen = !oldOpen;
    saveState();
    applyOldOpen();
  });

  function saveState() {
    vscode.setState({ oldOpen, selectedId, viewMode, collapsedGroups, archiveOpen, expandedTodos, collapsedSections, sectionOrder, sortMode });
  }

  // ===== セクションのドラッグ&ドロップ並べ替え =====
  const sectionsEl = document.getElementById("sections");
  function applySectionOrder() {
    if (!Array.isArray(sectionOrder)) return;
    for (const id of sectionOrder) {
      const el = document.getElementById(id);
      if (el && el.parentNode === sectionsEl) sectionsEl.appendChild(el);
    }
  }
  document.querySelectorAll("#sections > section > h2 .drag-handle").forEach((h) => {
    h.addEventListener("click", (e) => e.stopPropagation()); // 折りたたみと競合させない
    h.addEventListener("dragstart", (e) => {
      dragKind = "section";
      draggedSecId = h.closest("section").id;
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", draggedSecId);
    });
    h.addEventListener("dragend", () => { dragKind = null; draggedSecId = null; });
  });
  sectionsEl.querySelectorAll(":scope > section").forEach((sec) => {
    sec.addEventListener("dragover", (e) => { if (dragKind === "section") e.preventDefault(); });
    sec.addEventListener("drop", (e) => {
      if (dragKind !== "section" || !draggedSecId || sec.id === draggedSecId) return;
      e.preventDefault();
      const dragged = document.getElementById(draggedSecId);
      const r = sec.getBoundingClientRect();
      const after = e.clientY > r.top + r.height / 2;
      sectionsEl.insertBefore(dragged, after ? sec.nextSibling : sec);
      sectionOrder = Array.from(sectionsEl.children).map((c) => c.id);
      saveState();
    });
  });

  // TODOソート選択
  const todoSortEl = document.getElementById("todo-sort");
  if (todoSortEl) {
    todoSortEl.value = sortMode;
    todoSortEl.addEventListener("change", (e) => {
      sortMode = e.target.value;
      saveState();
      renderTodos(lastTodos, lastCurrentProject);
    });
  }

  // セクションごとの折りたたみ（ワークフロー/MCP/最近のプロジェクト/TODO）
  function applySections() {
    document.querySelectorAll(".sec-toggle").forEach((h) => {
      const sec = h.getAttribute("data-sec");
      const collapsed = !!collapsedSections[sec];
      h.closest(".sec-collapsible").classList.toggle("collapsed", collapsed);
      const caret = h.querySelector(".sec-caret");
      if (caret) caret.textContent = collapsed ? "▸" : "▾";
    });
  }
  document.querySelectorAll(".sec-toggle").forEach((h) => {
    h.addEventListener("click", () => {
      const sec = h.getAttribute("data-sec");
      collapsedSections[sec] = !collapsedSections[sec];
      saveState();
      applySections();
    });
  });
  function applyOldOpen() {
    oldList.style.display = oldOpen ? "flex" : "none";
    oldCaret.textContent = oldOpen ? "▾" : "▸";
  }

  function esc(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    }[c]));
  }
  // バー幅は CSSOM(.style) で適用する。CSPの style-src がインライン style 属性を
  // ブロックするため、HTML内 style="width:X%" は効かない（バーが常に満タンになる）。
  function applyBarWidths(root) {
    (root || document).querySelectorAll("span[data-w]").forEach((el) => {
      el.style.width = (el.getAttribute("data-w") || 0) + "%";
    });
  }
  function timeStr(ms) {
    try { return new Date(ms).toLocaleString(); } catch (e) { return ""; }
  }
  function relTime(ms) {
    const diff = Date.now() - ms;
    const m = Math.floor(diff / 60000);
    if (m < 1) return "たった今";
    if (m < 60) return m + "分前";
    const h = Math.floor(m / 60);
    if (h < 24) return h + "時間前";
    const d = Math.floor(h / 24);
    if (d < 30) return d + "日前";
    return Math.floor(d / 30) + "ヶ月前";
  }
  function fmtTokens(n) {
    if (n >= 1e6) return (n / 1e6).toFixed(1) + "M";
    if (n >= 1e3) return (n / 1e3).toFixed(0) + "k";
    return String(n);
  }
  function fmtDur(ms) {
    const s = Math.round(ms / 1000);
    if (s < 60) return s + "s";
    const m = Math.floor(s / 60);
    return m + "m" + (s % 60) + "s";
  }
  // 状態 → 表示クラス/ラベル
  function statusMeta(st) {
    switch (st) {
      case "running": return { cls: "running", label: "実行中" };
      case "completed": return { cls: "done", label: "完了" };
      case "failed": return { cls: "failed", label: "失敗" };
      case "killed": return { cls: "killed", label: "中断" };
      default: return { cls: "empty", label: "不明" };
    }
  }

  // ---- 実行中: 縦カード ----
  function renderRunning(items) {
    runningList.innerHTML = "";
    if (items.length === 0) {
      const d = document.createElement("div");
      d.className = "empty-msg";
      d.textContent = "実行中のワークフローはありません。";
      runningList.appendChild(d);
      return;
    }
    for (const wf of items) {
      const card = document.createElement("div");
      card.className = "wf running";
      card.innerHTML =
        `<div class="wf-head">` +
        `<span class="dot running"></span>` +
        `<span class="wf-name" title="${esc(wf.name)}">${esc(wf.name)}</span>` +
        `<span class="run-prog" title="完了/起動エージェント">${wf.finished}/${wf.total}</span>` +
        `<span class="run-time">${esc(relTime(wf.timeMs))}</span>` +
        `</div>` +
        `<div class="wf-sub2"><span class="wf-proj" title="${esc(wf.projectDir)}">${esc(wf.projectDir)}</span>` +
        (wf.summary ? `<span class="wf-sum-inline" title="${esc(wf.summary)}">${esc(wf.summary)}</span>` : "") +
        `</div>` +
        `<div class="bar"><span data-w="${wf.percent}"></span></div>` +
        `<div class="meta"><span>${wf.finished}/${wf.total} agents (${wf.percent}%)</span>` +
        `<span>${fmtTokens(wf.totalTokens)} tok</span></div>`;
      runningList.appendChild(card);
    }
    applyBarWidths(runningList);
  }

  // ---- 完了: 名前付き四角タイル ----
  function makeTile(wf) {
    const sm = statusMeta(wf.status);
    const tile = document.createElement("button");
    tile.className = "tile " + sm.cls + (wf.id === selectedId ? " selected" : "");
    tile.title = wf.name + "  (" + sm.label + " / " + wf.projectDir + ")";
    tile.innerHTML =
      `<span class="tile-top"><span class="dot ${sm.cls}"></span>` +
      `<span class="tile-name">${esc(wf.name)}</span></span>` +
      `<span class="tile-sub">${esc(relTime(wf.timeMs))}</span>`;
    tile.addEventListener("click", () => selectTile(wf.id));
    return tile;
  }

  function renderTiles(items) {
    allDone = items;
    if (selectedId && !items.some((w) => w.id === selectedId)) {
      selectedId = null;
      saveState();
    }
    const recentItems = items.slice(0, RECENT_N);
    const oldItems = items.slice(RECENT_N);

    recent.innerHTML = "";
    recentCount.textContent = items.length;
    for (const wf of recentItems) recent.appendChild(makeTile(wf));
    if (recentItems.length === 0) {
      const d = document.createElement("div");
      d.className = "empty-msg";
      d.textContent = "完了したワークフローはありません。";
      recent.appendChild(d);
    }

    oldList.innerHTML = "";
    oldCount.textContent = oldItems.length;
    oldWrap.style.display = oldItems.length === 0 ? "none" : "block";
    for (const wf of oldItems) oldList.appendChild(makeTile(wf));

    renderDetail();
  }

  function selectTile(id) {
    selectedId = selectedId === id ? null : id;
    saveState();
    renderTiles(allDone);
  }

  function renderDetail() {
    if (!selectedId) {
      detail.style.display = "none";
      detail.innerHTML = "";
      return;
    }
    const wf = allDone.find((w) => w.id === selectedId);
    if (!wf) { detail.style.display = "none"; return; }
    const sm = statusMeta(wf.status);
    let rows =
      `<div class="detail-row"><span>プロジェクト</span><b>${esc(wf.projectDir)}</b></div>` +
      `<div class="detail-row"><span>状態</span><b class="st-${sm.cls}">${sm.label}</b></div>` +
      `<div class="detail-row"><span>エージェント</span><b>${wf.finished}/${wf.total} (${wf.percent}%)</b></div>` +
      `<div class="detail-row"><span>トークン</span><b>${fmtTokens(wf.totalTokens)}</b></div>` +
      `<div class="detail-row"><span>ツール呼出</span><b>${wf.totalToolCalls}</b></div>` +
      (wf.durationMs ? `<div class="detail-row"><span>所要</span><b>${fmtDur(wf.durationMs)}</b></div>` : "") +
      (wf.model ? `<div class="detail-row"><span>モデル</span><b>${esc(wf.model)}</b></div>` : "") +
      `<div class="detail-row"><span>時刻</span><b>${esc(timeStr(wf.timeMs))}</b></div>`;
    let phases = "";
    if (wf.phases && wf.phases.length) {
      phases =
        `<div class="detail-phases">フェーズ: ` +
        wf.phases.map((p) => `<span class="phase-chip">${esc(p.title)}</span>`).join("") +
        `</div>`;
    }
    detail.style.display = "block";
    detail.innerHTML =
      `<div class="detail-head"><span class="dot ${sm.cls}"></span>` +
      `<span class="wf-name">${esc(wf.name)}</span>` +
      `<span class="wf-id-mini">${esc(wf.id)}</span></div>` +
      (wf.summary ? `<div class="detail-sum">${esc(wf.summary)}</div>` : "") +
      rows + phases;
  }

  // ---- 使用量 ----
  function shortModel(m) {
    return String(m)
      .replace(/^claude-/, "")
      .replace(/-\d{8}$/, "")
      .replace(/\[1m\]$/, "");
  }
  function fmtDuration(hours) {
    if (!isFinite(hours)) return "—";
    if (hours < 1 / 60) return "まもなく";
    if (hours < 1) return Math.round(hours * 60) + "分";
    if (hours < 48) {
      const h = Math.floor(hours);
      const m = Math.round((hours - h) * 60);
      return h + "時間" + (m ? m + "分" : "");
    }
    return Math.floor(hours / 24) + "日";
  }

  // 上限ゲージ + 「このペースで到達まで」予測（ローリング窓の定常状態モデル）
  function gauge(used, limit, windowHours, rate, isAuto) {
    if (!limit || limit <= 0) {
      return `<div class="usage-sub">上限の推定材料がまだありません（使うほど自動で精度UP）</div>`;
    }
    const basis = isAuto
      ? `<span class="limit-basis" title="過去ログの実績ピークから自動推定。較正ボタンで上書き可">自動</span>`
      : `<span class="limit-basis calibrated" title="較正済み(/usageの%から)">較正済</span>`;
    const pct = Math.min(100, Math.round((used / limit) * 100));
    const over = used >= limit;
    const cls = pct >= 90 ? "danger" : pct >= 70 ? "warn" : "ok";

    // 予測: このレートを維持した場合、ローリング窓は rate×windowHours で頭打ち。
    let proj;
    if (over) {
      proj = `<span class="proj danger">上限到達中</span>`;
    } else if (!rate || rate <= 0) {
      proj = `<span class="proj">直近の消費なし（このペースなら上限に達しない）</span>`;
    } else {
      const steady = rate * windowHours; // 定常状態での窓充填量
      if (steady <= limit) {
        proj =
          `<span class="proj ok">現ペース維持なら上限内` +
          `（約${fmtTokens(Math.round(steady))}で頭打ち / 上限の${Math.round((steady / limit) * 100)}%）</span>`;
      } else {
        // 上限を超えるペース → 現在値から線形近似で到達時間
        const hoursLeft = (limit - used) / rate;
        proj = `<span class="proj danger">このペースで約${fmtDuration(hoursLeft)}後に上限</span>`;
      }
    }
    return (
      `<div class="bar gauge ${cls}"><span data-w="${pct}"></span></div>` +
      `<div class="gauge-row"><span>${fmtTokens(used)} / ~${fmtTokens(limit)} ${basis}</span><span>${pct}%</span></div>` +
      `<div class="proj-row">${proj}</div>`
    );
  }

  function fmtCost(c) {
    if (c == null) return "";
    if (c >= 100) return "$" + c.toFixed(0);
    if (c >= 1) return "$" + c.toFixed(2);
    return "$" + c.toFixed(3);
  }

  function fmtYen(n) {
    return "¥" + Math.round(n).toLocaleString("ja-JP");
  }

  // 費用対効果ゲージ: 月間API換算 ÷ プラン月額。
  // break-even(100%)まで=進捗。超えたら満タン金色(お得感)＋倍率。
  function roiGauge(apiCost, planUsd, usdJpy, taxIncl) {
    if (apiCost == null || !planUsd || planUsd <= 0) return "";
    const taxNote = taxIncl ? "税込" : "";
    const ratio = apiCost / planUsd;
    const overBreakeven = ratio >= 1;
    const xstr = ratio >= 10 ? Math.round(ratio) : ratio.toFixed(1);
    const label = overBreakeven
      ? `費用対効果 <b>×${xstr}</b> <span class="cost-note">緑=支払い相当 / 青=超過分</span>`
      : `費用対効果 <b>${Math.round(ratio * 100)}%</b> <span class="cost-note">元取れまで</span>`;
    // バー: 0〜100%(緑) + 超過分(別色)。超過時は緑=支払い相当(1/比率), 残り=超過。
    let barHtml;
    if (overBreakeven) {
      const green = Math.max(6, Math.round((1 / ratio) * 100)); // 支払い相当の割合(最低6%可視)
      const over = 100 - green;
      barHtml =
        `<div class="bar split">` +
        `<span class="seg ok" data-w="${green}"></span>` +
        `<span class="seg over" data-w="${over}"></span>` +
        `</div>`;
    } else {
      barHtml = `<div class="bar gauge ok"><span data-w="${Math.round(ratio * 100)}"></span></div>`;
    }
    // 実質支払い（プラン月額）を円換算
    const payLine = usdJpy
      ? `<div class="roi-pay">実質支払い $${planUsd} ≈ ${fmtYen(planUsd * usdJpy)}/月　<span class="cost-note">${taxNote ? taxNote + "・" : ""}1$≈¥${usdJpy.toFixed(1)}</span></div>`
      : `<div class="roi-pay">実質支払い $${planUsd}/月　<span class="cost-note">${taxNote ? taxNote + "・" : ""}為替取得中…</span></div>`;
    return (
      `<div class="roi">` +
      barHtml +
      `<div class="gauge-row"><span>${label}（API $${apiCost >= 100 ? Math.round(apiCost) : apiCost.toFixed(1)} / プラン $${planUsd}）</span></div>` +
      payLine +
      `</div>`
    );
  }

  function bucketBlock(title, b, opts) {
    if (!b) return "";
    opts = opts || {};
    const models = Object.entries(b.byModel || {})
      .sort((a, c) => c[1] - a[1])
      .map(([m, v]) => `${esc(shortModel(m))} ${fmtTokens(v)}`)
      .join(" · ");
    const costLine =
      opts.cost != null
        ? `<div class="usage-cost">${fmtCost(opts.cost)} <span class="cost-note">API換算の目安</span></div>`
        : "";
    return (
      `<div class="usage-card">` +
      `<div class="usage-head"><span>${esc(title)}</span><b title="実効トークン(cache読込を除く in+out+cache作)">${fmtTokens(b.effective)}</b></div>` +
      (opts.sub ? `<div class="usage-sub">${esc(opts.sub)}</div>` : "") +
      costLine +
      (opts.extra || "") +
      (opts.gauge || "") +
      `<div class="usage-break">` +
      `<span>in ${fmtTokens(b.input)}</span>` +
      `<span>out ${fmtTokens(b.output)}</span>` +
      `<span>cache作 ${fmtTokens(b.cacheWrite)}</span>` +
      `<span>cache読 ${fmtTokens(b.cacheRead)}</span>` +
      `</div>` +
      (models ? `<div class="usage-models">${models}</div>` : "") +
      `</div>`
    );
  }

  // 超簡易: ゲージ + MAX / 使用率 / 現ペース使用率 を1行で
  function ultraLine(label, used, limit, windowHours, rate) {
    const usedPct = limit > 0 ? Math.round((used / limit) * 100) : null;
    const steady = rate * windowHours;
    const nowPct = limit > 0 ? Math.round((steady / limit) * 100) : null;
    const cls = usedPct == null ? "" : usedPct >= 90 ? "danger" : usedPct >= 70 ? "warn" : "ok";
    const barPct = usedPct == null ? 0 : Math.min(100, usedPct);
    const gaugeBar =
      `<div class="bar gauge ${cls} mini"><span data-w="${barPct}"></span></div>`;
    return (
      `<div class="ultra-row">` +
      `<div class="ultra-line ${cls}">` +
      `<span class="ul-label">${esc(label)}</span>` +
      `<span class="ul-pct">${usedPct == null ? "—" : usedPct + "%"}</span>` +
      `<span class="ul-now">現${nowPct == null ? "—" : nowPct + "%"}</span>` +
      `<span class="ul-max">MAX ${limit > 0 ? fmtTokens(limit) : "未設定"}</span>` +
      `</div>` +
      gaugeBar +
      `</div>`
    );
  }

  // 較正済みリセット時刻を周期で繰り上げて「あと何分」を返す。未設定はnull。
  function resetCountdown(resetAt, periodHours) {
    if (!resetAt || resetAt <= 0) return null;
    const period = periodHours * 3600 * 1000;
    let next = resetAt;
    const now = Date.now();
    while (next <= now) next += period;
    return next - now;
  }

  // 5h窓のリセットまでの残り（較正済 or 推定）
  function reset5hRemaining(u, resets) {
    const cal = resetCountdown(resets.reset5hAt, 5);
    if (cal != null) return { ms: cal, calibrated: true };
    if (u.oldestInWindowMs) {
      const left = u.oldestInWindowMs + 5 * 3600 * 1000 - Date.now();
      if (left > 0) return { ms: left, calibrated: false };
    }
    return null;
  }
  // リセットまでの残り時間バー（5h周期の経過割合。左→右に伸び、満タンでリセット）
  function resetBarHtml(r) {
    if (!r) return "";
    const total = 5 * 3600 * 1000;
    const elapsed = Math.max(0, Math.min(100, Math.round(((total - r.ms) / total) * 100)));
    return (
      `<div class="bar reset-bar"><span data-w="${elapsed}"></span></div>` +
      `<div class="gauge-row"><span>5hリセットまで 約${fmtDuration(r.ms / 3600000)}</span>` +
      `<span>${r.calibrated ? "較正" : "推定"}</span></div>`
    );
  }

  function renderUsage(u, limits, cost, resets, monthly) {
    lastUsage = u; lastLimits = limits; lastCost = cost; lastResets = resets;
    if (monthly !== undefined) lastMonthly = monthly;
    if (!u) { usageBody.innerHTML = `<div class="empty-msg">集計中…</div>`; return; }
    limits = limits || {};
    cost = cost || {};
    resets = resets || {};
    const rate = u.ratePerHour || 0;

    if (viewMode === "ultra") {
      const cx = u.context && u.context.tokens > 0
        ? `<div class="ultra-rate">文脈 ${fmtTokens(u.context.tokens)} / ${fmtTokens(lastContextMax)} (${Math.min(100, Math.round(u.context.tokens / lastContextMax * 100))}%)</div>`
        : "";
      usageBody.innerHTML =
        `<div class="ultra-rate">レート ${fmtTokens(rate)}/時（実効）</div>` +
        cx +
        ultraLine("5h", u.window5h.effective, limits.limit5h, 5, rate) +
        resetBarHtml(reset5hRemaining(u, resets)) +
        ultraLine("週", u.weekly.effective, limits.limitWeekly, 7 * 24, rate);
      applyBarWidths(usageBody);
      return;
    }

    const rateLine = `<div class="rate-line" title="cache読込を除く実効トークン">消費レート: <b>${fmtTokens(rate)}/時</b>（直近1h・実効）</div>`;

    // 現在のコンテキスト使用量（最新メッセージの文脈サイズ）
    let ctxBlock = "";
    if (u.context && u.context.tokens > 0) {
      const max = lastContextMax || 1000000;
      const pct = Math.min(100, Math.round((u.context.tokens / max) * 100));
      const cls = pct >= 90 ? "danger" : pct >= 70 ? "warn" : "ok";
      ctxBlock =
        `<div class="ctx-block" title="現在の会話の文脈サイズ(input+cache)。満杯に近いと自動圧縮される">` +
        `<div class="bar gauge ${cls}"><span data-w="${pct}"></span></div>` +
        `<div class="gauge-row"><span>コンテキスト ${fmtTokens(u.context.tokens)} / ${fmtTokens(max)}</span><span>${pct}%</span></div>` +
        `</div>`;
    }

    // 今日 + プロジェクト別（通常表示のみ）
    let todayBlock = "";
    if (viewMode === "full" && u.today) {
      const projs = Object.entries(u.byProject || {})
        .sort((a, b) => b[1] - a[1])
        .slice(0, 4)
        .map(([p, v]) => `<div class="proj-row2"><span>${esc(baseName(p))}</span><b>${fmtTokens(v)}</b></div>`)
        .join("");
      todayBlock =
        `<div class="usage-card">` +
        `<div class="usage-head"><span>今日</span><b>${fmtTokens(u.today.effective)}</b></div>` +
        `<div class="usage-sub">本日の実効トークン</div>` +
        (projs ? `<div class="proj-break"><div class="proj-break-h">プロジェクト別(週間)</div>${projs}</div>` : "") +
        `</div>`;
    }

    usageBody.innerHTML =
      rateLine +
      ctxBlock +
      bucketBlock("5時間窓", u.window5h, {
        extra: resetBarHtml(reset5hRemaining(u, resets)),
        cost: cost.window5h,
        gauge: gauge(u.window5h.effective, limits.limit5h, 5, rate, limits.auto5h),
      }) +
      bucketBlock("週間 (直近7日)", u.weekly, {
        sub: (function () {
          const w = resetCountdown(resets.resetWeeklyAt, 7 * 24);
          if (w != null) return "リセットまで 約" + fmtDuration(w / 3600000) + "（較正済）";
          if (u.oldestWeeklyMs) {
            const left = u.oldestWeeklyMs + 7 * 24 * 3600 * 1000 - Date.now();
            if (left > 0) return "最古分のリセットまで 約" + fmtDuration(left / 3600000) + "（推定）";
          }
          return "";
        })(),
        cost: cost.weekly,
        gauge: gauge(u.weekly.effective, limits.limitWeekly, 7 * 24, rate, limits.autoWeekly),
      }) +
      // 月間は通常(full)表示のときだけ。上限ゲージ無しの参考値 + 元取れゲージ
      (viewMode === "full" && lastMonthly
        ? bucketBlock("月間 (直近30日・参考)", lastMonthly, {
            sub: "上限なし。使用量とAPI換算の参考値",
            cost: cost.monthly,
            extra: roiGauge(cost.monthly, lastPlanUsd, lastUsdJpy, lastPlanTaxIncl),
          })
        : "") +
      todayBlock;
    applyBarWidths(usageBody);
  }

  // ---- バックグラウンドタスク（生存=最終出力の新しさ） ----
  let lastBgTasks = [];
  function fmtAge(ms) {
    const s = Math.floor(ms / 1000);
    if (s < 60) return s + "秒前";
    const m = Math.floor(s / 60);
    if (m < 60) return m + "分" + (s % 60) + "秒前";
    return Math.floor(m / 60) + "時間前";
  }
  function renderBg(tasks) {
    if (tasks) lastBgTasks = tasks;
    const list = lastBgTasks || [];
    bgCount.textContent = list.length;
    bgList.innerHTML = "";
    if (list.length === 0) {
      bgList.innerHTML = `<div class="empty-msg">稼働中のバックグラウンド処理なし</div>`;
      return;
    }
    const now = Date.now();
    for (const t of list) {
      const age = now - t.mtimeMs;
      // 15秒以内=動作中(緑) / 60秒以内=最近(黄) / それ以上=停滞?(赤)
      const state = age < 15000 ? "live" : age < 60000 ? "recent" : "stall";
      const row = document.createElement("div");
      row.className = "bg-item";
      row.title = t.id + " / " + t.project;
      let body = "";
      if (t.first) body += `<div class="bg-preview first" title="何のタスクか(最初の出力)">${esc(t.first)}</div>`;
      if (t.last && t.last !== t.first)
        body += `<div class="bg-preview last" title="現在の出力(最後の行)">↳ ${esc(t.last)}</div>`;
      row.innerHTML =
        `<div class="bg-head">` +
        `<span class="bg-dot ${state}"></span>` +
        `<span class="bg-id">${esc(t.id.slice(0, 8))}</span>` +
        `<span class="bg-age ${state}">${esc(fmtAge(age))}</span>` +
        `<span class="bg-size">${fmtTokens(t.size)}B</span>` +
        `</div>` +
        body;
      bgList.appendChild(row);
    }
  }
  // 出力が来なくても経過時間を刻む（停滞が一目で分かる）
  setInterval(() => { if (lastBgTasks.length) renderBg(); }, 2000);

  // ---- MCP ----
  function renderMcp(mcp) {
    mcpList.innerHTML = "";
    if (!mcp || !mcp.servers || mcp.servers.length === 0) {
      mcpCount.textContent = "0";
      mcpList.innerHTML = `<div class="empty-msg">MCPサーバー設定なし</div>`;
      return;
    }
    mcpCount.textContent = mcp.servers.length;
    for (const s of mcp.servers) {
      const row = document.createElement("div");
      row.className = "mcp-item" + (s.needsAuth ? " needs-auth" : "");
      row.title = s.transport + " · " + s.target;
      row.innerHTML =
        `<span class="mcp-dot ${s.needsAuth ? "auth" : "ok"}">${s.needsAuth ? "○" : "●"}</span>` +
        `<span class="mcp-name">${esc(s.name)}</span>` +
        (s.needsAuth ? `<span class="mcp-tag">要認証</span>` : `<span class="mcp-tp">${esc(s.transport)}</span>`);
      mcpList.appendChild(row);
    }
  }

  // ---- 最近のプロジェクト ----
  function renderProjects(list) {
    projList.innerHTML = "";
    if (!list || list.length === 0) {
      projList.innerHTML = `<div class="empty-msg">記録なし</div>`;
      return;
    }
    for (const p of list) {
      const row = document.createElement("button");
      row.className = "proj-item";
      row.title = p.cwdPath + "（クリックで新規ウィンドウで開く）";
      row.innerHTML =
        `<span class="proj-name">${esc(p.name)}</span>` +
        `<span class="proj-time">${esc(relTime(p.lastMs))}</span>`;
      row.addEventListener("click", () => {
        if (p.cwdPath) vscode.postMessage({ type: "openProject", path: p.cwdPath });
      });
      projList.appendChild(row);
    }
  }

  // ---- TODO ----
  function baseName(p) {
    if (!p) return "(プロジェクト未設定)";
    const s = String(p).replace(/[\\/]+$/, "");
    const i = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
    return i >= 0 ? s.slice(i + 1) : s;
  }
  const PRI_ORDER = ["none", "low", "med", "high"];
  const PRI_LABEL = { none: "—", low: "低", med: "中", high: "高" };
  // プロジェクトパスの表記ゆれ(大文字小文字/スラッシュ)を吸収してグループ統合
  function projKey(p) {
    return String(p || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  }

  function todoRow(t) {
    const expanded = !!expandedTodos[t.id];
    const item = document.createElement("div");
    item.className = "todo-item" + (t.done ? " done" : "");
    const grip =
      sortMode === "manual"
        ? `<span class="todo-grip" title="ドラッグで並べ替え">⠿</span>`
        : "";
    item.innerHTML =
      grip +
      `<button class="todo-check" title="完了切替">${t.done ? "☑" : "☐"}</button>` +
      `<button class="todo-caret" title="詳細">${expanded ? "▾" : "▸"}</button>` +
      `<span class="todo-title">${esc(t.title)}</span>` +
      `<span class="todo-pri pri-${t.priority}" title="優先度(クリックで変更)">${PRI_LABEL[t.priority]}</span>` +
      (t.due ? `<span class="todo-due">${esc(t.due)}</span>` : "");
    item.querySelector(".todo-check").addEventListener("click", () =>
      vscode.postMessage({ type: "todoSet", id: t.id, patch: { done: !t.done } })
    );
    item.querySelector(".todo-caret").addEventListener("click", () => {
      expandedTodos[t.id] = !expanded;
      saveState();
      renderTodos(lastTodos, lastCurrentProject);
    });
    item.querySelector(".todo-pri").addEventListener("click", () => {
      const next = PRI_ORDER[(PRI_ORDER.indexOf(t.priority) + 1) % PRI_ORDER.length];
      vscode.postMessage({ type: "todoSet", id: t.id, patch: { priority: next } });
    });
    item.querySelector(".todo-title").addEventListener("click", () => {
      expandedTodos[t.id] = !expanded;
      saveState();
      renderTodos(lastTodos, lastCurrentProject);
    });

    // 行全体をドラッグ可能に（手動モード時）。詳細パネルのテキスト編集を妨げないよう
    // wrap ではなく item(行)に付ける。
    if (sortMode === "manual") {
      item.draggable = true;
      item.classList.add("draggable");
      item.addEventListener("dragstart", (e) => {
        dragKind = "todo";
        draggedTodoId = t.id;
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", t.id);
        item.classList.add("dragging");
      });
      item.addEventListener("dragend", () => {
        dragKind = null;
        draggedTodoId = null;
        item.classList.remove("dragging");
      });
    }

    const wrap = document.createElement("div");
    wrap.className = "todo-row-wrap";
    wrap.dataset.id = t.id;
    wrap.appendChild(item);
    if (expanded) wrap.appendChild(todoDetail(t));
    return wrap;
  }

  function sortItems(items) {
    const rank = { high: 3, med: 2, low: 1, none: 0 };
    const arr = items.slice();
    switch (sortMode) {
      case "priority":
        return arr.sort((a, b) => rank[b.priority] - rank[a.priority] || a.order - b.order);
      case "due":
        return arr.sort((a, b) => {
          if (!a.due && !b.due) return a.order - b.order;
          if (!a.due) return 1;
          if (!b.due) return -1;
          return a.due.localeCompare(b.due);
        });
      case "created":
        return arr.sort((a, b) => a.createdMs - b.createdMs);
      default:
        return arr.sort((a, b) => a.order - b.order); // 手動
    }
  }

  function todoDetail(t) {
    const d = document.createElement("div");
    d.className = "todo-detail";
    d.innerHTML =
      `<input class="td-title" type="text" value="${esc(t.title)}" placeholder="タイトル" />` +
      `<textarea class="td-note" rows="2" placeholder="詳細メモ">${esc(t.detail)}</textarea>` +
      `<div class="td-row">` +
      `<label>優先度 <select class="td-pri">` +
      PRI_ORDER.map((p) => `<option value="${p}"${p === t.priority ? " selected" : ""}>${PRI_LABEL[p]}</option>`).join("") +
      `</select></label>` +
      `<label>期限 <input class="td-due" type="date" value="${t.due ? esc(t.due) : ""}" /></label>` +
      `</div>` +
      `<div class="td-actions">` +
      `<button class="td-up" title="上へ">↑</button>` +
      `<button class="td-down" title="下へ">↓</button>` +
      `<button class="td-del" title="削除">削除</button>` +
      `</div>`;
    const send = (patch) => vscode.postMessage({ type: "todoSet", id: t.id, patch });
    d.querySelector(".td-title").addEventListener("change", (e) => send({ title: e.target.value }));
    d.querySelector(".td-note").addEventListener("change", (e) => send({ detail: e.target.value }));
    d.querySelector(".td-pri").addEventListener("change", (e) => send({ priority: e.target.value }));
    d.querySelector(".td-due").addEventListener("change", (e) => send({ due: e.target.value || null }));
    d.querySelector(".td-up").addEventListener("click", () => vscode.postMessage({ type: "todoMove", id: t.id, dir: -1 }));
    d.querySelector(".td-down").addEventListener("click", () => vscode.postMessage({ type: "todoMove", id: t.id, dir: 1 }));
    d.querySelector(".td-del").addEventListener("click", () => vscode.postMessage({ type: "todoDelete", id: t.id }));
    return d;
  }

  // TODOカードのD&D（手動モード時）。グループ本体に委譲して受ける。
  function attachTodoDnd(body, key, projPath) {
    body.addEventListener("dragover", (e) => {
      if (dragKind === "todo") e.preventDefault();
    });
    body.addEventListener("drop", (e) => {
      if (dragKind !== "todo" || !draggedTodoId) return;
      e.preventDefault();
      e.stopPropagation();
      // 対象グループの未完了(アクティブ)だけを並べ替え対象にする
      let ids = lastTodos
        .filter((t) => projKey(t.project) === key && !t.done)
        .sort((a, b) => a.order - b.order)
        .map((t) => t.id)
        .filter((id) => id !== draggedTodoId);
      const overWrap = e.target.closest(".todo-row-wrap");
      let at = ids.length;
      if (overWrap && overWrap.dataset.id) {
        const idx = ids.indexOf(overWrap.dataset.id);
        const r = overWrap.getBoundingClientRect();
        const after = e.clientY > r.top + r.height / 2;
        at = idx < 0 ? ids.length : after ? idx + 1 : idx;
      }
      ids.splice(at, 0, draggedTodoId);
      vscode.postMessage({ type: "todoReorder", project: projPath, orderedIds: ids });
    });
  }

  function renderTodos(todos, currentProject) {
    lastTodos = todos || [];
    lastCurrentProject = currentProject || "";
    if (todoEditing) return; // 編集中はDOMを保持
    todoCount.textContent = lastTodos.length;
    todoGroups.innerHTML = "";

    // プロジェクトごとにグルーピング（パス正規化キーで統合、表示は代表の原文）
    const curKey = projKey(currentProject);
    const groups = {}; // key -> {label, items}
    for (const t of lastTodos) {
      const k = projKey(t.project);
      if (!groups[k]) groups[k] = { label: t.project, items: [] };
      groups[k].items.push(t);
    }
    // 現プロジェクトは空でも表示（追加先として）
    if (currentProject && !groups[curKey]) groups[curKey] = { label: currentProject, items: [] };

    const keys = Object.keys(groups).sort((a, b) => {
      if (a === curKey) return -1;
      if (b === curKey) return 1;
      return baseName(groups[a].label).localeCompare(baseName(groups[b].label));
    });

    if (keys.length === 0) {
      todoGroups.innerHTML = `<div class="empty-msg">TODOなし。上の入力から追加。</div>`;
      return;
    }

    for (const key of keys) {
      const proj = groups[key].label;
      const items = sortItems(groups[key].items);
      const open = !collapsedGroups[key];
      const remain = items.filter((t) => !t.done).length;
      const isCurrent = key === curKey;

      const group = document.createElement("div");
      group.className = "todo-group";
      const head = document.createElement("button");
      head.className = "todo-group-head";
      head.innerHTML =
        `<span class="caret">${open ? "▾" : "▸"}</span>` +
        `<span class="tg-name" title="${esc(proj)}">${esc(baseName(proj))}${isCurrent ? " ●" : ""}</span>` +
        `<span class="tg-count">${remain}/${items.length}</span>`;
      head.addEventListener("click", () => {
        collapsedGroups[key] = open; // open中ならtrue(畳む)
        saveState();
        renderTodos(lastTodos, lastCurrentProject);
      });
      group.appendChild(head);

      if (open) {
        const active = items.filter((t) => !t.done);
        const archived = items.filter((t) => t.done);

        const body = document.createElement("div");
        body.className = "todo-group-body";
        body.dataset.projkey = key;
        body.dataset.projpath = proj;
        for (const t of active) body.appendChild(todoRow(t));
        if (sortMode === "manual") attachTodoDnd(body, key, proj);
        group.appendChild(body);

        if (archived.length) {
          const aOpen = !!archiveOpen[key];
          const aHead = document.createElement("button");
          aHead.className = "archive-head";
          aHead.innerHTML =
            `<span class="caret">${aOpen ? "▾" : "▸"}</span>` +
            `<span>アーカイブ(完了)</span><span class="tg-count">${archived.length}</span>`;
          aHead.addEventListener("click", () => {
            archiveOpen[key] = !aOpen;
            saveState();
            renderTodos(lastTodos, lastCurrentProject);
          });
          group.appendChild(aHead);
          if (aOpen) {
            const abody = document.createElement("div");
            abody.className = "todo-group-body archive-body";
            for (const t of archived) abody.appendChild(todoRow(t));
            group.appendChild(abody);
          }
        }
      }
      todoGroups.appendChild(group);
    }
  }

  function render(workflows) {
    const running = workflows.filter((w) => w.status === "running");
    const done = workflows.filter((w) => w.status !== "running");
    renderRunning(running);
    renderTiles(done);
    applyOldOpen();
  }

  window.addEventListener("message", (event) => {
    const msg = event.data;
    if (msg.type === "data") {
      const { workflows, usage, mcp, cost, monthly, planMonthlyUsd, planTaxIncluded, usdJpy, contextMax, recentProjects, todos, currentProject, plan, bgTasks, limits, resets, error, generatedAt } = msg.payload;
      lastContextMax = contextMax || 1000000;
      renderBg(bgTasks || []);
      const planEl = document.getElementById("plan-badge");
      if (planEl) planEl.textContent = plan && plan.name ? plan.name : "";
      lastPlanUsd = planMonthlyUsd || 0;
      lastPlanTaxIncl = !!planTaxIncluded;
      lastMonthlyCost = cost ? cost.monthly : null;
      lastUsdJpy = usdJpy || null;
      renderUsage(usage, limits, cost, resets, monthly);
      renderMcp(mcp);
      renderProjects(recentProjects);
      renderTodos(todos, currentProject);
      render(workflows || []);
      const t = new Date(generatedAt).toLocaleTimeString();
      const running = (workflows || []).filter((w) => w.status === "running").length;
      statusEl.textContent = error
        ? "エラー: " + error
        : "更新 " + t + " ・ 実行中 " + running + " / 全 " + (workflows ? workflows.length : 0);
    }
  });

  applySectionOrder();
  applyOldOpen();
  applyViewMode();
  applySections();
  vscode.postMessage({ type: "refresh" });
})();
