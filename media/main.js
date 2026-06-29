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
  const projList = document.getElementById("proj-list");
  const statusEl = document.getElementById("status");

  const RECENT_N = 8; // 直近これ件数は常時タイル表示、残りは「古い履歴」へ畳む

  const prev = vscode.getState() || {};
  let oldOpen = !!prev.oldOpen;
  let selectedId = prev.selectedId || null;
  // 使用量の表示モード: "full"(詳細) → "compact"(簡易) → "ultra"(超簡易)
  let viewMode = prev.viewMode || (prev.compact ? "compact" : "full");
  let lastUsage = null, lastLimits = null, lastCost = null;
  let allDone = []; // 完了系（running以外）の全配列

  document.getElementById("refresh").addEventListener("click", () => {
    vscode.postMessage({ type: "refresh" });
  });

  const calBtn = document.getElementById("calibrate");
  if (calBtn) {
    calBtn.addEventListener("click", () => {
      vscode.postMessage({ type: "calibrate" });
    });
  }

  function setMode(target) {
    // 同じボタンを再度押したら full に戻す（トグル動作）
    viewMode = viewMode === target ? "full" : target;
    saveState();
    applyViewMode();
    renderUsage(lastUsage, lastLimits, lastCost);
  }
  if (modeCompactBtn) modeCompactBtn.addEventListener("click", () => setMode("compact"));
  if (modeUltraBtn) modeUltraBtn.addEventListener("click", () => setMode("ultra"));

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
    vscode.setState({ oldOpen, selectedId, viewMode });
  }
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
  function gauge(used, limit, windowHours, rate) {
    if (!limit || limit <= 0) {
      return `<div class="usage-sub">上限未設定（設定で推定値を入れるとゲージ表示）</div>`;
    }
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
      `<div class="gauge-row"><span>${fmtTokens(used)} / ~${fmtTokens(limit)}</span><span>${pct}%</span></div>` +
      `<div class="proj-row">${proj}</div>`
    );
  }

  function fmtCost(c) {
    if (c == null) return "";
    if (c >= 100) return "$" + c.toFixed(0);
    if (c >= 1) return "$" + c.toFixed(2);
    return "$" + c.toFixed(3);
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

  function renderUsage(u, limits, cost) {
    lastUsage = u; lastLimits = limits; lastCost = cost;
    if (!u) { usageBody.innerHTML = `<div class="empty-msg">集計中…</div>`; return; }
    limits = limits || {};
    cost = cost || {};
    const rate = u.ratePerHour || 0;

    if (viewMode === "ultra") {
      usageBody.innerHTML =
        `<div class="ultra-rate">レート ${fmtTokens(rate)}/時（実効）</div>` +
        ultraLine("5h", u.window5h.effective, limits.limit5h, 5, rate) +
        ultraLine("週", u.weekly.effective, limits.limitWeekly, 7 * 24, rate);
      applyBarWidths(usageBody);
      return;
    }

    let resetSub = "";
    if (u.oldestInWindowMs) {
      const left = u.oldestInWindowMs + 5 * 3600 * 1000 - Date.now();
      if (left > 0) resetSub = "最古分のリセットまで 約" + fmtDuration(left / 3600000);
    }

    const rateLine = `<div class="rate-line" title="cache読込を除く実効トークン">消費レート: <b>${fmtTokens(rate)}/時</b>（直近1h・実効）</div>`;

    usageBody.innerHTML =
      rateLine +
      bucketBlock("5時間窓", u.window5h, {
        sub: resetSub,
        cost: cost.window5h,
        gauge: gauge(u.window5h.effective, limits.limit5h, 5, rate),
      }) +
      bucketBlock("週間 (直近7日)", u.weekly, {
        cost: cost.weekly,
        gauge: gauge(u.weekly.effective, limits.limitWeekly, 7 * 24, rate),
      });
    applyBarWidths(usageBody);
  }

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
      const { workflows, usage, mcp, cost, recentProjects, limits, error, generatedAt } = msg.payload;
      renderUsage(usage, limits, cost);
      renderMcp(mcp);
      renderProjects(recentProjects);
      render(workflows || []);
      const t = new Date(generatedAt).toLocaleTimeString();
      const running = (workflows || []).filter((w) => w.status === "running").length;
      statusEl.textContent = error
        ? "エラー: " + error
        : "更新 " + t + " ・ 実行中 " + running + " / 全 " + (workflows ? workflows.length : 0);
    }
  });

  applyOldOpen();
  applyViewMode();
  vscode.postMessage({ type: "refresh" });
})();
