(function () {
  const vscode = acquireVsCodeApi();
  const wfList = document.getElementById("wf-list");
  const statusEl = document.getElementById("status");

  document.getElementById("refresh").addEventListener("click", () => {
    vscode.postMessage({ type: "refresh" });
  });

  function esc(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    }[c]));
  }

  function renderWorkflows(workflows) {
    wfList.innerHTML = "";
    if (!workflows || workflows.length === 0) {
      const d = document.createElement("div");
      d.className = "empty-msg";
      d.textContent = "ワークフローはまだありません。";
      wfList.appendChild(d);
      return;
    }
    for (const wf of workflows) {
      const card = document.createElement("div");
      card.className = "wf " + wf.status;

      const head = document.createElement("div");
      head.className = "wf-head";
      head.innerHTML =
        `<span class="dot ${esc(wf.status)}"></span>` +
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
      const label =
        wf.status === "running"
          ? `実行中 ${wf.running}`
          : wf.status === "done"
          ? "完了"
          : "空";
      let html =
        `<span>${esc(label)}</span>` +
        `<span>${wf.finished}/${wf.started} (${wf.percent}%)</span>`;
      if (wf.refused > 0) html += `<span class="warn">refused ${wf.refused}</span>`;
      if (wf.errored > 0) html += `<span class="err">error ${wf.errored}</span>`;
      meta.innerHTML = html;
      card.appendChild(meta);

      wfList.appendChild(card);
    }
  }

  window.addEventListener("message", (event) => {
    const msg = event.data;
    if (msg.type === "data") {
      const { workflows, error, generatedAt } = msg.payload;
      renderWorkflows(workflows);
      const t = new Date(generatedAt).toLocaleTimeString();
      statusEl.textContent = error
        ? "エラー: " + error
        : "更新 " + t + " ・ WF " + (workflows ? workflows.length : 0) + " 件";
    }
  });

  // 初回ロード時にも要求
  vscode.postMessage({ type: "refresh" });
})();
