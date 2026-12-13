/* =========================================================
   admin.js — 관리자 탭
   - 로그인: 서버(Apps Script)에서 비밀번호 검증. 성공 시에만 콘솔 노출.
   - DB 보기: Articles 를 읽기 전용 표로 표시(기사 원문은 시트에서 직접 편집).
   - 편집: 블록 색상 + 배치(순서)만 조정 → WriteQueue 로 저장(Settings).
   비밀번호는 클라이언트에 존재하지 않는다(서버에서만 대조).
   ========================================================= */

/* 관리자 세션 토큰 보관(서버 발급) — queue.js 가 참조 */
window.AdminSession = (function () {
  "use strict";
  var KEY = "hanul_admin_session";
  function get() {
    try { return JSON.parse(sessionStorage.getItem(KEY) || "null"); }
    catch (e) { return null; }
  }
  function set(token, expiresAt) {
    sessionStorage.setItem(KEY, JSON.stringify({ token: token, expiresAt: expiresAt }));
  }
  function clear() { sessionStorage.removeItem(KEY); }
  function getToken() {
    var s = get();
    if (!s) return "";
    if (s.expiresAt && Date.now() > s.expiresAt) { clear(); return ""; }
    return s.token || "";
  }
  function isLoggedIn() { return !!getToken(); }
  return { set: set, clear: clear, getToken: getToken, isLoggedIn: isLoggedIn };
})();

