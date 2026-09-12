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
  let lastPlanName = "";
  let lastAgents = [];
  let selectedAgentId = prev.selectedAgentId || null;
  let quotaUltra = !!prev.quotaUltra; // 使い倒し度の超簡易表示
  let allDone = []; // 完了系（running以外）の全配列
  let collapsedGroups = prev.collapsedGroups || {}; // TODOグループの畳み状態(project→true)
  let archiveOpen = prev.archiveOpen || {}; // アーカイブ(完了)の展開状態(projkey→true)
  let expandedTodos = prev.expandedTodos || {}; // TODO詳細の展開状態(id→true)
  let collapsedSections = prev.collapsedSections || {}; // セクション畳み状態(secId→true)
  let sectionOrder = prev.sectionOrder || null; // セクション並び順(id配列)
  let sortMode = prev.sortMode || "manual"; // TODOの並び基準
  let todoView = prev.todoView || null; // "byProject" | "flat"（nullなら初回payloadの既定を採用）
  let dragKind = null, draggedSecId = null, draggedTodoId = null; // D&D状態
  let todoEditing = false; // TODO入力にフォーカス中は再描画を抑止
  let lastTodos = [], lastCurrentProject = "", lastTodoFlatIds = [];

  const refreshBtn = document.getElementById("refresh");
  if (refreshBtn) {
    refreshBtn.addEventListener("click", () => vscode.postMessage({ type: "refresh" }));
  }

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
  const mcpProbeBtn = document.getElementById("mcp-probe");
  if (mcpProbeBtn) {
    mcpProbeBtn.addEventListener("click", () => {
      vscode.postMessage({ type: "probeMcp" });
    });
  }
  const oauthEnableBtn = document.getElementById("oauth-enable");
  if (oauthEnableBtn) {
    oauthEnableBtn.addEventListener("click", () => {
      vscode.postMessage({ type: "enableOAuthUsage" });
    });
  }
  const realBtn = document.getElementById("usage-real");
  if (realBtn) {
    realBtn.addEventListener("click", () => vscode.postMessage({ type: "toggleOAuthUsage" }));
  }
  document.querySelectorAll(".qrange").forEach((b) => {
    b.addEventListener("click", () => vscode.postMessage({ type: "setQuotaRange", range: b.dataset.range }));
  });
  const codexBtn = document.getElementById("codex-toggle");
  if (codexBtn) {
    codexBtn.addEventListener("click", () => vscode.postMessage({ type: "toggleCodex" }));
  }
  const quotaUltraBtn = document.getElementById("quota-ultra");
  if (quotaUltraBtn) {
    quotaUltraBtn.addEventListener("click", () => {
      quotaUltra = !quotaUltra;
      save();
      // 再描画は最後に受け取ったデータで行う（サーバー往復を挟まない）
      renderQuota(lastQuota, lastCodex, lastTiers);
    });
  }
  const codexAddBtn = document.getElementById("codex-add");
  if (codexAddBtn) {
    codexAddBtn.addEventListener("click", () => vscode.postMessage({ type: "toggleCodex" }));
  }
  const mcpIntervalInput = document.getElementById("mcp-interval");
  if (mcpIntervalInput) {
    // change(確定=Enter/blur)時に保存。入力途中の毎キーでは送らない。
    const commit = () => {
      let v = parseInt(mcpIntervalInput.value, 10);
      if (!isFinite(v) || v < 0) v = 0;
      mcpIntervalInput.value = String(v);
      vscode.postMessage({ type: "setMcpInterval", value: v });
    };
    mcpIntervalInput.addEventListener("change", commit);
    mcpIntervalInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { commit(); mcpIntervalInput.blur(); }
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
    vscode.setState({ oldOpen, selectedId, selectedAgentId, quotaUltra, viewMode, collapsedGroups, archiveOpen, expandedTodos, collapsedSections, sectionOrder, sortMode, todoView });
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
  // 表示トグル（プロジェクト別 / 横断）
  function applyViewToggle() {
    document.querySelectorAll(".todo-view-toggle .seg-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.view === todoView);
    });
  }
  document.querySelectorAll(".todo-view-toggle .seg-btn").forEach((b) => {
    b.addEventListener("click", () => {
      todoView = b.dataset.view;
      saveState();
      applyViewToggle();
      renderTodos(lastTodos, lastCurrentProject);
    });
  });
  // 相談ボタン（自動 / 手動）
  const consultBtn = document.getElementById("todo-consult");
  if (consultBtn) {
    consultBtn.addEventListener("click", () => vscode.postMessage({ type: "consultTodos" }));
  }
  const consultManualBtn = document.getElementById("todo-consult-manual");
  if (consultManualBtn) {
    consultManualBtn.addEventListener("click", () => vscode.postMessage({ type: "consultTodosManual" }));
  }
  const clearBtn = document.getElementById("todo-clear");
  if (clearBtn) {
    clearBtn.addEventListener("click", () => vscode.postMessage({ type: "clearTodos" }));
  }
  // 通知トグル
  document.querySelectorAll(".ntoggle").forEach((b) => {
    b.addEventListener("click", () => vscode.postMessage({ type: "toggleNotify", key: b.dataset.key }));
  });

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
  // basisKind: "real"(OAuth実測) | "manual"(較正済) | "auto"(実績ピーク推定)
  // realPct: 実測%が来ていればそれを直接ゲージに使う（トークン逆算不能な窓でも%は出す）
  function gauge(used, limit, windowHours, rate, basisKind, realPct) {
    const hasReal = typeof realPct === "number" && realPct >= 0;
    if ((!limit || limit <= 0) && !hasReal) {
      return `<div class="usage-sub">上限の推定材料がまだありません（使うほど自動で精度UP）</div>`;
    }
    const basis =
      basisKind === "real"
        ? `<span class="limit-basis real" title="Anthropic の使用量API(/usageと同じ)から取得した実測%">実測</span>`
        : basisKind === "manual"
        ? `<span class="limit-basis calibrated" title="較正済み(/usageの%から)">較正済</span>`
        : `<span class="limit-basis" title="過去ログの実績ピークから自動推定。較正ボタンで上書き可">自動</span>`;
    const pct = hasReal
      ? Math.min(100, Math.round(realPct))
      : Math.min(100, Math.round((used / limit) * 100));
    const over = pct >= 100 || (limit > 0 && used >= limit);
    const cls = pct >= 90 ? "danger" : pct >= 70 ? "warn" : "ok";

    // 予測: このレートを維持した場合、ローリング窓は rate×windowHours で頭打ち。
    // limit が逆算できていない実測窓(limit<=0)ではトークン予測は出さない。
    let proj;
    if (over) {
      proj = `<span class="proj danger">上限到達中</span>`;
    } else if (limit <= 0) {
      proj = `<span class="proj">実測${pct}%（このペースの残量予測はトークン上限が未確定のため省略）</span>`;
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
    const maxStr = limit > 0 ? `~${fmtTokens(limit)} ` : "";
    return (
      `<div class="bar gauge ${cls}"><span data-w="${pct}"></span></div>` +
      `<div class="gauge-row"><span>${fmtTokens(used)} / ${maxStr}${basis}</span><span>${pct}%</span></div>` +
      `<div class="proj-row">${proj}</div>`
    );
  }

  // 週間のモデル別スコープ枠（例: Fable 7%）。API が返す間だけ表示。
  function scopedWeeklyHtml(scoped) {
    if (!scoped || !scoped.length) return "";
    const rows = scoped
      .map((s) => {
        const pct = Math.min(100, Math.round(s.utilization));
        const cls = pct >= 90 ? "danger" : pct >= 70 ? "warn" : "ok";
        return (
          `<div class="scoped-row">` +
          `<span class="scoped-label">${esc(s.label)}</span>` +
          `<div class="bar gauge ${cls} mini"><span data-w="${pct}"></span></div>` +
          `<span class="scoped-pct">${pct}%</span>` +
          `</div>`
        );
      })
      .join("");
    return `<div class="scoped-wrap" title="週間のモデル別の枠(実測)">${rows}</div>`;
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
  function ultraLine(label, used, limit, windowHours, rate, realPct) {
    const hasReal = typeof realPct === "number" && realPct >= 0;
    const usedPct = hasReal
      ? Math.min(100, Math.round(realPct))
      : limit > 0
      ? Math.round((used / limit) * 100)
      : null;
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

  // 5h窓のリセットまでの残り（実測 or 較正済 or 推定）
  function reset5hRemaining(u, resets) {
    const cal = resetCountdown(resets.reset5hAt, 5);
    if (cal != null) return { ms: cal, source: resets.real5h ? "real" : "calib" };
    if (u.oldestInWindowMs) {
      const left = u.oldestInWindowMs + 5 * 3600 * 1000 - Date.now();
      if (left > 0) return { ms: left, source: "est" };
    }
    return null;
  }
  // リセットまでの残り時間バー（5h周期の経過割合。左→右に伸び、満タンでリセット）
  function resetBarHtml(r) {
    if (!r) return "";
    const total = 5 * 3600 * 1000;
    const elapsed = Math.max(0, Math.min(100, Math.round(((total - r.ms) / total) * 100)));
    const srcLabel = r.source === "real" ? "実測" : r.source === "calib" ? "較正" : "推定";
    return (
      `<div class="bar reset-bar"><span data-w="${elapsed}"></span></div>` +
      `<div class="gauge-row"><span>5hリセットまで 約${fmtDuration(r.ms / 3600000)}</span>` +
      `<span>${srcLabel}</span></div>`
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
      // 超簡易は 5時間窓だけ。週間は「今すぐの判断」に効かないので出さない。
      usageBody.innerHTML =
        `<div class="ultra-rate">レート ${fmtTokens(rate)}/時（実効）</div>` +
        cx +
        ultraLine("5h", u.window5h.effective, limits.limit5h, 5, rate, limits.realPct5h) +
        resetBarHtml(reset5hRemaining(u, resets)); // 使用量→リセット の順
      applyBarWidths(usageBody);
      return;
    }

    const rateLine = `<div class="rate-line" title="cache読込を除く実効トークン">消費レート: <b>${fmtTokens(rate)}/時</b>（直近1h・実効）</div>`;

    // サブエージェントの消費は親ログに入らないので別集計。合算しているぶんの内訳を出す。
    const ag = u.agentEffective || { window5h: 0, weekly: 0, today: 0 };
    const agLine =
      u.includedSubagents && ag.weekly > 0
        ? `<div class="rate-line agent-share" title="Agentツールで起動した子タスクの消費。親セッションのログには入らないので別途合算している">` +
          `うちエージェント: 5h <b>${fmtTokens(ag.window5h)}</b> / 週 <b>${fmtTokens(ag.weekly)}</b>` +
          `（週の ${u.weekly.effective > 0 ? Math.round((ag.weekly / u.weekly.effective) * 100) : 0}%）</div>`
        : "";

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
      agLine +
      ctxBlock +
      bucketBlock("5時間窓", u.window5h, {
        cost: cost.window5h,
        // 使用量ゲージ→リセットバー の順(使用量が上)
        gauge:
          gauge(u.window5h.effective, limits.limit5h, 5, rate, limits.src5h || (limits.auto5h ? "auto" : "manual"), limits.realPct5h) +
          resetBarHtml(reset5hRemaining(u, resets)),
      }) +
      bucketBlock("週間 (直近7日)", u.weekly, {
        sub: (function () {
          const w = resetCountdown(resets.resetWeeklyAt, 7 * 24);
          if (w != null) return "リセットまで 約" + fmtDuration(w / 3600000) + (resets.realWeekly ? "（実測）" : "（較正済）");
          if (u.oldestWeeklyMs) {
            const left = u.oldestWeeklyMs + 7 * 24 * 3600 * 1000 - Date.now();
            if (left > 0) return "最古分のリセットまで 約" + fmtDuration(left / 3600000) + "（推定）";
          }
          return "";
        })(),
        cost: cost.weekly,
        gauge:
          gauge(u.weekly.effective, limits.limitWeekly, 7 * 24, rate, limits.srcWeekly || (limits.autoWeekly ? "auto" : "manual"), limits.realPctWeekly) +
          scopedWeeklyHtml(limits.weeklyScoped),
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
      // 記名(title)があれば太字の作業名を先頭に。無ければ従来どおり1行目プレビュー。
      if (t.title) body += `<div class="bg-title" title="起動時に記名した作業名">${esc(t.title)}</div>`;
      if (t.first) body += `<div class="bg-preview first" title="出力の最初の行">${esc(t.first)}</div>`;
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
  // ドット状態: 実プローブ結果を最優先。未プローブは「未確認(中立)」で、緑=OKは名乗らない。
  //   ok=緑● / fail・timeout=赤✕ / auth=要認証○ / unknown(未確認)=中立◌
  function mcpDotState(s, probe) {
    if (probe) {
      if (probe.status === "ok") return { cls: "ok", sym: "●", tag: "稼働", detail: probe.detail };
      if (probe.status === "auth") return { cls: "auth", sym: "○", tag: "要認証", detail: probe.detail };
      if (probe.status === "timeout") return { cls: "fail", sym: "✕", tag: "無応答", detail: probe.detail };
      if (probe.status === "unsupported") return { cls: "unknown", sym: "◌", tag: "未対応", detail: probe.detail };
      return { cls: "fail", sym: "✕", tag: "不通", detail: probe.detail };
    }
    if (s.needsAuth) return { cls: "auth", sym: "○", tag: "要認証", detail: "" };
    return { cls: "unknown", sym: "◌", tag: "未確認", detail: "接続は未確認(稼働可否は未検証)" };
  }
  // 状態遷移バッジ（直近30分の復帰/ダウンだけ「今切り替わった」印として出す）
  function mcpChangeHtml(ch) {
    if (!ch) return "";
    const age = Date.now() - ch.atMs;
    if (age > 30 * 60 * 1000) return ""; // 古い遷移は出さない
    const up = ch.to === "ok" && ch.from !== "ok";
    const down = ch.from === "ok" && ch.to !== "ok";
    if (!up && !down) return "";
    const label = up ? "↑復帰" : "↓ダウン";
    const cls = up ? "up" : "down";
    return `<span class="mcp-change ${cls}" title="前回確認から状態が変化">${label} ${esc(fmtAge(age))}</span>`;
  }
  function renderMcp(mcp, probes, probing, probeAtMs, changes) {
    probes = probes || {};
    changes = changes || {};
    // ボタン脇のステータス（最終確認/確認中）
    const st = document.getElementById("mcp-probe-status");
    const probeBtn = document.getElementById("mcp-probe");
    if (probeBtn) probeBtn.disabled = !!probing;
    if (st) {
      if (probing) st.textContent = "接続確認中…";
      else if (probeAtMs) st.textContent = "最終確認 " + new Date(probeAtMs).toLocaleTimeString();
      else st.textContent = "未確認（押すと実接続で確認）";
    }
    mcpList.innerHTML = "";
    if (!mcp || !mcp.servers || mcp.servers.length === 0) {
      mcpCount.textContent = "0";
      mcpList.innerHTML = `<div class="empty-msg">MCPサーバー設定なし</div>`;
      return;
    }
    // カウントバッジは「稼働確認済み / 全設定数」
    const okCount = mcp.servers.filter((s) => probes[s.name] && probes[s.name].status === "ok").length;
    mcpCount.textContent = probeAtMs ? okCount + "/" + mcp.servers.length : String(mcp.servers.length);
    for (const s of mcp.servers) {
      const probe = probes[s.name];
      const d = mcpDotState(s, probe);
      const row = document.createElement("div");
      row.className = "mcp-item mcp-" + d.cls;
      row.title = s.transport + " · " + s.target + (d.detail ? "\n" + d.detail : "");
      // 並び: dot | name(flex) | change | detail/transport | tag(最右・固定列で揃える)
      row.innerHTML =
        `<span class="mcp-dot ${d.cls}">${d.sym}</span>` +
        `<span class="mcp-name">${esc(s.name)}</span>` +
        mcpChangeHtml(changes[s.name]) +
        (d.detail && d.cls !== "unknown" ? `<span class="mcp-detail">${esc(String(d.detail).slice(0, 40))}</span>` : `<span class="mcp-tp">${esc(s.transport)}</span>`) +
        `<span class="mcp-tag ${d.cls}">${esc(d.tag)}</span>`;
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
  // 本当の優先度 score(1–100) の帯クラスとバッジ
  function scoreBandClass(s) {
    if (s == null) return "unscored";
    if (s <= 10) return "s-now";
    if (s <= 29) return "s-high";
    if (s <= 49) return "s-mid";
    if (s <= 69) return "s-low";
    if (s <= 89) return "s-hold";
    return "s-ice";
  }
  function scoreBadge(t) {
    if (t.score == null) return `<span class="score-badge unscored" title="未採点（相談で整理）">未</span>`;
    return `<span class="score-badge ${scoreBandClass(t.score)}" title="本当の優先度(1=最優先)">${t.score}</span>`;
  }
  // 横断ビューのD&D: 新しい並び順を送る。拡張側で「割り込み＋後ろをずらす」再採点。
  function attachFlatDnd(container) {
    container.addEventListener("dragover", (e) => {
      if (dragKind === "todo") e.preventDefault();
    });
    container.addEventListener("drop", (e) => {
      if (dragKind !== "todo" || !draggedTodoId) return;
      e.preventDefault();
      e.stopPropagation();
      const byId = {};
      for (const t of lastTodos) byId[t.id] = t;
      const order = (lastTodoFlatIds || []).filter((id) => id !== draggedTodoId && byId[id]);
      const overWrap = e.target.closest(".todo-row-wrap");
      let at = order.length;
      if (overWrap && overWrap.dataset.id && overWrap.dataset.id !== draggedTodoId) {
        const idx = order.indexOf(overWrap.dataset.id);
        const r = overWrap.getBoundingClientRect();
        const after = e.clientY > r.top + r.height / 2;
        at = idx < 0 ? order.length : after ? idx + 1 : idx;
      }
      order.splice(at, 0, draggedTodoId); // 挿入後の新しい横断順
      vscode.postMessage({ type: "reorderFlat", orderedIds: order, draggedId: draggedTodoId });
    });
  }
  // 期限までの日数（負=超過）。null=期限なし/不正
  function dueDaysLeft(due) {
    if (!due) return null;
    const d = new Date(due + "T00:00:00");
    if (isNaN(d.getTime())) return null;
    const n = new Date();
    const today = new Date(n.getFullYear(), n.getMonth(), n.getDate());
    return Math.round((d.getTime() - today.getTime()) / 86400000);
  }
  // 期限を色付き日付バッジに（超過=赤→近い=橙/黄→余裕=緑のグラデーション）
  function dueBadge(t) {
    if (!t.due) return "";
    const days = dueDaysLeft(t.due);
    if (days == null) return `<span class="todo-due due-badge" title="期限">${esc(t.due)}</span>`;
    let cls, rel;
    if (days < 0) { cls = "due-over"; rel = -days + "日超過"; }
    else if (days === 0) { cls = "due-now"; rel = "今日"; }
    else if (days === 1) { cls = "due-now"; rel = "明日"; }
    else if (days <= 3) { cls = "due-soon"; rel = "あと" + days + "日"; }
    else if (days <= 7) { cls = "due-week"; rel = "あと" + days + "日"; }
    else { cls = "due-ok"; rel = "あと" + days + "日"; }
    return `<span class="todo-due due-badge ${cls}" title="期限 ${esc(t.due)}（${rel}）">${esc(t.due)}</span>`;
  }

  function todoRow(t, opts) {
    opts = opts || {};
    const flat = !!opts.flat;
    // 横断ビューは常にD&D可(=優先度の割り込み)。プロジェクト別は手動ソート時のみ。
    const draggable = flat ? true : sortMode === "manual";
    const expanded = !!expandedTodos[t.id];
    const item = document.createElement("div");
    // 横断ビューの先頭(やる順1)を「次にやる」として強調
    const isNext = flat && (opts.index ?? -1) === 0 && !t.done;
    item.className =
      "todo-item" + (t.done ? " done" : "") + (flat ? " flat" : "") + (isNext ? " next" : "");
    const grip = draggable
      ? `<span class="todo-grip" title="ドラッグで並べ替え">⠿</span>`
      : "";
    const checkBtn = `<button class="todo-check" title="完了切替">${t.done ? "☑" : "☐"}</button>`;
    const caretBtn = `<button class="todo-caret" title="詳細">${expanded ? "▾" : "▸"}</button>`;
    const titleSpan = `<span class="todo-title">${esc(t.title)}</span>`;
    const priSpan = `<span class="todo-pri pri-${t.priority}" title="優先度(クリックで変更)">${PRI_LABEL[t.priority]}</span>`;
    const dueSpan = dueBadge(t);
    if (flat) {
      // 横断: 1段目=やる順＋タイトル / 2段目=score・プロジェクト・優先度・期限
      // やる順(連番) は score(絶対優先度・飛び飛び) とは別物なので、左端に控えめに置く
      item.innerHTML =
        `<div class="todo-line1">` +
          `<span class="todo-rank" title="やる順(上から実行する順番)">${(opts.index ?? 0) + 1}</span>` +
          `${grip}${checkBtn}${caretBtn}${titleSpan}` +
        `</div>` +
        `<div class="todo-line2">` +
          scoreBadge(t) +
          `<span class="todo-projbadge" title="${esc(t.project)}">${esc(baseName(t.project))}</span>` +
          priSpan +
          dueSpan +
        `</div>`;
    } else {
      // プロジェクト別: 従来どおり1行（グループ見出しがプロジェクトを担う）
      item.innerHTML = grip + checkBtn + caretBtn + titleSpan + priSpan + dueSpan;
    }
    if (t.done && t.doneAt) item.title = "完了: " + new Date(t.doneAt).toLocaleString();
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

    // 行全体をドラッグ可能に（手動モード・プロジェクト別のみ）。詳細パネルの
    // テキスト編集を妨げないよう wrap ではなく item(行)に付ける。
    if (draggable) {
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
      // タイトル/チェック/優先度バッジは掴む対象から外す(クリック操作を優先)
      item.querySelectorAll(".todo-title, .todo-check, .todo-pri").forEach((el) =>
        el.setAttribute("draggable", "false")
      );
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
      case "score":
        // 採点済み(score昇順=1が上) → 未採点は末尾(order順)
        return arr.sort((a, b) => {
          const as = a.score != null, bs = b.score != null;
          if (as !== bs) return as ? -1 : 1;
          if (as && bs && a.score !== b.score) return a.score - b.score;
          return a.order - b.order;
        });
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

  // textarea を中身が全部見える高さへ自動調整（スクロールさせず行を開く）
  function autoGrowTextarea(ta) {
    if (!ta) return;
    ta.style.height = "auto";
    const h = ta.scrollHeight;
    // 折りたたみ等で非表示のときは scrollHeight=0 → auto(rows基準)のまま据え置き
    if (h > 0) ta.style.height = h + "px";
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
      `<label title="重要性(本質的な重み)。同着タイブレークに使う">重要度 <select class="td-imp">` +
      PRI_ORDER.map((p) => `<option value="${p}"${p === t.importance ? " selected" : ""}>${PRI_LABEL[p]}</option>`).join("") +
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
    const note = d.querySelector(".td-note");
    note.addEventListener("change", (e) => send({ detail: e.target.value }));
    note.addEventListener("input", () => autoGrowTextarea(note)); // 打つ端から高さを伸ばす
    d.querySelector(".td-pri").addEventListener("change", (e) => send({ priority: e.target.value }));
    d.querySelector(".td-imp").addEventListener("change", (e) => send({ importance: e.target.value }));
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

  // 横断（フラット）ビュー: 全プロジェクトを「本当の優先度」順に1本で並べる
  function renderTodosFlat() {
    const byId = {};
    for (const t of lastTodos) byId[t.id] = t;
    const ordered = (lastTodoFlatIds || []).map((id) => byId[id]).filter(Boolean);
    if (ordered.length === 0) {
      todoGroups.innerHTML = `<div class="empty-msg">アクティブなTODOなし</div>`;
      return;
    }
    const unscored = ordered.filter((t) => t.score == null).length;
    if (unscored > 0) {
      const banner = document.createElement("button");
      banner.className = "consult-banner";
      banner.innerHTML = `⚠ ${unscored}件 未採点 — <b>相談で整理</b>`;
      banner.addEventListener("click", () => vscode.postMessage({ type: "consultTodos" }));
      todoGroups.appendChild(banner);
    }
    // 毎レンダー新規の wrap に付ける(リスナー多重登録を防ぐ)＋D&Dで割り込みscore
    const flatWrap = document.createElement("div");
    flatWrap.className = "todo-flat-wrap";
    let dividerDone = false;
    ordered.forEach((t, i) => {
      if (!dividerDone && t.score == null) {
        const div = document.createElement("div");
        div.className = "flat-divider";
        div.textContent = "── 未採点 ──";
        flatWrap.appendChild(div);
        dividerDone = true;
      }
      flatWrap.appendChild(todoRow(t, { flat: true, index: i }));
    });
    attachFlatDnd(flatWrap);
    todoGroups.appendChild(flatWrap);
    // 展開中の詳細メモを全高表示
    todoGroups.querySelectorAll(".td-note").forEach(autoGrowTextarea);
  }

  function renderTodos(todos, currentProject) {
    lastTodos = todos || [];
    lastCurrentProject = currentProject || "";
    if (todoEditing) return; // 編集中はDOMを保持
    // 見出しバッジはアクティブ(未完了)だけを数える（アーカイブ済みは除外）
    todoCount.textContent = lastTodos.filter((t) => !t.done).length;
    todoGroups.innerHTML = "";

    if (todoView === "flat") {
      renderTodosFlat();
      return;
    }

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
    // 展開中の詳細メモは、開いた時点で中身が全部見える高さにする
    todoGroups.querySelectorAll(".td-note").forEach(autoGrowTextarea);
  }

  /** data-h を持つ要素に高さ(%)を流し込む。CSPでインラインstyleが使えないためJSで当てる。 */
  function applyBarHeights(root) {
    root.querySelectorAll("[data-h]").forEach((el) => {
      const h = Math.max(0, Math.min(100, Number(el.dataset.h) || 0));
      el.style.height = h + "%";
    });
  }

  function fmtPct(v) {
    return v == null ? "—" : Math.round(v) + "%";
  }
  function fmtUsd(v) {
    if (v == null) return "—";
    if (v >= 100) return "$" + Math.round(v).toLocaleString();
    if (v >= 10) return "$" + v.toFixed(1);
    return "$" + v.toFixed(2);
  }
  function utilClass(v) {
    if (v == null) return "none";
    if (v >= 80) return "danger";
    if (v >= 50) return "warn";
    if (v >= 20) return "ok";
    return "low";
  }

  /**
   * 「使い倒し度」1プロバイダぶんのカード。
   * 指標は2本: 枠消化率(払った枠の何%を使ったか) と 元取り倍率(API換算$ ÷ 実支払$)。
   * 前者はスナップショットが要る＝収集開始より前は出せない。後者はログから遡れる＝推定。
   */
  function quotaCard(title, planName, planUsd, sum, points, key, liveNote) {
    const bars = points
      .map((p) => {
        const v = key === "c" ? p.c5 : p.x5;
        const tok = key === "c" ? p.ctok : p.xtok;
        const usd = key === "c" ? p.cusd : p.xusd;
        const cls = utilClass(v);
        const tip =
          p.label +
          "\n枠消化率: " +
          fmtPct(v) +
          "\n実効トークン: " +
          fmtTokens(tok) +
          "\nAPI換算: " +
          fmtUsd(usd) +
          (p.est ? "\n（ログからの推定・%は未収集）" : "");
        return (
          `<div class="qbar-slot" title="${esc(tip)}">` +
          `<div class="qbar ${cls}${p.est ? " est" : ""}" data-h="${v == null ? 0 : Math.round(v)}"></div>` +
          `</div>`
        );
      })
      .join("");

    // ラベルは詰まるので等間隔に間引く
    const step = Math.max(1, Math.ceil(points.length / 8));
    const labels = points
      .map((p, i) => `<span class="qlabel">${i % step === 0 ? esc(p.label) : ""}</span>`)
      .join("");

    const ratio = sum.ratio == null ? "—" : sum.ratio.toFixed(1) + "倍";
    const ratioClsEarly = sum.ratio == null ? "none" : sum.ratio >= 2 ? "ok" : sum.ratio >= 1 ? "warn" : "danger";

    // 超簡易: 数字だけ。グラフ・ラベル・注記は出さない
    if (quotaUltra) {
      return (
        `<div class="quota-card ultra">` +
        `<div class="quota-head"><span class="qtitle">${esc(title)}</span>` +
        `<span class="qplan">${esc(planName || "プラン不明")}</span>` +
        `<span class="qmoney">${planUsd > 0 ? "$" + planUsd + "/月" : "—"}</span></div>` +
        (liveNote ? `<div class="qlive">${liveNote}</div>` : "") +
        `<div class="qultra-line">` +
        `<span title="5時間窓の使用率の期間平均">消化 <b class="${utilClass(sum.avgUtil)}">${fmtPct(sum.avgUtil)}</b></span>` +
        `<span title="期間中の最大">最大 <b class="${utilClass(sum.maxUtil)}">${fmtPct(sum.maxUtil)}</b></span>` +
        `<span title="API従量換算$ ÷ 期間按分したプラン支払$">元取り <b class="${ratioClsEarly}">${esc(ratio)}</b></span>` +
        `<span title="期間内の実効トークン">${fmtTokens(sum.tokens)}</span>` +
        `</div></div>`
      );
    }

    const ratioCls = sum.ratio == null ? "none" : sum.ratio >= 2 ? "ok" : sum.ratio >= 1 ? "warn" : "danger";
    const covered =
      sum.totalDays > 0 && sum.coveredDays < sum.totalDays
        ? `<div class="qnote">この期間の ${sum.coveredDays}/${sum.totalDays} 区間しかデータがありません</div>`
        : "";

    return (
      `<div class="quota-card">` +
      `<div class="quota-head"><span class="qtitle">${esc(title)}</span>` +
      `<span class="qplan">${esc(planName || "プラン不明")}</span>` +
      `<span class="qmoney">${planUsd > 0 ? "$" + planUsd + "/月" : "—"}</span></div>` +
      (liveNote ? `<div class="qlive">${liveNote}</div>` : "") +
      `<div class="quota-metrics">` +
      `<div class="qmetric" title="5時間窓の使用率の期間平均。払った枠の何%を実際に使ったか">` +
      `<span class="qm-label">枠消化率</span>` +
      `<span class="qm-value ${utilClass(sum.avgUtil)}">${fmtPct(sum.avgUtil)}</span>` +
      `<span class="qm-sub">最大 ${fmtPct(sum.maxUtil)}</span></div>` +
      `<div class="qmetric" title="API従量換算した金額 ÷ 期間按分したプラン支払額。定額プランで何倍使い倒したか">` +
      `<span class="qm-label">元取り倍率</span>` +
      `<span class="qm-value ${ratioCls}">${ratio}</span>` +
      `<span class="qm-sub">${fmtUsd(sum.apiUsd)} / ${fmtUsd(sum.planUsd)}</span></div>` +
      `<div class="qmetric" title="期間内の実効トークン（cache読込を除く）">` +
      `<span class="qm-label">実効トークン</span>` +
      `<span class="qm-value">${fmtTokens(sum.tokens)}</span>` +
      `<span class="qm-sub">&nbsp;</span></div>` +
      `</div>` +
      `<div class="qchart">${bars}</div>` +
      `<div class="qlabels">${labels}</div>` +
      covered +
      `</div>`
    );
  }

  /**
   * 振り分け表と、その当たり外れ。
   * 表の推奨はベンチ由来の「仮説」なので、実績と食い違ったらそれを目立たせる。
   * ○=振り先が正解 / ×=もう片方が良かった / △=どちらでも同じ。
   */
  function renderRouting(r) {
    const pend = document.getElementById("route-pending");
    const tbl = document.getElementById("route-table");
    const badge = document.getElementById("route-hit");
    if (!pend || !tbl) return;
    if (!r) {
      tbl.innerHTML = `<div class="empty-msg">台帳を保存できません（storage 未初期化）</div>`;
      pend.innerHTML = "";
      if (badge) badge.textContent = "—";
      return;
    }
    if (badge) {
      badge.textContent =
        r.hitRate == null ? `0/${r.totalLogged}` : `${Math.round(r.hitRate * 100)}% (${r.totalEvaluated})`;
    }

    // 未評価 ---------------------------------------------------------------
    if (!r.pending.length) {
      pend.innerHTML = r.totalLogged
        ? `<div class="qnote">未評価の振り分けはありません。</div>`
        : `<div class="empty-msg">まだ振り分けの記録がありません。<code>/route</code> で投げると1件ずつ溜まるよ。</div>`;
    } else {
      pend.innerHTML =
        `<div class="route-h">未評価 ${r.pending.length}件 — どっちが正しかった？</div>` +
        r.pending
          .map(
            (e) =>
              `<div class="route-pend" data-id="${esc(e.id)}">` +
              `<div class="rp-top"><span class="rp-to ${esc(e.routed)}">${e.routed === "claude" ? "Claude" : "Codex"}</span>` +
              `<span class="rp-dom">${esc(e.domain)}</span>` +
              `<span class="rp-time">${esc(relTime(e.t))}</span></div>` +
              `<div class="rp-task" title="${esc(e.task)}">${esc(e.task)}</div>` +
              `<div class="rp-btns">` +
              `<button class="rv mini-btn" data-v="win" title="振り分け先で正解だった">○ 正解</button>` +
              `<button class="rv mini-btn" data-v="lose" title="もう片方のほうが良かった">× 外れ</button>` +
              `<button class="rv mini-btn" data-v="draw" title="どちらでも同じだった">△ 同等</button>` +
              // Codex に振ったものは、その場で Codex パネルを開いて渡せるようにする
              (e.routed === "codex"
                ? `<button class="ropen mini-btn" title="Codex パネルを開き、タスク文をクリップボードに入れる">→ Codexで開く</button>`
                : "") +
              `</div></div>`
          )
          .join("");
      pend.querySelectorAll(".route-pend").forEach((el) => {
        el.querySelectorAll(".rv").forEach((b) => {
          b.addEventListener("click", () =>
            vscode.postMessage({ type: "routeVerdict", id: el.dataset.id, verdict: b.dataset.v })
          );
        });
        const open = el.querySelector(".ropen");
        if (open) {
          open.addEventListener("click", () =>
            vscode.postMessage({ type: "openInCodex", id: el.dataset.id })
          );
        }
      });
    }

    // 表 -------------------------------------------------------------------
    const rows = r.rules
      .map((d) => {
        const rec = d.recommend === "claude" ? "Claude" : "Codex";
        const conf = d.confidence === "high" ? "高" : d.confidence === "medium" ? "中" : "低";
        const actual =
          d.evaluated === 0
            ? "—"
            : `${Math.round((d.hitRate || 0) * 100)}% (${d.win}/${d.evaluated})`;
        const measured = d.measured ? (d.measured === "claude" ? "Claude" : "Codex") : "";
        return (
          `<tr class="${d.conflict ? "conflict" : ""}">` +
          `<td class="rt-dom" title="${esc(d.basis)}">${esc(d.label)}</td>` +
          `<td class="rt-rec ${esc(d.recommend)}">${esc(rec)}</td>` +
          `<td class="rt-conf conf-${esc(d.confidence)}">${esc(conf)}</td>` +
          `<td class="rt-hit">${esc(actual)}</td>` +
          `<td class="rt-measured">${esc(measured)}</td>` +
          `</tr>`
        );
      })
      .join("");

    const conflicts = r.rules.filter((d) => d.conflict);
    const warn = conflicts.length
      ? `<div class="qnote warn-note">実績が表とズレてる分野: ` +
        conflicts.map((d) => `<b>${esc(d.label)}</b>（実測は ${d.measured === "claude" ? "Claude" : "Codex"}）`).join(" / ") +
        `。表を書き換える価値があるよ。</div>`
      : "";

    // 機能の有無で決まる項目は、性能比較とは別枠で出す（評価しても意味が無い）
    const exc = (r.exclusive || [])
      .map(
        (d) =>
          `<tr><td class="rt-dom" title="${esc(d.basis)}">${esc(d.label)}</td>` +
          `<td class="rt-rec ${esc(d.recommend)}">${d.recommend === "claude" ? "Claude" : "Codex"}のみ</td></tr>`
      )
      .join("");
    const excBlock = exc && !quotaUltra
      ? `<div class="route-h">機能の有無で決まるもの（性能比較ではない）</div>` +
        `<table class="route-table exclusive"><tbody>${exc}</tbody></table>` +
        `<div class="qnote">こちらは二択なので確度の概念が無く、評価もしない。分野名にカーソルで注意点が出るよ。</div>`
      : "";

    tbl.innerHTML =
      excBlock +
      `<div class="route-h">振り分け表（分野名にカーソルで根拠）</div>` +
      `<table class="route-table"><thead><tr>` +
      `<th>分野</th><th>推奨</th><th title="根拠の強さ。低=誤差範囲、実績で決めるべき">確度</th>` +
      `<th title="振り分けが当たった率">的中</th><th title="実績から見た推奨（5件以上で確定）">実測</th>` +
      `</tr></thead><tbody>${rows}</tbody></table>` +
      warn +
      `<div class="qnote">推奨はベンチ由来の<b>仮説</b>。確度「低」は誤差範囲なので、実績が溜まったら実測を優先してね。` +
      `表は <code>~/.claude/claude-monitor-routing.json</code> で丸ごと差し替えできるよ。</div>`;
  }

  /**
   * サブエージェント一覧。行をクリックすると詳細（進捗）を開く。
   * 実行中か完了かは親セッションに tool_result が返ったかで決まる（agents.ts 参照）。
   */
  function renderAgents(list) {
    const box = document.getElementById("agent-list");
    const countEl = document.getElementById("agent-count");
    if (!box) return;
    lastAgents = list || [];
    const running = lastAgents.filter((a) => a.status === "running").length;
    if (countEl) {
      countEl.textContent = running > 0 ? `${running}/${lastAgents.length}` : String(lastAgents.length);
      countEl.classList.toggle("live", running > 0);
    }
    if (!lastAgents.length) {
      box.innerHTML = `<div class="empty-msg">直近のサブエージェントはありません</div>`;
      renderAgentDetail();
      return;
    }

    // ワークフロー／セッション単位でまとめる。まとまりの中では「何個中いくつ終わったか」
    // が分かるので、ワークフローの進捗と同じ見方ができる。
    const groups = [];
    const byKey = new Map();
    for (const a of lastAgents) {
      const key = a.workflowId || a.session;
      let g = byKey.get(key);
      if (!g) {
        g = {
          key,
          isWf: !!a.workflowId,
          label: a.workflowId ? a.workflowId : baseName(a.project),
          items: [],
        };
        byKey.set(key, g);
        groups.push(g);
      }
      g.items.push(a);
    }

    box.innerHTML = groups
      .map((g) => {
        const done = g.items.filter((a) => a.status === "done").length;
        const run = g.items.filter((a) => a.status === "running").length;
        const total = g.items.length;
        const pct = total > 0 ? Math.round((done / total) * 100) : 0;
        const cls = run > 0 ? "ok" : done === total ? "" : "warn";
        const head =
          `<div class="ag-group">` +
          `<span class="ag-gkind">${g.isWf ? "WF" : "会話"}</span>` +
          `<span class="ag-glabel" title="${esc(g.key)}">${esc(g.label)}</span>` +
          `<span class="ag-gprog">${done}/${total}${run > 0 ? ` ・実行中${run}` : ""}</span>` +
          `</div>` +
          `<div class="bar gauge ${cls} mini"><span data-w="${pct}"></span></div>`;
        const rows = g.items
          .map((a) => {
            const dot =
              a.status === "running" ? "running" : a.status === "stalled" ? "stalled" : "done";
            // description が無いワークフロー配下は推定名。~ を付けて推定と分かるようにする
            const label = a.label || a.agentType;
            const mark = a.labelDerived ? "~" : "";
            const now =
              a.status === "running" && a.lastTool ? `<span class="ag-now">${esc(a.lastTool)}</span>` : "";
            return (
              `<div class="ag-row${selectedAgentId === a.id ? " selected" : ""}" data-id="${esc(a.id)}">` +
              `<span class="ag-dot ${dot}"></span>` +
              `<span class="ag-type">${esc(a.agentType)}</span>` +
              `<span class="ag-desc${a.labelDerived ? " derived" : ""}" title="${esc(label)}">${esc(mark + label)}</span>` +
              now +
              `<span class="ag-tok">${fmtTokens(a.tokens.effective)}</span>` +
              `</div>`
            );
          })
          .join("");
        return head + rows;
      })
      .join("");
    applyBarWidths(box);
    box.querySelectorAll(".ag-row").forEach((el) => {
      el.addEventListener("click", () => {
        selectedAgentId = selectedAgentId === el.dataset.id ? null : el.dataset.id;
        save();
        renderAgents(lastAgents);
      });
    });
    renderAgentDetail();
  }

  function renderAgentDetail() {
    const d = document.getElementById("agent-detail");
    if (!d) return;
    const a = lastAgents.find((x) => x.id === selectedAgentId);
    if (!a) {
      d.classList.add("hidden");
      d.innerHTML = "";
      return;
    }
    d.classList.remove("hidden");
    const statusText =
      a.status === "running" ? "実行中" : a.status === "stalled" ? "停止？（一定時間 更新なし）" : "完了";
    const rows = [
      ["状態", statusText],
      ["種類", a.agentType],
      ["モデル", (a.model || "—") + (a.effort ? ` / effort ${a.effort}` : "")],
      ["経過", fmtDuration(a.durationMs / 3600000)],
      ["やりとり", `${a.turns} 回`],
      ["ツール", `${a.toolCalls} 回` + (a.toolNames.length ? `（${a.toolNames.join(", ")}）` : "")],
      ["直近のツール", a.lastTool || "—"],
      [
        "トークン",
        `実効 ${fmtTokens(a.tokens.effective)}（in ${fmtTokens(a.tokens.input)} / out ${fmtTokens(
          a.tokens.output
        )} / cache読 ${fmtTokens(a.tokens.cacheRead)}）`,
      ],
      ["プロジェクト", baseName(a.project)],
    ];
    if (a.workflowId) rows.push(["ワークフロー", a.workflowId]);
    d.innerHTML =
      `<div class="detail-h">${esc(a.label || a.agentType)}` +
      (a.labelDerived ? ` <span class="ag-derived-note">（プロンプトから推定）</span>` : "") +
      `</div>` +
      rows
        .map((r) => `<div class="ag-kv"><span>${esc(r[0])}</span><b>${esc(String(r[1]))}</b></div>`)
        .join("") +
      (a.lastText
        ? `<div class="ag-last"><div class="ag-last-h">直近の出力</div><div class="ag-last-b">${esc(a.lastText)}</div></div>`
        : "");
  }

  /**
   * skill 化候補。「毎回おなじ順番で叩いているコマンド列」を出す。
   * 既存 skill がカバーしていそうなものは薄く出して区別する。
   */
  function renderSkills(list) {
    const box = document.getElementById("skill-list");
    const countEl = document.getElementById("skill-count");
    if (!box) return;
    const items = list || [];
    const fresh = items.filter((c) => !c.covered);
    if (countEl) countEl.textContent = String(fresh.length);
    if (!items.length) {
      box.innerHTML = `<div class="empty-msg">繰り返しパターンはまだ見つかっていません（6時間ごとに再検出）</div>`;
      return;
    }
    box.innerHTML = items
      .map((c) => {
        const steps = c.steps.map((s) => `<code>${esc(s)}</code>`).join(" → ");
        const projects = c.projects.map((p) => esc(baseName(p))).join(", ");
        return (
          `<div class="sk-row${c.covered ? " covered" : ""}">` +
          `<div class="sk-steps">${steps}</div>` +
          `<div class="sk-meta">${c.sessions} セッションで繰り返し ・ 計${c.occurrences}回 ・ ${esc(projects)}` +
          (c.covered ? ` ・ <span class="sk-covered">既存skillがカバー済みかも</span>` : "") +
          `</div>` +
          `</div>`
        );
      })
      .join("");
  }

  /**
   * Codex の使用量。Claude 側と違いトークン上限の較正が無く、
   * サーバーが返す実測%がそのまま真値なので、ゲージは%を直接使う。
   */
  function renderCodexUsage(codex) {
    const sec = document.getElementById("codex-usage");
    const body = document.getElementById("codex-usage-body");
    if (!sec || !body) return;
    const on = !!(codex && codex.enabled);
    sec.classList.toggle("hidden", !on);
    const badge = document.getElementById("codex-plan-badge");
    if (badge) badge.textContent = on && codex.plan ? codex.plan.name : "";
    if (!on) return;

    const real = codex.real;
    const u = codex.usage;
    if (!real && !u && !(codex.sessions || []).length) {
      body.innerHTML =
        `<div class="empty-msg">使用量を取得できません。<code>codex login</code> 済みか確認してね。</div>`;
      return;
    }

    const rate = u ? u.ratePerHour || 0 : 0;
    const line = (label, pct, resetsAt) => {
      const p = pct == null ? null : Math.min(100, Math.round(pct));
      const cls = p == null ? "" : p >= 90 ? "danger" : p >= 70 ? "warn" : "ok";
      const left = resetsAt ? remainHtml(resetsAt) : "";
      return (
        `<div class="ultra-row">` +
        `<div class="ultra-line ${cls}">` +
        `<span class="ul-label">${esc(label)}</span>` +
        `<span class="ul-pct">${p == null ? "—" : p + "%"}</span>` +
        `<span class="ul-max">${left}</span>` +
        `</div>` +
        `<div class="bar gauge ${cls} mini"><span data-w="${p == null ? 0 : p}"></span></div>` +
        `</div>`
      );
    };

    if (viewMode === "ultra") {
      // Claude 側と揃えて 5時間窓のみ。ただし実行中セッションの1行だけは残す
      const running = (codex.sessions || []).filter((x) => x.status === "running");
      const runLine = running.length
        ? `<div class="ultra-rate">実行中 ${running.length}件: ${esc(running[0].lastAction || running[0].name)}</div>`
        : "";
      body.innerHTML =
        runLine +
        `<div class="ultra-rate">レート ${fmtTokens(rate)}/時（実効）</div>` +
        line("5h", real ? real.primaryPct : null, real ? real.primaryResetsAt : null);
      applyBarWidths(body);
      return;
    }

    const cost = codex.cost || {};
    const src = real ? `<span class="qsrc">${esc(real.source === "http" ? "HTTP" : "app-server")}</span>` : "";
    // 進行中のセッション（VS Code 拡張／CLI 共通。~/.codex を共有しているので両方映る）
    const sessions = codex.sessions || [];
    const sesHtml = sessions.length
      ? `<div class="route-h">セッション</div>` +
        sessions
          .map((x) => {
            const dot = x.status === "running" ? "running" : x.status === "stalled" ? "stalled" : "done";
            const stat = x.status === "running" ? "実行中" : x.status === "stalled" ? "停止？" : "待機";
            const ctx =
              x.contextWindow && x.tokens.input > 0
                ? ` ・文脈 ${Math.min(100, Math.round((x.tokens.input / x.contextWindow) * 100))}%`
                : "";
            return (
              `<div class="cx-ses">` +
              `<div class="cx-top"><span class="ag-dot ${dot}"></span>` +
              `<span class="cx-name" title="${esc(x.cwd)}">${esc(x.name)}</span>` +
              `<span class="cx-stat">${esc(stat)} ・${x.turns}往復${esc(ctx)}</span>` +
              `<span class="ag-tok">${fmtTokens(x.tokens.total)}</span></div>` +
              (x.lastUser ? `<div class="cx-line cx-user" title="${esc(x.lastUser)}">▸ ${esc(x.lastUser)}</div>` : "") +
              (x.lastAgent ? `<div class="cx-line cx-agent" title="${esc(x.lastAgent)}">${esc(x.lastAgent)}</div>` : "") +
              (x.lastAction ? `<div class="cx-line cx-act">⚙ ${esc(x.lastAction)}</div>` : "") +
              `</div>`
            );
          })
          .join("")
      : "";

    let html =
      sesHtml +
      `<div class="rate-line" title="cache読込を除く実効トークン">消費レート: <b>${fmtTokens(rate)}/時</b>（直近1h・実効）${src}</div>` +
      line("5時間窓", real ? real.primaryPct : null, real ? real.primaryResetsAt : null) +
      line("週次窓", real ? real.secondaryPct : null, real ? real.secondaryResetsAt : null);

    if (u && viewMode === "full") {
      const models = Object.entries(u.weekly.byModel || {})
        .sort((a, b) => b[1] - a[1])
        .slice(0, 4)
        .map(([m, v]) => `<div class="proj-row2"><span>${esc(m)}</span><b>${fmtTokens(v)}</b></div>`)
        .join("");
      html +=
        `<div class="usage-card">` +
        `<div class="usage-head"><span>今日</span><b>${fmtTokens(u.today.effective)}</b></div>` +
        `<div class="usage-sub">本日の実効トークン（総 ${fmtTokens(u.today.total)}）</div>` +
        `</div>` +
        `<div class="usage-card">` +
        `<div class="usage-head"><span>週間 (直近7日)</span><b>${fmtTokens(u.weekly.effective)}</b></div>` +
        `<div class="usage-sub">${u.sessions} セッション` +
        (cost.weekly != null ? ` ・ API換算 ${fmtUsd(cost.weekly)}` : "") +
        `</div>` +
        (models ? `<div class="proj-break"><div class="proj-break-h">モデル別(週間)</div>${models}</div>` : "") +
        `</div>`;
    }
    html += `<div class="qnote">使用率はサーバー実測。トークン数はローカルログ由来で、プランのメーターとは一致しないよ。</div>`;
    body.innerHTML = html;
    applyBarWidths(body);
  }

  /** リセットまでの残り時間を短く出す。 */
  function remainHtml(atMs) {
    if (!atMs) return "";
    const left = atMs - Date.now();
    if (left <= 0) return "リセット済";
    return "あと " + esc(fmtDuration(left / 3600000));
  }

  /**
   * プラン階層の比較表。
   * API従量換算$ は「単価で払ったらいくらか」であって、Pro/Max の選択には答えない。
   * プランは枠の倍率で売られているので、使用率を倍率でスケールして判定する。
   */
  function confBadge(conf, days) {
    const label =
      conf === "good" ? "信頼度 高" : conf === "fair" ? "信頼度 中" : conf === "weak" ? "信頼度 低" : "材料不足";
    const cls = conf === "good" ? "ok" : conf === "fair" ? "" : "warn";
    return `<span class="conf ${cls}">${esc(label)}・実データ ${days}日</span>`;
  }

  function adviceLine(recommend, verdicts) {
    const cur = verdicts.find((v) => v.current);
    if (!recommend || !cur) return "";
    if (recommend.key === cur.key) return `今の <b>${esc(cur.label)}</b> のままでOK`;
    if (recommend.monthlyUsd < cur.monthlyUsd) {
      return `<b class="ok">${esc(recommend.label)} に下げられる</b>（月 $${cur.monthlyUsd - recommend.monthlyUsd} 浮く）`;
    }
    return `<b class="danger">${esc(recommend.label)} に上げたほうがいい</b>`;
  }

  /**
   * プラン階層の比較表。
   * API従量換算$ は「単価で払ったらいくらか」であって、Pro/Max の選択には答えない。
   * プランは枠の倍率で売られているので、使用率を倍率でスケールして判定する。
   * 実測ピーク（見た範囲）と1ヶ月予測ピーク（まだ見ていない重い日ぶんを外挿）を併記する。
   */
  function tierTable(t) {
    if (!t || !t.actual || !t.actual.length) return "";
    if (!t.current) {
      return (
        `<div class="qnote warn-note">契約プラン階層が判定できないので、他プランへの換算ができません。` +
        `設定 <code>claudeMonitor.planTier</code> / <code>codexPlanTier</code> で指定してね。</div>`
      );
    }
    if (!t.actual.some((v) => v.maxUtil !== null)) {
      return `<div class="qnote">この期間の実測データがまだ無いので、プラン判定は出せないよ。</div>`;
    }

    const projByKey = {};
    for (const v of t.projected) projByKey[v.key] = v;

    // 超簡易: 表は出さず、実測と予測の推奨だけ
    if (quotaUltra) {
      return (
        `<div class="tier-block ultra">` +
        `<div class="tier-advice"><span class="tier-basis">実測</span> ${adviceLine(t.actualRecommend, t.actual)}</div>` +
        `<div class="tier-advice"><span class="tier-basis">1ヶ月予測</span> ${adviceLine(t.projectedRecommend, t.projected)} ${confBadge(t.confidence, t.observedDays)}</div>` +
        `</div>`
      );
    }

    const rows = t.actual
      .map((v) => {
        const pj = projByKey[v.key] || {};
        // 判定は「1ヶ月予測」で決める。実測だけだと、まだ見ていない重い日を取りこぼす。
        const cls = pj.sufficient === false ? "insufficient" : v.current ? "is-current" : "";
        const mark = v.current ? "●" : v.key === (t.projectedRecommend && t.projectedRecommend.key) ? "★" : "";
        const blocked =
          v.blockedRatio == null ? "—" : v.blockedRatio === 0 ? "0%" : (v.blockedRatio * 100).toFixed(0) + "%";
        const verdict =
          pj.sufficient == null ? "" : pj.sufficient ? (v.current ? "今のまま" : "足りる") : "足りない";
        return (
          `<tr class="${cls}">` +
          `<td class="tier-name">${esc(mark)} ${esc(v.label)}</td>` +
          `<td>${fmtPct(v.maxUtil)}</td>` +
          `<td class="tier-proj">${fmtPct(pj.maxUtil)}</td>` +
          `<td>${esc(blocked)}</td>` +
          `<td>$${v.monthlyUsd}</td>` +
          `<td class="tier-verdict">${esc(verdict)}</td>` +
          `</tr>`
        );
      })
      .join("");

    // 実測と予測で結論が割れることがある。割れた時こそ判断材料なので両方出す。
    const aAdvice = adviceLine(t.actualRecommend, t.actual);
    const pAdvice = adviceLine(t.projectedRecommend, t.projected);
    let advice =
      `<div class="tier-advice"><span class="tier-basis">実測</span> ${aAdvice}</div>` +
      `<div class="tier-advice"><span class="tier-basis">1ヶ月予測</span> ${pAdvice} ${confBadge(t.confidence, t.observedDays)}</div>`;
    if (t.confidence === "none") {
      advice += `<div class="qnote warn-note">実データが ${t.observedDays}日しかないから、予測はまだアテにならないよ。3日以上ためてね。</div>`;
    }

    // 予測した1ヶ月ぶんのトークン/金額（こちらは蓄積量なので日割りで伸ばすだけ）
    let projMoney = "";
    if (t.projMonthlyApiUsd != null && t.planMonthlyUsd > 0) {
      const r = t.projMonthlyApiUsd / t.planMonthlyUsd;
      projMoney =
        `<div class="qnote">1ヶ月換算の見込み: ${fmtTokens(t.projMonthlyTokens || 0)} トークン / ` +
        `API換算 ${fmtUsd(t.projMonthlyApiUsd)}（元取り <b>${r.toFixed(1)}倍</b>）</div>`;
    }

    let weekly = "";
    const cur = t.actual.find((v) => v.current);
    if (t.weeklyPeak != null && cur) {
      const scaled = t.actual
        .filter((v) => !v.current)
        .map((v) => `${esc(v.label)} ${fmtPct((t.weeklyPeak * cur.multiplier) / v.multiplier)}`)
        .join(" / ");
      weekly = `<div class="qnote">週次窓のピーク: 今 ${fmtPct(t.weeklyPeak)}（換算 ${scaled}）。5時間窓で足りても週次で詰まることがあるよ。</div>`;
    }

    return (
      `<div class="tier-block">` +
      `<div class="tier-title">プラン比較（この期間の実績を各プランに換算）</div>` +
      `<table class="tier-table">` +
      `<thead><tr><th>プラン</th><th title="観測できた範囲での最大">実測</th><th title="1ヶ月まわしたらどこまで行くかの推定。まだ見ていない重い日ぶんを外挿している">予測</th><th title="上限に張り付いていた時間の割合">超過</th><th>月額</th><th></th></tr></thead>` +
      `<tbody>${rows}</tbody></table>` +
      advice +
      projMoney +
      weekly +
      `</div>`
    );
  }

  let lastQuota = null, lastCodex = null, lastTiers = null;

  function renderQuota(q, codex, tiers) {
    lastQuota = q; lastCodex = codex; lastTiers = tiers;
    const ultraBtn = document.getElementById("quota-ultra");
    if (ultraBtn) ultraBtn.classList.toggle("active", quotaUltra);
    const body = document.getElementById("quota-body");
    if (!body) return;
    const sinceEl = document.getElementById("quota-since");
    document.querySelectorAll(".qrange").forEach((b) => {
      b.classList.toggle("active", !!q && b.dataset.range === q.range);
    });
    const codexOn = !!(codex && codex.enabled);
    const codexBtn = document.getElementById("codex-toggle");
    if (codexBtn) codexBtn.classList.toggle("active", codexOn);

    if (!q) {
      body.innerHTML = `<div class="empty-msg">履歴を保存できません（storage 未初期化）</div>`;
      if (sinceEl) sinceEl.textContent = "";
      return;
    }
    if (sinceEl) sinceEl.textContent = q.since ? "収集 " + q.since + "〜" : "収集前";

    let html = "";
    if (!q.since) {
      html +=
        `<div class="qnote warn-note">まだ履歴がありません。使用率(%)の履歴はどちらの提供元も配信していないので、` +
        `<b>ここから貯め始めた分だけ</b>が後から見られます（過去には遡れません）。</div>`;
    }

    html += quotaCard("Claude", lastPlanName, lastPlanUsd, q.claude, q.points, "c", "");
    if (tiers) {
      html += tierTable(tiers.claude);
    }

    if (codexOn) {
      let live = "";
      if (codex.real) {
        const p = codex.real.primaryPct;
        const s = codex.real.secondaryPct;
        live =
          `現在 5h <b class="${utilClass(p)}">${fmtPct(p)}</b> / 週次 <b class="${utilClass(s)}">${fmtPct(s)}</b>` +
          `<span class="qsrc">${esc(codex.real.source === "http" ? "HTTP" : "app-server")}</span>`;
      } else {
        live = `<span class="qsrc">使用率を取得できません（codex login 済みか確認）</span>`;
      }
      html += quotaCard(
        "Codex",
        codex.plan ? codex.plan.name : "",
        codex.planMonthlyUsd || 0,
        q.codex,
        q.points,
        "x",
        live
      );
      if (tiers) {
        html += tierTable(tiers.codex);
      }
    } else {
      html += `<div class="qnote">Codex(ChatGPT) は未有効。上の「Codex」ボタンで有効化すると並べて比較できます。</div>`;
    }

    if (!quotaUltra) html +=
      `<div class="qnote">※ 枠消化率はサーバー実測の%、元取り倍率はローカルログのAPI単価換算。` +
      `Codex のローカルトークン数はプランのメーターと一致しない（モデル重み付け・キャッシュ・クラウド実行）ので倍率は参考値です。</div>`;

    body.innerHTML = html;
    applyBarHeights(body);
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
      const { workflows, usage, mcp, mcpProbe, mcpProbing, mcpProbeAtMs, mcpProbeIntervalMin, mcpChange, cost, monthly, planMonthlyUsd, planTaxIncluded, usdJpy, oauthUsageOn, notifyFlags, contextMax, recentProjects, todos, todoFlatIds, todoDefaultView, currentProject, plan, bgTasks, limits, resets, error, ccVersion, extVersion, generatedAt, codex, quota, tiers, agents, skillCandidates, routing } = msg.payload;
      lastContextMax = contextMax || 1000000;
      lastTodoFlatIds = todoFlatIds || [];
      if (todoView === null) todoView = todoDefaultView || "byProject"; // 初回は既定を採用
      applyViewToggle();
      renderBg(bgTasks || []);
      const planEl = document.getElementById("plan-badge");
      if (planEl) planEl.textContent = plan && plan.name ? plan.name : "";
      lastPlanName = plan && plan.name ? plan.name : "";
      lastPlanUsd = planMonthlyUsd || 0;
      lastPlanTaxIncl = !!planTaxIncluded;
      lastMonthlyCost = cost ? cost.monthly : null;
      lastUsdJpy = usdJpy || null;
      renderUsage(usage, limits, cost, resets, monthly);
      renderAgents(agents || []);
      renderSkills(skillCandidates || []);
      renderRouting(routing || null);
      renderCodexUsage(codex || null);
      renderQuota(quota || null, codex || null, tiers || null);
      // 一番上のボタンは Codex 表示の入口。ONなら「追加する」ではなく状態表示にする。
      const addBtn = document.getElementById("codex-add");
      if (addBtn) {
        const on = !!(codex && codex.enabled);
        addBtn.classList.toggle("active", on);
        addBtn.textContent = on ? "Codex 表示中" : "＋ Codex を追加";
        addBtn.title = on
          ? "クリックで Codex の表示をオフにする"
          : "Codex(ChatGPT) の使用量・プラン比較を表示する（初回は同意ダイアログ）";
      }
      // OAuth実測が未有効の時だけ「実測を有効化」導線を出す＋実測ボタンの状態
      const oauthCta = document.getElementById("oauth-cta");
      if (oauthCta) oauthCta.classList.toggle("hidden", !!oauthUsageOn);
      const realBtnEl = document.getElementById("usage-real");
      if (realBtnEl) realBtnEl.classList.toggle("active", !!oauthUsageOn);
      // 通知トグルの ON/OFF 表示を反映
      if (notifyFlags) {
        document.querySelectorAll(".ntoggle").forEach((b) => {
          b.classList.toggle("active", !!notifyFlags[b.dataset.key]);
        });
      }
      renderMcp(mcp, mcpProbe || {}, !!mcpProbing, mcpProbeAtMs || 0, mcpChange || {});
      // 間隔入力: 編集中(フォーカス中)でなければ保存値を反映
      const mcpIv = document.getElementById("mcp-interval");
      if (mcpIv && document.activeElement !== mcpIv) {
        mcpIv.value = String(mcpProbeIntervalMin != null ? mcpProbeIntervalMin : 0);
      }
      renderProjects(recentProjects);
      renderTodos(todos, currentProject);
      render(workflows || []);
      const d = new Date(generatedAt);
      const hm = d.getHours() + ":" + String(d.getMinutes()).padStart(2, "0");
      if (error) {
        statusEl.textContent = "エラー: " + error;
      } else {
        // 2行: 1行目=バージョン(Claude Code / Claude Monitor) / 2行目=更新時刻
        const vers = [];
        if (ccVersion) vers.push("Claude Code v" + ccVersion);
        if (extVersion) vers.push("Claude Monitor v" + extVersion);
        statusEl.innerHTML =
          (vers.length ? `<div class="foot-ver">${esc(vers.join(" ・ "))}</div>` : "") +
          `<div class="foot-time">更新 ${esc(hm)}</div>`;
      }
    }
  });

  applySectionOrder();
  applyOldOpen();
  applyViewMode();
  applySections();
  applyViewToggle();
  vscode.postMessage({ type: "refresh" });
})();
