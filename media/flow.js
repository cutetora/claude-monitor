// Flow パネルの描画。拡張側から 0.4 秒ごとに変化のあった時だけ snapshot が届く。
// 新しいイベント（起動・完了・相談・作業終了）を検出して、線の上に光の点を走らせる。
(function () {
  const vscode = acquireVsCodeApi();
  const COL = { sonnet: "#ff9a62", haiku: "#6ea8ff", opus: "#b18cff", fable: "#ff7eb6", unity: "#d9dce8", codex: "#ffd24a", sched: "#a3e635", git: "#f05133", other: "#9aa1b2", ok: "#4fe3a1", ng: "#ff6b81", warn: "#ffc562" };
  const INITIAL = { sonnet: "S", haiku: "H", opus: "O", fable: "F", unity: "U", codex: "C", sched: "T", git: "G", other: "?" };
  const FAMS = ["sonnet", "haiku", "opus", "fable", "other"];
  // キャラが持っていない表情は近いものに寄せる（Opus には run/fail が無い等）
  const FALLBACK = { run: ["run", "read", "wait"], read: ["read", "run"], think: ["think", "read"], done: ["done"], fail: ["fail", "think"], idle: ["idle"], wait: ["wait", "think", "idle"], ask: ["ask", "wait", "think"] };
  const NS = "http://www.w3.org/2000/svg";
  const CIRC = 2 * Math.PI * 48;

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

  document.getElementById("app").innerHTML = `
  <header>
    <div class="brand"><span class="eyebrow">CLAUDE MONITOR · FLOW</span><span class="title" id="title">—</span></div>
    <span class="live" id="live"><i></i><span id="liveTxt">idle</span></span>
    <div class="segb dens" id="dens" role="group" aria-label="表示の密度">
      ${[["auto", "自動"], ["std", "標準"], ["compact", "簡略"], ["min", "最小"]].map(([k, l]) => `<button type="button" data-d="${k}">${l}</button>`).join("")}
    </div>
  </header>
  <div class="stage" id="stage">
    <svg id="wires"></svg>
    <div class="left">
      <section class="card" id="usage">
        <div class="row"><span class="label">5h limit</span><span class="chip" id="lvl"><i></i><span>—</span></span></div>
        <div class="donut-wrap">
          <div class="donut">
            <svg viewBox="0 0 120 120"><circle class="trk" cx="60" cy="60" r="48"/>
              ${FAMS.map((f) => `<circle class="seg ${f}" id="seg-${f}" cx="60" cy="60" r="48"/>`).join("")}
            </svg>
            <div class="ctr"><div><b id="u5">—</b><span id="u5sub">使用済み</span></div></div>
          </div>
          <div class="leg" id="leg">
            ${["sonnet", "haiku", "opus", "fable"].map((f) => `<div id="leg-${f}"><i class="sw-${f}"></i>${f[0].toUpperCase() + f.slice(1)}<b>0%</b></div>`).join("")}
          </div>
        </div>
        <div class="reset"><span>リセットまで</span><b id="resetIn">—</b></div>
        <div class="wk">
          <div class="wkdonut"><svg viewBox="0 0 44 44"><circle class="trk" cx="22" cy="22" r="17"/><circle class="val" id="wkVal" cx="22" cy="22" r="17"/></svg><b id="wkPct">—</b></div>
          <div class="wkt"><span class="label">1週間</span><span id="wkReset">—</span></div>
        </div>
        <div class="note" id="usageNote">内訳はログからの推定</div>
      </section>
      <section class="card save quiet" id="saveCard">
        <button type="button" class="save-h" id="saveBtn" aria-expanded="false" title="全部を基準のモデルでやった場合との差（目安）">
          <span class="label">節約</span><b id="saveMain">—</b><span class="save-sub" id="saveSub"></span><i class="caret"></i>
        </button>
        <div class="save-body">
          <div class="save-row"><span>直近5時間</span><b id="saveW">—</b><span id="saveWp"></span></div>
          <div class="save-row"><span>このセッション</span><b id="saveS">—</b><span id="saveSp"></span></div>
          <ul class="save-parts" id="saveParts"></ul>
          <div class="note" id="saveNote"></div>
        </div>
      </section>
      <div class="card auto-card" id="schedCard">
        <div class="ava bust" id="avaSched"></div>
        <div class="eb">
          <div class="row"><span class="chip" id="schedChip"><i></i><span>定期実施</span></span><span class="gstate" id="schedState">—</span></div>
          <div class="gline" id="schedLine">—</div>
          <div class="gline dim" id="schedLine2"></div>
          <div class="btns" id="schedBtns"></div>
          <div class="note" id="schedFlash"></div>
        </div>
      </div>

      <section class="card" id="opus">
        <div class="tabs" role="tablist" aria-label="Opus">
          <button type="button" role="tab" data-tab="consult" class="on">相談役<i class="dot"></i></button>
          <button type="button" role="tab" data-tab="advisor">advisor<i class="dot"></i></button>
          <button type="button" class="compactbtn" id="opusCompact" title="簡略表示の切り替え" aria-pressed="false">簡略</button>
        </div>
        <div class="pane" id="consult">
        <div class="adv-top">
          <div class="ava bust" id="avaCons"></div>
          <div class="who"><span><span class="chip" id="consChip"><i></i><span>相談役</span></span></span><span class="adv-state" id="consState">—</span></div>
        </div>
        <div class="effort" id="effort" role="group" aria-label="相談役の深さ">
          <span class="label">深さ</span>
          <div class="segb">${["low", "medium", "high", "xhigh", "max"].map((l) => `<button type="button" data-lv="${l}">${l}</button>`).join("")}</div>
        </div>
        <div class="effort" id="cmodel" role="group" aria-label="相談役のモデル">
          <span class="label">モデル</span>
          <div class="segb">${[["opus", "Opus"], ["fable", "Fable"]].map(([k, l]) => `<button type="button" data-md="${k}">${l}</button>`).join("")}</div>
        </div>
        <div class="metrics">
          <div class="metric"><b id="consCalls">0</b><span>相談</span></div>
          <div class="metric"><b id="consTok">0k</b><span>トークン</span></div>
          <div class="metric"><b id="consCost">—</b><span>概算</span></div>
        </div>
        <ul class="calls" id="consList"></ul>
        <div class="note" id="consNote"></div>
        </div>
        <div class="pane" id="advisor">
        <div class="adv-top">
          <div class="ava bust" id="avaAdv"></div>
          <div class="who"><span><span class="chip" id="advChip"><i></i><span>advisor</span></span></span><span class="adv-state" id="advState">—</span></div>
        </div>
        <div class="advctl"><button class="btn" id="advBtn" type="button">有効化…</button><span class="note" id="advNote"></span></div>
        <div class="metrics">
          <div class="metric"><b id="advCalls">0</b><span>相談</span></div>
          <div class="metric"><b id="advTok">0k</b><span>読込</span></div>
          <div class="metric"><b id="advCost">—</b><span>概算</span></div>
        </div>
        <ul class="calls" id="calls"></ul>
        </div>
      </section>
    </div>
    <div class="center">
      <div class="card" id="main">
        <div class="ava" id="avaMain"></div>
        <div class="body">
          <div class="row"><span class="chip" id="mainChip"><i></i><span>—</span></span><span class="label">Main</span></div>
          <div class="task" id="mainTask">—</div>
          <div class="stats"><span>ctx <b id="ctx">—</b></span><span>tools <b id="tools">0</b></span><span>⏱ <b id="elapsed">—</b></span></div>
        </div>
      </div>
      <div class="subs-wrap"><span class="more" id="more"></span><div class="subs" id="subs"></div></div>
      <div class="ext-wrap"><span class="label">External</span>
        <div class="ext">
          <div class="card ext-card idle" id="extUnity"><div class="ava bust"></div><div class="eb"><div class="nm">Unity</div><div class="desc"> </div><span class="pill">idle</span></div></div>
          <div class="card ext-card idle" id="extCodex"><div class="ava bust"></div><div class="eb"><div class="nm">Codex</div><div class="desc"> </div><span class="pill">idle</span></div></div>
        </div>
      </div>
      <div class="card" id="back"><span class="label">Return</span><div class="task" id="backTxt">—</div></div>
      <div class="ext-wrap auto-wrap"><span class="label">Automation</span>
        <div class="autos">
          <div class="card auto-card" id="gitCard">
            <div class="ava bust" id="avaGit"></div>
            <div class="eb">
              <div class="row"><span class="chip" id="gitChip"><i></i><span>Git</span></span><span class="gstate" id="gitState">—</span></div>
              <div class="gline" id="gitLine">—</div>
              <div class="gline dim" id="gitLine2"></div>
              <div class="btns"><button class="btn" id="gitCommitBtn" type="button">コミットを承認…</button><button class="btn" id="gitPushBtn" type="button">pushを承認…</button></div>
              <div class="note" id="gitFlash"></div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
  <section class="panel">
    <div class="panel-h"><span class="label">Session log</span><span class="label" id="clock"></span></div>
    <ul id="log"></ul>
    <div class="statusbar">
      <span class="stat">sub <b id="sbN">0</b></span>
      <span class="stat">advisor <b id="sbA">0</b></span>
      <span class="stat">5h <b id="sb5">—</b></span>
    </div>
  </section>`;

  // ===== 見た目の設定（タブ・簡略・密度）。webview の state に覚えておく =====
  const saved = (() => { try { return vscode.getState() || {}; } catch { return {}; } })();
  const ui = { tab: saved.tab === "advisor" ? "advisor" : "consult", compact: !!saved.compact, saveOpen: !!saved.saveOpen, dens: ["auto", "std", "compact", "min"].includes(saved.dens) ? saved.dens : "auto" };
  const saveUi = () => { try { vscode.setState({ ...(vscode.getState() || {}), ...ui }); } catch { /* 覚えられなくても動く */ } };
  // 自動: 標準 → 簡略 → 最小の順に、実際に描いて高さを測り、画面に収まる最初のものを選ぶ（どれも収まらなければ最小）
  function fitDensity() {
    const H = window.innerHeight;
    // 測るために密度を順に切り替えるので、その間は CSS のトランジションを止める。
    // 止めないと、作りたてのボタンなどが「標準→簡略」の大きさへ縮む動きが2秒ごとに見えて、画面がビクッと揺れる
    document.body.classList.add("fitting");
    try {
      for (const d of ["std", "compact", "min"]) {
        document.body.dataset.density = d;
        if (document.querySelector(".wrap").getBoundingClientRect().height <= H) return d;
      }
      return "min";
    } finally {
      document.body.classList.remove("fitting");
    }
  }
  let lastFit = 0;
  function applyUi() {
    document.querySelectorAll("#opus .tabs [data-tab]").forEach((b) => b.classList.toggle("on", b.dataset.tab === ui.tab));
    $("consult").classList.toggle("show", ui.tab === "consult");
    $("advisor").classList.toggle("show", ui.tab === "advisor");
    $("opus").classList.toggle("compact", ui.compact);
    $("opusCompact").setAttribute("aria-pressed", String(ui.compact));
    $("saveCard").classList.toggle("open", ui.saveOpen);
    $("saveBtn").setAttribute("aria-expanded", String(ui.saveOpen));
    document.body.dataset.density = ui.dens === "auto" ? fitDensity() : ui.dens;
    document.querySelectorAll("#dens [data-d]").forEach((b) => b.classList.toggle("on", b.dataset.d === ui.dens));
    requestAnimationFrame(drawWires);
  }
  document.querySelectorAll("#opus .tabs [data-tab]").forEach((b) => b.addEventListener("click", () => { ui.tab = b.dataset.tab; saveUi(); applyUi(); }));
  $("saveBtn").addEventListener("click", () => { if ($("saveCard").classList.contains("quiet")) return; ui.saveOpen = !ui.saveOpen; saveUi(); applyUi(); });
  $("opusCompact").addEventListener("click", () => { ui.compact = !ui.compact; saveUi(); applyUi(); });
  document.querySelectorAll("#dens [data-d]").forEach((b) => b.addEventListener("click", () => { ui.dens = b.dataset.d; saveUi(); applyUi(); }));
  window.addEventListener("resize", () => { if (ui.dens === "auto") applyUi(); });

  // ===== サブのカード（3枠を作り回す）=====
  const slots = [0, 1, 2].map(() => {
    const el = document.createElement("div");
    el.className = "card sub idle";
    el.innerHTML = `<div class="ring"><svg viewBox="0 0 80 80"><circle class="trk" cx="40" cy="40" r="36"/><circle class="val" cx="40" cy="40" r="36"/></svg><div class="ava bust"></div></div>
      <div class="nm">空き</div><div class="eff"></div><div class="desc"> </div><span class="pill">idle</span>`;
    $("subs").appendChild(el);
    return { el, ref: "" };
  });

  // ===== キャラ =====
  let chara = {};
  function setAva(el, fam, st) {
    const bust = el.classList.contains("bust");
    const c = chara[fam] || {};
    let src = null;
    for (const cand of [...(FALLBACK[st] || [st]), "idle"]) {
      src = (bust && c[cand + "_bust"]) || c[cand];
      if (src) break;
    }
    el.style.setProperty("--ac", COL[fam] || COL.other);
    const key = src || `ph:${fam}`;
    if (el.dataset.k !== key) {
      el.dataset.k = key;
      el.innerHTML = src ? `<img alt="">` : `<div class="ph">${INITIAL[fam] || "?"}</div>`;
      if (src) el.firstChild.src = src;
      el.insertAdjacentHTML("beforeend", `<span class="bubble">…</span>`);
      el.dataset.st = "";
    }
    // 同じ表情を毎回入れ直すとアニメが最初からになるので、変わった時だけ
    if (el.dataset.st !== st) {
      el.removeAttribute("data-st");
      void el.offsetWidth;
      el.dataset.st = st;
    }
  }

  // ===== 配線 =====
  const svg = $("wires");
  let paths = {};
  function rel(el) {
    const r = el.getBoundingClientRect(), s = $("stage").getBoundingClientRect();
    return { x: r.left - s.left, y: r.top - s.top, w: r.width, h: r.height };
  }
  function drawWires() {
    svg.innerHTML = `<defs><filter id="glow" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="3.5" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter><marker id="arr" viewBox="0 0 6 6" refX="3" refY="3" markerWidth="6" markerHeight="6" markerUnits="userSpaceOnUse" orient="auto-start-reverse"><path d="M0,0.5 L5.5,3 L0,5.5 z" fill="${COL.opus}"/></marker></defs>`;
    paths = {};
    // opts.link: 往復の線（メイン⇄相談役）。実線・太め・両端に矢印、流れる点は付けない（向きを持たない）
    const add = (id, d, color, dashed, opts = {}) => {
      const base = document.createElementNS(NS, "path");
      const w = opts.link ? 1.8 : 1.25, o = opts.link ? 0.6 : dashed ? 0.35 : 0.22;
      base.setAttribute("d", d); base.setAttribute("fill", "none"); base.setAttribute("stroke", color);
      base.setAttribute("stroke-width", w); base.setAttribute("stroke-opacity", o);
      base.dataset.w = w; base.dataset.o = o;
      if (dashed && !opts.link) base.setAttribute("stroke-dasharray", "2 6");
      if (opts.link && opts.arrows) { base.setAttribute("marker-start", "url(#arr)"); base.setAttribute("marker-end", "url(#arr)"); }
      svg.appendChild(base);
      paths[id] = base;
      if (opts.label) {
        const t = document.createElementNS(NS, "text");
        t.setAttribute("x", opts.label.x); t.setAttribute("y", opts.label.y); t.setAttribute("text-anchor", opts.label.anchor || "middle");
        t.setAttribute("fill", color); t.setAttribute("fill-opacity", 0.85); t.setAttribute("font-size", 9.5);
        t.setAttribute("font-family", "ui-monospace,Consolas,monospace"); t.textContent = opts.label.text;
        svg.appendChild(t);
      }
      if (opts.link) return;
      const flow = document.createElementNS(NS, "path");
      flow.setAttribute("d", d); flow.setAttribute("fill", "none"); flow.setAttribute("stroke", color);
      flow.setAttribute("stroke-width", 1.25); flow.setAttribute("stroke-opacity", 0.5);
      flow.setAttribute("stroke-dasharray", "1 23"); flow.style.animation = "flow 1.6s linear infinite";
      svg.appendChild(flow);
    };
    const m = rel($("main")), b = rel($("back")), a = rel($("opus")), cs = a;
    // 狭い幅かは、CSS の実際の列数で決める（幅の数字で決めると、CSS の切り替え幅（コンテナ700px）とずれて、
    // 1列に積まれているのに2列用の線を引いてしまう）
    const narrow = getComputedStyle($("stage")).gridTemplateColumns.trim().split(/\s+/).length < 2;
    const mx = m.x + m.w / 2, my = m.y + m.h, bx = b.x + b.w / 2, k = narrow ? 22 : 34;
    const subsR = rel($("subs"));
    const backShown = $("back").offsetParent !== null;
    // 戻りの線: 各サブの真下へ下ろし、サブの列のすぐ下の横線で中央に集め、中央の細い通路を通って「戻り」へ入る。
    // 外部の箱は左右に分けてあるので、中央の通路には何も置かれない（カードと線が重ならない）
    const busY = subsR.y + subsR.h + 10;
    const rr = 7;
    slots.forEach((s, i) => {
      const r = rel(s.el), sx = r.x + r.w / 2;
      add("down" + i, `M${mx},${my} C${mx},${my + k} ${sx},${r.y - k} ${sx},${r.y}`, COL.haiku);
      if (!backShown) return; // 最小表示では「戻り」のカードを隠す。位置が取れないので、戻りの線も引かない
      const y0 = r.y + r.h, dir = sx < bx - 1 ? 1 : sx > bx + 1 ? -1 : 0;
      const d = dir === 0
        ? `M${sx},${y0} L${sx},${b.y}`
        : `M${sx},${y0} L${sx},${busY - rr} Q${sx},${busY} ${sx + dir * rr},${busY} L${bx - dir * rr},${busY} Q${bx},${busY} ${bx},${busY + rr} L${bx},${b.y}`;
      add("up" + i, d, COL.ok);
    });
    // 外部の箱へは、サブの列の左右の余白（センターの内側の余白）を通って降りる（Unity は左、Codex は右）
    const ctr = rel(document.querySelector(".center"));
    const padL = parseFloat(getComputedStyle(document.querySelector(".center")).paddingLeft) || 0;
    const ey = m.y + m.h * 0.7;
    const eu = $("extUnity"), ec = $("extCodex");
    if (!eu.classList.contains("mini")) {
      const u = rel(eu), gx = ctr.x + padL / 2, uy = u.y + u.h / 2;
      add("ext-unity", `M${m.x},${ey} L${gx + rr},${ey} Q${gx},${ey} ${gx},${ey + rr} L${gx},${uy - rr} Q${gx},${uy} ${gx + rr},${uy} L${u.x},${uy}`, COL.unity, true);
    }
    if (!ec.classList.contains("mini")) {
      const c2 = rel(ec), gx = ctr.x + ctr.w - padL / 2, cy2 = c2.y + c2.h / 2;
      add("ext-codex", `M${m.x + m.w},${ey} L${gx - rr},${ey} Q${gx},${ey} ${gx},${ey + rr} L${gx},${cy2 - rr} Q${gx},${cy2} ${gx - rr},${cy2} L${c2.x + c2.w},${cy2}`, COL.codex, true);
    }
    // メイン⇄相談役の線。狭い時は上下に並ぶ（線は短い）ので1本、広い時は左の列から「相談役」「advisor」の2本を折れ線で引く。
    // 折れ線の通り道は左の列とセンターの間の余白。2本が交差しないよう、上から出る線を内側の通り道・上の高さへ入れる
    if (narrow) {
      const x0 = a.x + a.w / 2, y0 = a.y + a.h, gap = m.y - y0;
      const tall = gap >= 12; // 簡略表示では間が狭いので、矢印とラベルは付けない
      add("adv", `M${x0},${y0} C${x0},${y0 + gap * 0.4} ${mx},${m.y - gap * 0.4} ${mx},${m.y}`, COL.opus, true, { link: true, arrows: tall, label: gap >= 16 ? { x: mx + 8, y: y0 + gap / 2 + 3, anchor: "start", text: "相談" } : null });
      paths.cons = paths.adv;
    } else {
      const lane = a.x + a.w + Math.max(12, (m.x - (a.x + a.w)) * 0.18); // 左の列のすぐ右の余白（センターの Unity の線より左）
      const elbow = (id, sy, lx, ty, text) => {
        const dirY = ty < sy ? -1 : 1, r2 = Math.min(rr, Math.abs(ty - sy) / 2);
        // ラベルは、折れ線の通り道（lx）と重ならない時だけ出す（メインの左の余白が狭い幅だと、左の列のカードにはみ出す）
        const tw = [...text].reduce((w, ch) => w + (ch.charCodeAt(0) < 256 ? 5.8 : 9.5), 0);
        const fits = m.x - 8 - tw > lx + 8;
        add(id, `M${a.x + a.w},${sy} L${lx - r2},${sy} Q${lx},${sy} ${lx},${sy + dirY * r2} L${lx},${ty - dirY * r2} Q${lx},${ty} ${lx + r2},${ty} L${m.x},${ty}`, COL.opus, true, { link: true, arrows: true, label: fits ? { x: m.x - 8, y: ty - 4, anchor: "end", text } : null });
      };
      elbow("adv", a.y + 34, lane - 5, m.y + m.h * 0.28, "advisor");
      elbow("cons", a.y + 56, lane + 5, m.y + m.h * 0.5, "相談役");
    }
  }
  // rev=true は逆向き（メイン→相談役）。相談役を呼んだ時は逆向き、助言が返った時は順向き（相談役→メイン）で光らせる
  function pulse(id, color, dur = 950, rev = false) {
    const p0 = paths[id];
    if (!p0) return;
    const n = 7;
    const dots = [...Array(n)].map((_, j) => {
      const c = document.createElementNS(NS, "circle");
      c.setAttribute("r", j ? Math.max(1, 3.6 - j * 0.45) : 4.2); c.setAttribute("fill", color);
      c.setAttribute("opacity", j ? (1 - j / n) * 0.7 : 1);
      if (!j) c.setAttribute("filter", "url(#glow)");
      return c;
    });
    const start = performance.now();
    (function step(now) {
      // リサイズで配線が引き直されても、今の path を追う
      const p = paths[id] || p0, L = p.getTotalLength();
      const k = Math.min(1, (now - start) / dur), e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
      p.setAttribute("stroke-opacity", 0.75); p.setAttribute("stroke-width", 2);
      dots.forEach((c, j) => {
        const f = Math.max(0, e - j * 0.018);
        const pt = p.getPointAtLength((rev ? 1 - f : f) * L);
        c.setAttribute("cx", pt.x); c.setAttribute("cy", pt.y);
        if (!c.isConnected) svg.appendChild(c);
      });
      if (k < 1) requestAnimationFrame(step);
      else {
        dots.forEach((c) => c.remove());
        p.setAttribute("stroke-opacity", p.dataset.o || 0.22);
        p.setAttribute("stroke-width", p.dataset.w || 1.25);
      }
    })(start);
  }

  // ===== 表示用の小物 =====
  function modelLabel(m) {
    const x = /(opus|sonnet|haiku|fable)-(\d+)-(\d+)/i.exec(m || "");
    if (x) return x[1][0].toUpperCase() + x[1].slice(1).toLowerCase() + " " + x[2] + "." + x[3];
    return m || "—";
  }
  const kTok = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : Math.round(n / 1000) + "k");
  const hhmmss = (ms) => new Date(ms).toTimeString().slice(0, 8);
  function dur(ms) {
    if (!(ms >= 0)) return "—";
    const s = Math.floor(ms / 1000);
    if (s < 60) return s + "s";
    if (s < 3600) return Math.floor(s / 60) + "m" + String(s % 60).padStart(2, "0");
    return Math.floor(s / 3600) + "h" + String(Math.floor((s % 3600) / 60)).padStart(2, "0");
  }
  function setChip(el, fam, text) {
    el.style.setProperty("--c", COL[fam] || COL.other);
    el.lastElementChild.textContent = text;
  }
  const famOf = (m) => {
    const s = (m || "").toLowerCase();
    return FAMS.find((f) => s.includes(f)) || "other";
  };
  function eventColor(e) {
    switch (e.kind) {
      case "subdone": return e.who === "opus-advisor" ? COL.opus : COL.ok;
      case "end": return COL.ok;
      case "subfail": return COL.ng;
      case "advisor": return COL.opus;
      case "unity": return COL.unity;
      case "spawn": return e.who === "opus-advisor" ? COL.opus : COL.haiku;
      case "prompt": return "#eceef4";
      case "notice": return COL.other;
      default: return COL[e.family] || COL.other;
    }
  }

  // ===== 描画 =====
  let snap = null, recvAt = 0, lastEventId = -1, advBusyUntil = 0;
  const advTimers = [];
  const pendingSpawn = new Map();

  function render() {
    if (!snap) return;
    const now = snap.now + (Date.now() - recvAt);
    chara = snap.chara || {};
    const main = snap.main;
    $("clock").textContent = hhmmss(now);
    $("title").textContent = snap.session ? snap.session.title || snap.session.project : "セッションなし";

    // --- メイン ---
    const mf = main ? main.family : "other";
    $("main").style.setProperty("--c", COL[mf]);
    setChip($("mainChip"), mf, main ? modelLabel(main.model) + (main.effort ? " · " + main.effort : "") : "—");
    const running = main && main.turn === "run";
    $("main").classList.toggle("active", !!running);
    $("live").classList.toggle("on", !!running);
    $("liveTxt").textContent = running ? "working" : main && main.turn === "end" ? "done" : "idle";
    let task = "Claude Code のセッションが見つからない（直近1時間）";
    if (main) task = running ? main.lastTool || "考え中…" : main.turn === "end" ? "作業終了 ✓" : "待機中";
    $("mainTask").textContent = task;
    $("ctx").textContent = main && main.ctxTokens ? kTok(main.ctxTokens) : "—";
    $("tools").textContent = main ? main.toolCalls : 0;
    $("elapsed").textContent = !main || !main.turnStartedAt ? "—" : running ? dur(now - main.turnStartedAt) : main.endedAt ? dur(main.endedAt - main.turnStartedAt) : "—";
    const recentEnd = main && main.turn === "end" && now - main.endedAt < 60000;
    setAva($("avaMain"), mf, running ? "run" : recentEnd ? "done" : "idle");

    // --- 戻り ---
    const fin = main && main.turn === "end";
    $("back").classList.toggle("fin", !!fin);
    $("back").classList.toggle("active", !!recentEnd);
    $("backTxt").textContent = fin ? `作業終了 ✓  ${hhmmss(main.endedAt).slice(0, 5)}` : running ? "作業中…" : "待機";

    // --- サブ ---
    const subs = snap.subs || [];
    const runN = subs.filter((s) => s.state === "run").length;
    $("more").textContent = runN > 3 ? `+${runN - 3} 実行中` : "";
    slots.forEach((slot, i) => {
      const s = subs[i];
      const el = slot.el;
      const q = (sel) => el.querySelector(sel);
      slot.ref = s ? s.toolUseId : "";
      if (!s) {
        el.className = "card sub idle";
        el.style.setProperty("--c", COL.haiku);
        q(".ring").className = "ring";
        q(".nm").textContent = "空き";
        q(".desc").textContent = " ";
        q(".pill").className = "pill";
        q(".pill").textContent = "idle";
        q(".eff").textContent = "";
        setAva(q(".ava"), "haiku", "idle");
        return;
      }
      // 終わってから1分たったものは消灯（光らせ続けると、今動いているものが見分けにくい）
      const faded = (s.state === "done" || s.state === "fail") && now - (s.lastAt || 0) > 60000;
      const c = faded ? COL[s.family] || COL.other : s.state === "done" ? COL.ok : s.state === "fail" ? COL.ng : s.state === "stalled" ? COL.warn : COL[s.family] || COL.other;
      el.className = "card sub" + (s.state === "run" ? " active" : faded ? " idle" : "");
      el.style.setProperty("--c", c);
      q(".ring").className = "ring " + (s.state === "run" ? "spin" : faded ? "" : "full");
      q(".eff").textContent = (s.model ? modelLabel(s.model).split(" ")[0] : "") + (s.effort ? " · " + s.effort : "");
      q(".nm").textContent = s.agentType || "agent";
      q(".nm").title = s.description || "";
      q(".desc").textContent = s.state === "run" ? s.lastTool || s.description || "起動中" : s.description || "";
      const p = q(".pill");
      if (s.state === "run") { p.className = "pill run"; p.textContent = `🔧${s.toolCalls} · ${dur(now - (s.startedAt || now))}`; }
      else if (faded) { p.className = "pill"; p.textContent = (s.state === "fail" ? "✕ " : "✓ ") + dur(now - s.lastAt) + "前"; }
      else if (s.state === "done") { p.className = "pill ok"; p.textContent = "✓ done"; }
      else if (s.state === "fail") { p.className = "pill ng"; p.textContent = "✕ failed"; }
      else { p.className = "pill warn"; p.textContent = "⏸ 止まってる？"; }
      setAva(q(".ava"), s.family, faded ? "idle" : s.state === "run" ? "run" : s.state === "done" ? "done" : s.state === "fail" ? "fail" : "idle");
      if (pendingSpawn.has(s.toolUseId)) {
        pendingSpawn.delete(s.toolUseId);
        requestAnimationFrame(() => pulse("down" + i, COL.haiku));
      }
    });
    for (const [ref, t] of pendingSpawn) if (Date.now() - t > 15000) pendingSpawn.delete(ref);

    renderExt(now);
    renderConsult(now);
    renderAuto(now);
    {
      const aOn = $("advisor").classList.contains("active"), cOn = $("consult").classList.contains("active");
      $("opus").classList.toggle("active", aOn || cOn);
      const dots = document.querySelectorAll("#opus .tabs .dot");
      dots[0].classList.toggle("on", cOn);
      dots[1].classList.toggle("on", aOn);
    }

    // --- advisor ---
    const adv = snap.advisor;
    const af = famOf(adv.model) === "other" ? "opus" : famOf(adv.model);
    $("advisor").classList.toggle("off", !adv.enabled && !adv.totalCalls);
    $("advisor").classList.toggle("active", now < advBusyUntil);
    setChip($("advChip"), af, adv.model ? modelLabel(adv.model) : "advisor");
    const busy = now < advBusyUntil;
    $("advState").textContent = busy ? "相談の結果が届いた" : adv.enabled || adv.totalCalls ? "STANDBY" : adv.setting ? "設定は有効（新しいセッションから）" : "無効";
    $("advBtn").textContent = adv.setting ? "無効にする（" + adv.setting + "）" : "有効化…";
    $("advBtn").classList.toggle("on", !!adv.setting);
    $("advNote").textContent = adv.setting ? "深さはサーバー側で決まる（指定できない）" : "Sonnet が迷った時だけ Opus に相談する";
    $("advState").classList.toggle("busy", busy);
    $("advCalls").textContent = adv.totalCalls;
    $("advTok").textContent = kTok(adv.totalIn);
    $("advCost").textContent = adv.totalCost == null ? "—" : "$" + adv.totalCost.toFixed(2);
    const calls = adv.calls.slice().reverse();
    const ul = $("calls");
    const sig = calls.map((c) => c.at).join(",");
    if (ul.dataset.sig !== sig) {
      ul.dataset.sig = sig;
      ul.innerHTML = calls.map((c, i) => `<li class="${i === 0 && busy ? "new" : ""}"><span>${hhmmss(c.at).slice(0, 5)}</span><span>読込 <b>${kTok(c.inputTokens)}</b></span><span>${c.costUsd == null ? "" : "$" + c.costUsd.toFixed(2)}</span></li>`).join("");
    }
    if (!advTimers.length) setAva($("avaAdv"), af, "idle");

    // --- 5時間枠 ---
    renderUsage(snap.window, now);
    renderSave(snap.savings);

    // --- ログ ---
    const log = $("log");
    // 新しいものを上に出す（events は古い順で届く）
    const evs = (snap.events || []).slice(-6).reverse();
    const lsig = evs.map((e) => e.id).join(",");
    if (log.dataset.sig !== lsig) {
      const prev = new Set((log.dataset.sig || "").split(","));
      log.dataset.sig = lsig;
      log.innerHTML = "";
      for (const e of evs) {
        const li = document.createElement("li");
        if (!prev.has(String(e.id)) && lastEventId >= 0) li.className = "new";
        li.style.setProperty("--c", eventColor(e));
        li.innerHTML = `<span class="t">${hhmmss(e.at)}</span><span class="d"></span><span class="w">${esc(e.who)}</span><span class="m">${esc(e.text)}</span>`;
        li.title = `${e.who}: ${e.text}`;
        log.appendChild(li);
      }
    }

    if (ui.dens === "auto" && now - lastFit > 1500) { lastFit = now; const before = document.body.dataset.density; const d = fitDensity(); document.body.dataset.density = d; if (d !== before) requestAnimationFrame(drawWires); }
    $("sbN").textContent = `${runN}/${subs.length}`;
    $("sbA").textContent = adv.totalCalls;
  }

  function setExt(el, fam, st, name, desc, pillCls, pillTxt, active) {
    const q = (sel) => el.querySelector(sel);
    // 作業中・エラー中・止まってる？の時だけ広げる。広がった時はメインからの線を引き直す
    const open = !!active || pillCls === "ng" || pillCls === "warn";
    el.className = "card ext-card" + (active ? " active" : st === "off" ? " idle" : "") + (open ? "" : " mini");
    el.style.setProperty("--c", COL[fam]);
    q(".nm").textContent = name;
    q(".desc").textContent = desc || " ";
    q(".desc").title = desc || "";
    q(".pill").className = "pill " + pillCls;
    q(".pill").textContent = pillTxt;
    setAva(q(".ava"), fam, st === "off" ? "idle" : st);
  }

  // 相談役（opus-advisor サブエージェント）。サブの枠ではなく専用のカードに出す
  function renderConsult(now) {
    const c = snap.consult || { exists: false, effort: null, count: 0, totalTokens: 0, totalCost: null, items: [] };
    const run = c.items.find((i) => i.state === "run");
    const last = c.items[0];
    const justDone = last && last.state === "done" && now - last.lastAt < 20000;
    const justFail = last && last.state === "fail" && now - last.lastAt < 60000;
    const st = run ? "think" : justFail ? "fail" : justDone ? "done" : "idle";
    $("consult").classList.toggle("active", !!run);
    $("consult").classList.toggle("off", !c.exists);
    // model が opus / fable 以外（行なし・inherit・フルID など）の時は、モデル名を断定しない。アバターだけは既定の Opus の子
    const cf = famOf(c.model), known = cf === "opus" || cf === "fable";
    const mname = known ? cf[0].toUpperCase() + cf.slice(1) : c.model === "inherit" ? "継承" : c.model || "未指定";
    setChip($("consChip"), known ? cf : "other", mname + " · 相談役");
    setAva($("avaCons"), known ? cf : "opus", st);
    $("consState").textContent = !c.exists ? "定義ファイルなし" : run ? "考え中… " + dur(now - (run.startedAt || now)) + (run.effort ? " · " + run.effort : "") : "STANDBY" + (last && last.effort ? " · 前回 " + last.effort : "");
    $("consState").classList.toggle("busy", !!run);
    $("consCalls").textContent = c.count;
    $("consTok").textContent = kTok(c.totalTokens);
    $("consCost").textContent = c.totalCost == null ? "—" : "$" + c.totalCost.toFixed(2);
    document.querySelectorAll("#effort button").forEach((b) => {
      b.classList.toggle("on", b.dataset.lv === c.effort);
      b.disabled = !c.exists;
    });
    document.querySelectorAll("#cmodel button").forEach((b) => {
      b.classList.toggle("on", known && b.dataset.md === cf);
      b.disabled = !c.exists;
    });
    const ul = $("consList");
    const sig = c.items.map((i) => i.id + i.state + i.tokens.out).join(",");
    if (ul.dataset.sig !== sig) {
      ul.dataset.sig = sig;
      ul.innerHTML = c.items.slice(0, 3).map((i) => {
        const tk = i.tokens.in + i.tokens.out + i.tokens.cacheRead + i.tokens.cacheWrite;
        const mark = i.state === "run" ? "…" : i.state === "fail" ? "✕" : i.state === "stalled" ? "⏸" : "✓";
        return `<li><span>${hhmmss(i.startedAt || i.lastAt).slice(0, 5)} ${mark}</span><span>${i.effort || "—"} · <b>${kTok(tk)}</b></span><span>${i.costUsd == null ? "" : "$" + i.costUsd.toFixed(2)}</span></li>`;
      }).join("");
    }
    $("consNote").textContent = !c.exists ? "~/.claude/agents/opus-advisor.md を作ると使える" : "深さ・モデルは次に呼ばれる相談役から効く";
  }

  // ===== Automation（Git カードと定期実施カード）=====
  const fmtTime = (ms) => new Date(ms).toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
  function button(label, type, id, cls) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "btn" + (cls ? " " + cls : "");
    b.textContent = label;
    b.addEventListener("click", () => vscode.postMessage({ type, id }));
    return b;
  }

  function renderAuto(now) {
    // --- Git ---
    const g = snap.git || {};
    const wait = g.wait;
    const gstat = !g.repo ? "Git なし" : wait === "commit" ? "コミット待ち" : wait === "push" ? "push 待ち" : wait === "conflict" ? "衝突あり" : wait === "detached" ? "detached" : "きれい";
    const gst = !g.repo ? "idle" : g.flash && g.flash.ok ? "done" : wait === "commit" || wait === "push" ? "wait" : wait === "conflict" ? "fail" : "idle";
    setChip($("gitChip"), "git", "Git" + (g.repo ? " · " + g.repo : ""));
    setAva($("avaGit"), "git", g.flash && !g.flash.ok ? "fail" : gst);
    $("gitCard").classList.toggle("active", wait === "commit" || wait === "push");
    $("gitCard").classList.toggle("idle", !g.repo);
    $("gitState").textContent = gstat;
    $("gitState").className = "gstate" + (wait === "commit" || wait === "push" ? " ask" : wait === "conflict" ? " bad" : "");
    $("gitLine").textContent = g.repo ? "⎇ " + (g.branch || "(detached)") + (g.upstream ? "  ↑" + g.ahead + " ↓" + g.behind : "  上流なし") : "このフォルダは Git ではありません";
    $("gitLine2").textContent = g.repo ? "ステージ " + g.staged + " / 未ステージ " + g.unstaged + " / 未追跡 " + g.untracked : "";
    $("gitCommitBtn").disabled = !(g.staged + g.unstaged > 0) || g.conflicts > 0;
    $("gitPushBtn").disabled = !g.repo || !g.branch || g.conflicts > 0 || (g.upstream && g.ahead === 0);
    $("gitFlash").textContent = g.flash ? g.flash.text : "";
    $("gitFlash").className = "note" + (g.flash ? (g.flash.ok ? " okc" : " ngc") : "");

    // --- 定期実施 ---
    const sc = snap.sched || { enabled: false, live: null, recent: [] };
    const live = sc.live;
    let st = "idle", label = sc.enabled ? "監視中" : "停止中", line = "", line2 = "";
    const trig = [sc.afterReset ? sc.thresholdPct + "% 超で提案・リセット後に再開" : "", sc.daily ? "毎日 " + sc.daily : "", sc.everyHours ? sc.everyHours + "時間おき" : ""].filter(Boolean).join(" ／ ");
    line = sc.enabled ? trig || "契機の設定なし" : "「定期実施を開始」で契機を選びます";
    const bt = []; // ボタンの仕様 [表示, type, id, 追加クラス]。下で、変わった時だけ作り直す
    if (live) {
      const how = live.mode === "resume" ? "会話を再開" : "続きメモから新規";
      if (live.status === "proposed") {
        st = "ask"; label = "承認待ち";
        line = fmtTime(live.runAt) + " に実施（" + how + "）";
        line2 = live.reason;
        bt.push(["承認する", "schedApprove", live.id, "go"], ["見送り", "schedDecline", live.id]);
      } else if (live.status === "approved" && live.kind === "limit-resume") {
        st = "wait"; label = "リセット待ち";
        line = fmtTime(live.runAt) + " に実施（あと " + dur(live.runAt - now) + "）";
        line2 = how;
      } else if (live.status === "running") {
        st = "run"; label = "実行中";
        line = "実行中（" + how + "）";
        line2 = live.reason;
      } else if (live.status === "needs-approval") {
        st = "ask"; label = "確認待ち";
        line = "実行の結果に、承認が要る操作がありました";
        line2 = (live.result && live.result.text || "").slice(0, 120);
        bt.push(["確認済み", "schedAck", live.id]);
      }
    }
    const last = (sc.recent || [])[0];
    if (!live && last && last.status === "failed") { st = "fail"; label = "失敗"; line = "直近の実行が失敗しました"; bt.push(["確認済み", "schedAck", last.id]); }
    if (!live && last && last.status === "done" && now - last.runAt < 20 * 60000) { st = "done"; label = "完了"; }
    setChip($("schedChip"), "sched", "定期実施");
    setAva($("avaSched"), "sched", sc.flash && !sc.flash.ok ? "fail" : st);
    $("schedCard").classList.toggle("active", st === "ask" || st === "run");
    $("schedCard").classList.toggle("idle", !sc.enabled && !live);
    $("schedState").textContent = label;
    $("schedState").className = "gstate" + (st === "ask" ? " ask" : st === "fail" ? " bad" : "");
    $("schedLine").textContent = line;
    $("schedLine2").textContent = line2;
    $("schedLine2").title = line2;
    bt.push([sc.enabled ? "設定し直す…" : "定期実施を開始", "schedStart", "", sc.enabled ? "" : "go"]);
    if (sc.enabled) bt.push(["停止", "schedStop", "", "stop"]);
    // render は毎秒走る。ボタンを毎回作り直すと、押している最中に差し替わってクリックが失われ、hover も点滅する
    const btns = $("schedBtns"), bsig = JSON.stringify(bt);
    if (btns.dataset.sig !== bsig) {
      btns.dataset.sig = bsig;
      btns.replaceChildren(...bt.map((a) => button(...a)));
    }
    $("schedFlash").textContent = sc.flash ? sc.flash.text : "";
    $("schedFlash").className = "note" + (sc.flash ? (sc.flash.ok ? " okc" : " ngc") : "");
  }

  let extSig = "";
  function renderExt(now) {
    // Unity: Claude が MCP を呼んだ分だけ見える（エディタ側の状態は見えない）
    const u = snap.unity, grace = snap.graceMs || 30000;
    if (!u || !u.calls) setExt($("extUnity"), "unity", "off", "Unity", "MCP の呼び出しなし", "", "idle", false);
    else {
      const since = now - u.lastAt;
      // エラーを最優先で見せる。ただし次の呼び出しが走っている間（リトライ中）は作業中にする
      const err = u.lastError && u.pending === 0 && since < 90000;
      const active = !err && (u.pending > 0 || since < grace);
      const st = err ? "fail" : active ? "run" : since < grace + 20000 ? "done" : "idle";
      const pill = err ? "✕ error" : active ? "🔧" + u.calls + " · " + dur(now - u.lastAt) : "🔧" + u.calls + " 回";
      setExt($("extUnity"), "unity", st, "Unity", u.lastTool, err ? "ng" : active ? "run" : "", pill, active || err);
    }
    // Codex: ~/.codex のセッション。claudeMonitor.codexEnabled が必要
    const c = snap.codex || { enabled: false, items: [] };
    const run = c.items.filter((i) => i.status === "running");
    const it = run[0] || c.items[0];
    // セッション名が無い時は「(無題)」になるので、最初の依頼の頭を名前にする
    const label = it ? (it.name && it.name !== "(無題)" ? it.name : it.lastUser || "") : "";
    const detail = it ? [label, it.lastAction].filter(Boolean).join(" — ") : "";
    if (!c.enabled) setExt($("extCodex"), "codex", "off", "Codex", "設定 codexEnabled が OFF", "", "off", false);
    else if (!it) setExt($("extCodex"), "codex", "off", "Codex", "直近2時間のセッションなし", "", "idle", false);
    else if (it.status === "running") {
      setExt($("extCodex"), "codex", "run", "Codex", detail, "run", "🔧" + it.toolCalls + " · " + dur(now - it.startedAt) + (run.length > 1 ? " +" + (run.length - 1) : ""), true);
    } else if (it.status === "stalled") {
      setExt($("extCodex"), "codex", "idle", "Codex", detail, "warn", "⏸ 止まってる？", false);
    } else {
      const fresh = now - it.lastAt < 60000;
      setExt($("extCodex"), "codex", fresh ? "done" : "idle", "Codex", detail, fresh ? "ok" : "", fresh ? "✓ done" : "idle · " + dur(now - it.lastAt) + "前", false);
    }
    const sig = ["extUnity", "extCodex"].map((id) => $(id).classList.contains("mini")).join();
    if (sig !== extSig) {
      const opened = extSig !== "";
      extSig = sig;
      requestAnimationFrame(() => {
        drawWires();
        // 広がった瞬間に、メインからの線の上を光らせる
        if (opened) {
          if (!$("extUnity").classList.contains("mini")) pulse("ext-unity", COL.unity);
          if (!$("extCodex").classList.contains("mini")) pulse("ext-codex", COL.codex);
        }
      });
    }
  }

  // ===== 節約カード: 「全部 baseline のモデルでやっていたら」との差。実測ではなく目安 =====
  const usdFmt = (v) => (v < 0 ? "−" : "") + "$" + Math.abs(v).toFixed(Math.abs(v) < 10 ? 2 : 1);
  const PART_LABEL = { haiku: "Haiku に回した分", sonnet: "Sonnet で動かした分", opus: "Opus", fable: "Fable", other: "その他", advisor: "相談役の費用" };
  function renderSave(sv) {
    const card = $("saveCard");
    const w = sv && sv.window, ss = sv && sv.session;
    const moved = (x) => x && Math.abs(x.savedUsd) >= 0.005;
    const live = moved(w) || moved(ss);
    card.classList.toggle("quiet", !live);
    if (!live) {
      $("saveMain").textContent = "—";
      $("saveSub").textContent = "";
      return;
    }
    // 見出しは直近5時間（窓が取れなければセッション）
    const head = moved(w) ? w : ss;
    const m = $("saveMain");
    m.textContent = usdFmt(head.savedUsd);
    m.classList.toggle("neg", head.savedUsd < 0);
    $("saveSub").textContent = (head === w ? "5h" : "今回") + " · " + Math.round(head.savedRatio * 100) + "%";
    const line = (x, vEl, pEl) => {
      vEl.textContent = x ? usdFmt(x.savedUsd) : "—";
      pEl.textContent = x && x.baselineUsd > 0 ? Math.round(x.savedRatio * 100) + "%" : "";
    };
    line(w, $("saveW"), $("saveWp"));
    line(ss, $("saveS"), $("saveSp"));
    // 内訳は見出しと同じ範囲。節約になった順（相談役の費用はマイナスで最後に来る）
    const ul = $("saveParts");
    ul.textContent = "";
    for (const p of head.parts) {
      const v = p.baselineUsd - p.actualUsd; // 相談役の行は baseline が 0 なので、実費がマイナスで出る
      if (Math.abs(v) < 0.005) continue;
      const li = document.createElement("li");
      const a = document.createElement("span");
      a.textContent = PART_LABEL[p.family] || p.family;
      const b = document.createElement("b");
      b.textContent = usdFmt(v);
      if (v < 0) b.className = "neg";
      li.append(a, b);
      ul.append(li);
    }
    const note = ["基準: " + modelLabel(sv.baseline) + " だけでやった場合との差。実測ではなく目安（枠換算）"];
    if (sv.codexTokens > 0) note.push("Codex が引き受けた分: " + kTok(sv.codexTokens) + " tok（金額には入れていない）");
    if (head.unpriced > 0) note.push("単価表に無いモデル " + head.unpriced + " 件は除外");
    $("saveNote").textContent = note.join(" / ");
  }

  function wkLeft(ms) {
    const h = Math.floor(ms / 3600000);
    return h >= 24 ? Math.floor(h / 24) + "日 " + (h % 24) + "時間" : h + "時間 " + Math.floor((ms % 3600000) / 60000) + "分";
  }

  function renderUsage(w, now) {
    const totals = w.byFamily || {};
    const sum = FAMS.reduce((a, f) => a + (totals[f] || 0), 0);
    const pct = w.pct5h;
    // 全体の % は Monitor 側（実測 or 推定）、色分けはログの比率で按分する
    const scale = pct == null ? 100 : Math.min(100, pct);
    let off = 0;
    for (const f of FAMS) {
      const share = sum > 0 ? (totals[f] || 0) / sum : 0;
      const len = (scale / 100) * CIRC * share;
      const el = $("seg-" + f);
      el.style.strokeDasharray = `${Math.max(0, len - (len > 3 ? 2 : 0))} ${CIRC}`;
      el.style.strokeDashoffset = String(-off);
      el.style.opacity = pct == null ? "0.35" : "1";
      off += len;
    }
    const b = $("u5");
    b.textContent = pct == null ? "—" : Math.round(pct) + "%";
    b.className = pct == null ? "" : pct >= 90 ? "crit" : pct >= 70 ? "warn" : "";
    $("u5sub").textContent = pct == null ? "比率のみ" : "使用済み";
    const lvl = pct == null ? ["—", COL.other] : pct >= 90 ? ["危険", COL.ng] : pct >= 70 ? ["注意", COL.warn] : ["OK", COL.ok];
    $("lvl").style.setProperty("--c", lvl[1]);
    $("lvl").lastElementChild.textContent = lvl[0];
    for (const f of ["sonnet", "haiku", "opus", "fable"]) {
      const share = sum > 0 ? (totals[f] || 0) / sum : 0;
      const row = $("leg-" + f);
      row.classList.toggle("zero", share === 0);
      row.querySelector("b").textContent = pct == null ? Math.round(share * 100) + "%" : Math.round(share * pct) + "%";
    }
    $("resetIn").textContent = w.resetAt ? dur(w.resetAt - now).replace("h", "h ").replace("m", "m ") : "—";
    $("usageNote").textContent = pct == null ? "使用率は取得中か未設定（Monitor を開くと推定が出る）。今は比率だけ" : w.src === "real" ? "使用率は実測。内訳はログからの推定" : "使用率も内訳も推定";
    $("sb5").textContent = pct == null ? "—" : Math.round(pct) + "%";
    // 1週間の枠（小さいドーナツ。内訳は出さない）
    const wp = w.pctWeekly, WC = 2 * Math.PI * 17, wv = $("wkVal");
    const wcol = wp == null ? COL.other : wp >= 90 ? COL.ng : wp >= 70 ? COL.warn : COL.ok;
    wv.style.strokeDasharray = (wp == null ? 0 : (Math.min(100, wp) / 100) * WC) + " " + WC;
    wv.style.stroke = wcol;
    $("wkPct").textContent = wp == null ? "—" : Math.round(wp) + "%";
    $("wkReset").textContent = w.resetWeeklyAt ? "あと " + wkLeft(w.resetWeeklyAt - now) : "リセット時刻 不明";
  }

  // ===== 新しいイベントで光らせる =====
  function animateNew(prevSnap) {
    const evs = snap.events || [];
    const maxId = evs.reduce((a, e) => Math.max(a, e.id), -1);
    // 最初の1回（と、セッションが切り替わった時）は過去の分を光らせない
    const sessionChanged = prevSnap && prevSnap.session?.id !== snap.session?.id;
    if (lastEventId < 0 || sessionChanged) { lastEventId = maxId; return; }
    for (const e of evs) {
      if (e.id <= lastEventId) continue;
      if (e.who === "opus-advisor") {
        if (e.kind === "spawn") pulse("cons", COL.opus, 950, true);
        else if (e.kind === "subdone") pulse("cons", COL.opus);
        else if (e.kind === "subfail") pulse("cons", COL.ng);
        continue;
      }
      const slot = slots.findIndex((s) => s.ref && s.ref === e.ref);
      // 起動直後はサブのログファイルがまだ無く、枠に出るのは少し後。出た時に光らせる
      if (e.kind === "spawn" && slot < 0 && e.ref) pendingSpawn.set(e.ref, Date.now());
      else if (e.kind === "spawn" && slot >= 0) pulse("down" + slot, COL.haiku);
      else if (e.kind === "subdone" && slot >= 0) pulse("up" + slot, COL.ok);
      else if (e.kind === "subfail" && slot >= 0) pulse("up" + slot, COL.ng);
      else if (e.kind === "advisor") playAdvisor();
      else if (e.kind === "unity") pulse("ext-unity", COL.unity);
    }
    lastEventId = Math.max(lastEventId, maxId);
  }
  function playAdvisor() {
    // 相談は応答が終わってからログに出る（サーバー側で走る）。結果が届いたことを後から見せる
    const now = snap.now + (Date.now() - recvAt);
    advBusyUntil = now + 4500;
    const af = famOf(snap.advisor.model) === "other" ? "opus" : famOf(snap.advisor.model);
    advTimers.splice(0).forEach(clearTimeout);
    setAva($("avaAdv"), af, "read");
    pulse("adv", COL.opus, 900, true);
    advTimers.push(setTimeout(() => setAva($("avaAdv"), af, "think"), 1100));
    advTimers.push(setTimeout(() => { setAva($("avaAdv"), af, "done"); pulse("adv", COL.opus, 1100); }, 2200));
    advTimers.push(setTimeout(() => { advTimers.length = 0; render(); }, 5200));
  }

  window.addEventListener("message", (ev) => {
    const msg = ev.data;
    if (msg?.type !== "flow") return;
    const prev = snap;
    snap = msg.payload;
    recvAt = Date.now();
    render();
    animateNew(prev);
  });
  setInterval(render, 1000);
  applyUi();
  new ResizeObserver(drawWires).observe($("stage"));
  requestAnimationFrame(drawWires);
  document.querySelectorAll("#effort button").forEach((b) => b.addEventListener("click", () => vscode.postMessage({ type: "consultEffort", level: b.dataset.lv })));
  document.querySelectorAll("#cmodel button").forEach((b) => b.addEventListener("click", () => vscode.postMessage({ type: "consultModel", model: b.dataset.md })));
  $("gitCommitBtn").addEventListener("click", () => vscode.postMessage({ type: "gitCommit" }));
  $("gitPushBtn").addEventListener("click", () => vscode.postMessage({ type: "gitPush" }));
  $("advBtn").addEventListener("click", () => vscode.postMessage({ type: "advisorToggle" }));
  vscode.postMessage({ type: "ready" });
})();