window.Admin = (function () {
  "use strict";

  var loginEl, consoleEl, loginForm, pwInput, loginError, loginBtn;
  var draft = null;
  var saveQueue = [];
  var enqueueing = false;

  function init() {
    loginEl = document.getElementById("admin-login");
    consoleEl = document.getElementById("admin-console");
    loginForm = document.getElementById("login-form");
    pwInput = document.getElementById("admin-password");
    loginError = document.getElementById("login-error");
    loginBtn = document.getElementById("login-submit");

    loginForm.addEventListener("submit", onLogin);
  }

  /* ---------- 진입(톱니바퀴 클릭) ---------- */
  function enter() {
    if (AdminSession.isLoggedIn()) {
      showConsole();
    } else {
      showLogin();
    }
  }

  function showLogin() {
    loginEl.hidden = false;
    consoleEl.hidden = true;
    loginError.hidden = true;
    if (pwInput) { pwInput.value = ""; pwInput.focus(); }
  }

  function showConsole() {
    loginEl.hidden = true;
    consoleEl.hidden = false;
    pwInput.value = "";
    renderConsole();
  }

  /* ---------- 로그인 처리 (서버 검증) ---------- */
  function onLogin(e) {
    e.preventDefault();
    loginError.hidden = true;
    var pw = pwInput.value;
    if (!pw) return;

    loginBtn.disabled = true;
    loginBtn.textContent = "확인 중…";

    API.login(pw)
      .then(function (res) {
        AdminSession.set(res.token, res.expiresAt);
        showConsole();
      })
      .catch(function (err) {
        var msg = "입장에 실패했습니다.";
        if (err && err.code === "UNAUTHORIZED") msg = "비밀번호가 올바르지 않습니다.";
        else if (err && err.code === "CONFIG") msg = err.message;
        else if (err && err.message) msg = err.message;
        loginError.textContent = msg;
        loginError.hidden = false;
      })
      .finally(function () {
        loginBtn.disabled = false;
        loginBtn.textContent = "입장";
      });
  }

  function logout() {
    AdminSession.clear();
    showLogin();
  }

  /* ---------- 콘솔 렌더 ---------- */
  function renderConsole() {
    consoleEl.textContent = "관리자 설정을 불러오는 중…";
    // 최신 데이터 로드(관리자는 정적 스냅샷 기준으로 보기)
    Promise.all([API.getArticles(), API.getSettings()])
      .then(function (r) {
        var articles = r[0].data || [];
        var settings = r[1].data;
        var colors = {};
        articles.forEach(function (a) { colors[a.id] = a.color || ""; });
        draft = {
          headerTitle: settings.headerTitle,
          issueDate: settings.issueDate,
          blockColor: settings.blockColor,
          order: buildOrder(settings.order, articles),
          publicationOrder: settings.order.slice(),
          colors: colors
        };
        consoleEl.innerHTML = "";
        consoleEl.appendChild(buildToolbar());
        consoleEl.appendChild(buildSettingsSection());
        consoleEl.appendChild(buildOrderSection(articles));
        consoleEl.appendChild(buildDbSection(articles));
      })
      .catch(function (err) {
        consoleEl.innerHTML = '<p class="reader__status is-error">데이터를 불러오지 못했습니다: ' +
          escapeHtml(err.message || "오류") + "</p>";
      });
  }

  // 저장된 order + 신규 기사를 합쳐 전체 순서 배열 구성
  function buildOrder(order, articles) {
    var ids = articles.map(function (a) { return a.id; });
    var result = [];
    (order || []).forEach(function (id) {
      if (ids.indexOf(id) !== -1 && result.indexOf(id) === -1) result.push(id);
    });
    ids.forEach(function (id) { if (result.indexOf(id) === -1) result.push(id); });
    return result;
  }

  function buildToolbar() {
    var bar = elDiv("admin-toolbar");
    var title = document.createElement("h2");
    title.className = "admin-toolbar__title";
    title.textContent = "관리자 콘솔";
    bar.appendChild(title);

    var actions = elDiv("admin-toolbar__actions");

    var saveBtn = button("", "btn btn--primary", onSave);
    saveBtn.id = "admin-save-btn";
    setSaveButton(saveBtn);
    actions.appendChild(saveBtn);

    actions.appendChild(button("열람으로 돌아가기", "btn btn--ghost", function () {
      App.showReader();
    }));
    actions.appendChild(button("로그아웃", "btn", logout));

    bar.appendChild(actions);
    return bar;
  }

  /* ---------- 설정(헤더/발행월/색상) ---------- */
  function buildSettingsSection() {
    var sec = elDiv("admin-section");
    sec.appendChild(sectionTitle("표시 설정 · 블록 색상"));

    var row = elDiv("settings-row");

    row.appendChild(textField("admin-header-title", "헤더 제목", draft.headerTitle, function (v) { draft.headerTitle = v; }));
    row.appendChild(textField("admin-issue-date", "발행 표시", draft.issueDate, function (v) { draft.issueDate = v; }));

    // 색상 피커
    var colorField = elDiv("settings-field");
    var lbl = document.createElement("label");
    lbl.textContent = "기본 블록 색상";
    lbl.htmlFor = "admin-block-color";
    var color = document.createElement("input");
    color.id = lbl.htmlFor;
    color.type = "color";
    // 기본 색상을 지정하지 않으면 지면 5색(분홍·파랑·초록·보라·주황)을 순서대로 쓴다
    var paperBtn = button("", "btn btn--ghost", function () { setBlockColor(Reader.PAPER_PALETTE); });
    color.addEventListener("input", function () { setBlockColor(color.value); });

    function setBlockColor(value) {
      draft.blockColor = value;
      showBlockColor();
      consoleEl.querySelectorAll(".order-item").forEach(function (item, idx) {
        if (item.hasAttribute("data-default-color")) paintOrderItem(item, "", idx);
      });
    }
    function showBlockColor() {
      var paper = Reader.isPaperPalette(draft.blockColor);
      color.value = paper ? Reader.toneHex(0) : toHexColor(draft.blockColor);
      paperBtn.disabled = paper;
      paperBtn.textContent = paper ? "지면 5색 적용 중" : "지면 5색으로 되돌리기";
    }
    showBlockColor();

    var colorRow = elDiv("settings-field__row");
    colorRow.appendChild(color);
    colorRow.appendChild(paperBtn);
    colorField.appendChild(lbl);
    colorField.appendChild(colorRow);
    row.appendChild(colorField);

    sec.appendChild(row);
    return sec;
  }

  // 순서 목록 한 줄의 색 띠와 피커를 열람 화면과 같은 규칙으로 칠한다
  function paintOrderItem(item, color, idx) {
    Reader.paintBlock(item, color, draft.blockColor, idx);
    item.querySelector("input[type=color]").value = color ? toHexColor(color)
      : Reader.isPaperPalette(draft.blockColor) ? Reader.toneHex(idx) : toHexColor(draft.blockColor);
  }

  /* ---------- 배치(순서) + 기사별 색상 조정 ---------- */
  function buildOrderSection(articles) {
    var sec = elDiv("admin-section");
    sec.appendChild(sectionTitle("기사 배치와 색상"));

    var controls = elDiv("order-controls");
    var orderStatus = document.createElement("p");
    orderStatus.className = "order-controls__status";
    orderStatus.setAttribute("role", "status");
    var resetOrder = button("무작위로 되돌리기", "btn btn--ghost", function () {
      draft.publicationOrder = [];
      draft.order = buildOrder([], articles);
      redraw();
    });
    controls.appendChild(orderStatus);
    controls.appendChild(resetOrder);
    sec.appendChild(controls);

    var byId = {};
    articles.forEach(function (a) { byId[a.id] = a; });

    var ul = document.createElement("ul");
    ul.className = "order-list";
    ul.id = "order-list";

    function redraw() {
      var hasOrder = draft.publicationOrder.length > 0;
      orderStatus.textContent = hasOrder ? "지정한 순서로 표시" : "무작위 순서로 표시";
      resetOrder.disabled = !hasOrder;
      ul.innerHTML = "";
      draft.order.forEach(function (id, idx) {
        var a = byId[id];
        if (!a) return;
        var li = document.createElement("li");
        li.className = "order-item";
        li.toggleAttribute("data-default-color", !draft.colors[id]);

        var name = elDiv("order-item__title");
        name.textContent = hasOrder ? (idx + 1) + ". " + a.title : a.title;
        li.appendChild(name);

        // 기사별 색상 피커
        var colorWrap = elDiv("order-item__color");
        var picker = document.createElement("input");
        picker.type = "color";
        picker.setAttribute("aria-label", a.title + " 블록 색상");
        picker.addEventListener("input", function () {
          draft.colors[id] = picker.value;
          li.removeAttribute("data-default-color");
          Reader.paintBlock(li, picker.value, draft.blockColor, idx);
        });
        colorWrap.appendChild(picker);

        var resetBtn = button("기본색", "btn btn--ghost", function () {
          draft.colors[id] = "";
          li.setAttribute("data-default-color", "");
          paintOrderItem(li, "", idx);
        });
        resetBtn.setAttribute("aria-label", a.title + " 기본 블록 색상 적용");
        colorWrap.appendChild(resetBtn);
        li.appendChild(colorWrap);
        paintOrderItem(li, draft.colors[id], idx);

        var btns = elDiv("order-item__btns");
        var up = button("\u25B2", "", function () { move(idx, -1); });
        up.disabled = idx === 0;
        up.setAttribute("aria-label", a.title + " 위로 이동");
        var down = button("\u25BC", "", function () { move(idx, +1); });
        down.disabled = idx === draft.order.length - 1;
        down.setAttribute("aria-label", a.title + " 아래로 이동");
        btns.appendChild(up);
        btns.appendChild(down);
        li.appendChild(btns);

        ul.appendChild(li);
      });
    }

    function move(idx, dir) {
      var j = idx + dir;
      if (j < 0 || j >= draft.order.length) return;
      var t = draft.order[idx];
      draft.order[idx] = draft.order[j];
      draft.order[j] = t;
      draft.publicationOrder = draft.order.slice();
      redraw();
      var movedControls = ul.children[j].querySelectorAll(".order-item__btns button");
      var nextControl = movedControls[dir < 0 ? 0 : 1];
      (nextControl.disabled ? movedControls[dir < 0 ? 1 : 0] : nextControl).focus();
    }

    redraw();
    sec.appendChild(ul);
    return sec;
  }

  /* ---------- DB 보기(읽기 전용) ---------- */
  function buildDbSection(articles) {
    var sec = document.createElement("details");
    sec.className = "admin-section admin-db";
    var summary = document.createElement("summary");
    summary.className = "admin-section__title";
    summary.textContent = "게시 기사 목록 · " + articles.length + "건";
    sec.appendChild(summary);
    var help = document.createElement("p");
    help.className = "admin-db__help";
    help.textContent = "기사 원문은 Google 스프레드시트에서 편집합니다.";
    sec.appendChild(help);

    var wrap = elDiv("db-table-wrap");
    wrap.tabIndex = 0;
    wrap.setAttribute("role", "region");
    wrap.setAttribute("aria-label", "게시 기사 표");
    var table = document.createElement("table");
    table.className = "db-table";

    var cols = ["id", "제목", "부제", "전문", "본문", "출처", "핵심어", "색상", "게시"];
    var thead = document.createElement("thead");
    var trh = document.createElement("tr");
    cols.forEach(function (c) {
      var th = document.createElement("th");
      th.textContent = c;
      trh.appendChild(th);
    });
    thead.appendChild(trh);
    table.appendChild(thead);

    var tbody = document.createElement("tbody");
    articles.forEach(function (a) {
      var tr = document.createElement("tr");
      tr.appendChild(td(a.id));
      tr.appendChild(td(a.title));
      tr.appendChild(td(a.subtitle));
      tr.appendChild(tdClip(a.lede));
      tr.appendChild(tdClip(a.body));
      tr.appendChild(td(a.source));
      tr.appendChild(td((a.keywords || []).join(", ")));
      tr.appendChild(tdColor(a.color));
      tr.appendChild(td(a.published ? "O" : "X"));
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    wrap.appendChild(table);
    sec.appendChild(wrap);
    return sec;
  }

  /* ---------- 저장(큐 경유) ---------- */
  function onSave() {
    if (!AdminSession.isLoggedIn()) {
      alert("세션이 만료되었습니다. 다시 로그인해 주세요.");
      logout();
      return;
    }
    if (enqueueing || saveQueue.length) return;
    enqueueing = true;
    var saveBtn = document.getElementById("admin-save-btn");
    setSaveButton(saveBtn);

    // 전역색과 동일하거나 빈 색상은 payload 에서 제외(시트에 빈 값으로 저장 = 전역색 사용)
    var colors = {};
    Object.keys(draft.colors || {}).forEach(function (id) {
      colors[id] = draft.colors[id] || "";
    });

    var payload = {
      headerTitle: draft.headerTitle,
      issueDate: draft.issueDate,
      blockColor: draft.blockColor,
      order: draft.publicationOrder.slice(),
      colors: colors
    };

    WriteQueue.enqueue("saveSettings", payload)
      .then(function (record) {
        if (!saveQueue.some(function (entry) { return entry.id === record.id; })) {
          saveQueue.push(record);
        }
      })
      .catch(function (err) {
        alert("저장 요청을 시작할 수 없습니다: " + (err.message || err));
      })
      .finally(function () {
        enqueueing = false;
        setSaveButton(document.getElementById("admin-save-btn"));
      });
  }

  function updateSaveState(records) {
    saveQueue = records.filter(function (record) {
      return record.action === "saveSettings" && record.state !== "done";
    });
    setSaveButton(document.getElementById("admin-save-btn"));
  }

  function setSaveButton(saveBtn) {
    if (!saveBtn) return;
    var blocked = saveQueue.some(function (record) {
      return record.state === "manual" || record.state === "conflict";
    });
    saveBtn.disabled = enqueueing || saveQueue.length > 0;
    saveBtn.textContent = blocked ? "저장 확인 필요" : (saveBtn.disabled ? "저장 중…" : "변경사항 저장");
  }

  /* ---------- 작은 DOM 유틸 ---------- */
  function elDiv(cls) { var d = document.createElement("div"); d.className = cls; return d; }
  function sectionTitle(t) { var h = document.createElement("h3"); h.className = "admin-section__title"; h.textContent = t; return h; }
  function button(text, cls, onClick) {
    var b = document.createElement("button");
    b.type = "button";
    if (cls) b.className = cls;
    b.textContent = text;
    b.addEventListener("click", onClick);
    return b;
  }
  function textField(id, labelText, value, onInput) {
    var f = elDiv("settings-field");
    var l = document.createElement("label");
    l.textContent = labelText;
    l.htmlFor = id;
    var i = document.createElement("input");
    i.id = id;
    i.type = "text";
    i.value = value || "";
    i.addEventListener("input", function () { onInput(i.value); });
    f.appendChild(l);
    f.appendChild(i);
    return f;
  }
  function td(text) { var c = document.createElement("td"); c.textContent = text || ""; return c; }
  function tdColor(color) {
    var c = document.createElement("td");
    if (color) {
      var sw = document.createElement("span");
      sw.style.cssText = "display:inline-block;width:14px;height:14px;border-radius:3px;border:1px solid #ccc;vertical-align:middle;margin-right:6px;background:" + color;
      c.appendChild(sw);
      c.appendChild(document.createTextNode(color));
    } else {
      c.textContent = "(전역색)";
    }
    return c;
  }
  function tdClip(text) {
    var c = document.createElement("td");
    c.className = "col-long";
    var d = elDiv("cell-clip");
    d.textContent = text || "";
    c.appendChild(d);
    return c;
  }
  function toHexColor(c) {
    if (/^#([0-9a-f]{6})$/i.test(c)) return c;
    if (/^#([0-9a-f]{3})$/i.test(c)) {
      return "#" + c.slice(1).split("").map(function (ch) { return ch + ch; }).join("");
    }
    return "#2e7d32";
  }
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  return {
    init: init,
    enter: enter,
    logout: logout,
    refresh: renderConsole,
    updateSaveState: updateSaveState
  };
})();
