(function () {
  const vscode = acquireVsCodeApi();
  const runningList = document.getElementById("wf-running");
  const doneWrap = document.getElementById("wf-done-wrap");
  const doneToggle = document.getElementById("wf-done-toggle");
  const doneBody = document.getElementById("wf-done-body");
  const doneCaret = document.getElementById("wf-done-caret");
  const doneCount = document.getElementById("wf-done-count");
  const tiles = document.getElementById("wf-tiles");
  const detail = document.getElementById("wf-detail");
  const statusEl = document.getElementById("status");

  // 折りたたみ状態と選択中タイルを永続化
  const prev = vscode.getState() || {};
  let doneOpen = !!prev.doneOpen;
  let selectedId = prev.selectedId || null;
  let lastDone = []; // 直近の完了WF配列（詳細描画用）

  document.getElementById("refresh").addEventListener("click", () => {
    vscode.postMessage({ type: "refresh" });
  });

  doneToggle.addEventListener("click", () => {
    doneOpen = !doneOpen;
    saveState();
    applyDoneOpen();
  });

  function saveState() {
    vscode.setState({ doneOpen, selectedId });
  }

  function applyDoneOpen() {
    doneBody.style.display = doneOpen ? "block" : "none";
    doneCaret.textContent = doneOpen ? "▾" : "▸";
  }

  function esc(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    }[c]));
  }

  function timeStr(ms) {
    try {
      return new Date(ms).toLocaleString();
    } catch (e) {
      return "";
    }
  }

  function badges(wf) {
    let h = "";
    if (wf.refused > 0) h += `<span class="warn">refused ${wf.refused}</span>`;
    if (wf.errored > 0) h += `<span class="err">error ${wf.errored}</span>`;
    return h;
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

      const head = document.createElement("div");
      head.className = "wf-head";
      head.innerHTML =
        `<span class="dot running"></span>` +
        `<span class="wf-id" title="${esc(wf.id)}">${esc(wf.id)}</span>` +
        `<span class="wf-proj" title="${esc(wf.projectDir)}">${esc(wf.projectDir)}</span>`;
      card.appendChild(head);

      const bar = document.createElement("div");
      bar.className = "bar";
      const fill = document.createElement("span");
      fill.style.width = wf.percent + "%";
      bar.appendChild(fill);
      card.appendChild(bar);

      const meta = document.createElement("div");
      meta.className = "meta";
      meta.innerHTML =
        `<span>実行中 ${wf.running}</span>` +
        `<span>${wf.finished}/${wf.started} (${wf.percent}%)</span>` +
        badges(wf);
      card.appendChild(meta);

      runningList.appendChild(card);
    }
  }

  // ---- 完了: 四角タイルを横並び ----
  function renderTiles(items) {
    lastDone = items;
    tiles.innerHTML = "";
    doneCount.textContent = items.length;
    doneWrap.style.display = items.length === 0 ? "none" : "block";

    // 選択中IDが消えたらクリア
    if (selectedId && !items.some((w) => w.id === selectedId)) {
      selectedId = null;
      saveState();
    }

    for (const wf of items) {
      const tile = document.createElement("button");
      tile.className =
        "tile " + (wf.status === "empty" ? "empty" : "done") +
        (wf.id === selectedId ? " selected" : "");
      tile.title = wf.id + " / " + wf.projectDir;
      const flag =
        wf.errored > 0 ? `<span class="tile-flag err">!</span>` :
        wf.refused > 0 ? `<span class="tile-flag warn">⊘</span>` : "";
      tile.innerHTML =
        `<span class="dot ${wf.status === "empty" ? "empty" : "done"}"></span>` +
        `<span class="tile-id">${esc(shortId(wf.id))}</span>` +
        flag;
      tile.addEventListener("click", () => selectTile(wf.id));
      tiles.appendChild(tile);
    }
    renderDetail();
  }

  function shortId(id) {
    // wf_3e56fe99-34f -> 3e56fe99
    const m = String(id).replace(/^wf_/, "");
    return m.length > 10 ? m.slice(0, 10) : m;
  }

  function selectTile(id) {
    selectedId = selectedId === id ? null : id; // 再クリックで閉じる
    saveState();
    // タイルの選択状態を更新
    for (const el of tiles.querySelectorAll(".tile")) {
      el.classList.remove("selected");
    }
    renderTiles(lastDone);
  }

  function renderDetail() {
    if (!selectedId) {
      detail.style.display = "none";
      detail.innerHTML = "";
      return;
    }
    const wf = lastDone.find((w) => w.id === selectedId);
    if (!wf) {
      detail.style.display = "none";
      return;
    }
    detail.style.display = "block";
    detail.innerHTML =
      `<div class="detail-head">` +
      `<span class="dot ${wf.status === "empty" ? "empty" : "done"}"></span>` +
      `<span class="wf-id">${esc(wf.id)}</span>` +
      `</div>` +
      `<div class="detail-row"><span>プロジェクト</span><b>${esc(wf.projectDir)}</b></div>` +
      `<div class="detail-row"><span>状態</span><b>${wf.status === "empty" ? "空" : "完了"}</b></div>` +
      `<div class="detail-row"><span>エージェント</span><b>${wf.finished}/${wf.started} (${wf.percent}%)</b></div>` +
      `<div class="detail-row"><span>refused</span><b>${wf.refused}</b></div>` +
      `<div class="detail-row"><span>error</span><b>${wf.errored}</b></div>` +
      `<div class="detail-row"><span>最終更新</span><b>${esc(timeStr(wf.mtimeMs))}</b></div>`;
  }

  function render(workflows) {
    const running = workflows.filter((w) => w.status === "running");
    const finished = workflows.filter((w) => w.status !== "running");
    renderRunning(running);
    renderTiles(finished);
    applyDoneOpen();
  }

  window.addEventListener("message", (event) => {
    const msg = event.data;
    if (msg.type === "data") {
      const { workflows, error, generatedAt } = msg.payload;
      render(workflows || []);
      const t = new Date(generatedAt).toLocaleTimeString();
      const running = (workflows || []).filter((w) => w.status === "running").length;
      statusEl.textContent = error
        ? "エラー: " + error
        : "更新 " + t + " ・ 実行中 " + running + " / 全 " + (workflows ? workflows.length : 0);
    }
  });

  applyDoneOpen();
  vscode.postMessage({ type: "refresh" });
})();
