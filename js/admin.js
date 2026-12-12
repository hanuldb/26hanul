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
  var draft = null; // 편집 중 설정 사본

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

    var saveBtn = button("변경사항 저장", "btn btn--primary", onSave);
    saveBtn.id = "admin-save-btn";
    actions.appendChild(saveBtn);

    actions.appendChild(button("미리보기(열람 탭)", "btn btn--ghost", function () {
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

    row.appendChild(textField("헤더 제목", draft.headerTitle, function (v) { draft.headerTitle = v; }));
    row.appendChild(textField("발행월 (예: February 2024)", draft.issueDate, function (v) { draft.issueDate = v; }));

    // 색상 피커
    var colorField = elDiv("settings-field");
    var lbl = document.createElement("label");
    lbl.textContent = "블록 색상";
    var color = document.createElement("input");
    color.type = "color";
    color.value = toHexColor(draft.blockColor);
    color.addEventListener("input", function () {
      draft.blockColor = color.value;
      document.documentElement.style.setProperty("--green", color.value);
    });
    colorField.appendChild(lbl);
    colorField.appendChild(color);
    row.appendChild(colorField);

    sec.appendChild(row);
    return sec;
  }

  /* ---------- 배치(순서) + 기사별 색상 조정 ---------- */
  function buildOrderSection(articles) {
    var sec = elDiv("admin-section");
    sec.appendChild(sectionTitle("기사 배치 순서 · 블록 색상 (기사별)"));

    var hint = document.createElement("p");
    hint.style.cssText = "font-size:0.8rem;color:#666;margin:0 0 10px;";
    hint.textContent = "각 기사의 색상을 자유롭게 지정할 수 있습니다. '전역색'을 누르면 상단 공통 색상을 따릅니다.";
    sec.appendChild(hint);

    var byId = {};
    articles.forEach(function (a) { byId[a.id] = a; });

    var ul = document.createElement("ul");
    ul.className = "order-list";
    ul.id = "order-list";

    function effectiveColor(id) {
      return draft.colors[id] || draft.blockColor || "#2e7d32";
    }

    function redraw() {
      ul.innerHTML = "";
      draft.order.forEach(function (id, idx) {
        var a = byId[id];
        if (!a) return;
        var li = document.createElement("li");
        li.className = "order-item";
        li.style.setProperty("--card-color", effectiveColor(id));

        var name = elDiv("order-item__title");
        name.textContent = (idx + 1) + ". " + a.title;
        li.appendChild(name);

        // 기사별 색상 피커
        var colorWrap = elDiv("order-item__color");
        colorWrap.style.cssText = "display:flex;align-items:center;gap:6px;";
        var picker = document.createElement("input");
        picker.type = "color";
        picker.value = toHexColor(effectiveColor(id));
        picker.title = "이 기사 블록 색상";
        picker.style.cssText = "width:34px;height:30px;padding:0;border:1px solid #d9d9d4;border-radius:4px;cursor:pointer;";
        picker.addEventListener("input", function () {
          draft.colors[id] = picker.value;
          li.style.setProperty("--card-color", picker.value);
        });
        colorWrap.appendChild(picker);

        var resetBtn = button("전역색", "", function () {
          draft.colors[id] = "";
          picker.value = toHexColor(draft.blockColor || "#2e7d32");
          li.style.setProperty("--card-color", effectiveColor(id));
        });
        resetBtn.style.cssText = "font-size:0.7rem;padding:4px 6px;";
        resetBtn.title = "전역 공통 색상 사용";
        colorWrap.appendChild(resetBtn);
        li.appendChild(colorWrap);

        var btns = elDiv("order-item__btns");
        var up = button("\u25B2", "", function () { move(idx, -1); });
        up.disabled = idx === 0;
        up.title = "위로";
        var down = button("\u25BC", "", function () { move(idx, +1); });
        down.disabled = idx === draft.order.length - 1;
        down.title = "아래로";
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
      redraw();
    }

    redraw();
    sec.appendChild(ul);
    return sec;
  }

  /* ---------- DB 보기(읽기 전용) ---------- */
  function buildDbSection(articles) {
    var sec = elDiv("admin-section");
    sec.appendChild(sectionTitle("기사 DB (읽기 전용 · 원문은 시트에서 편집)"));

    var wrap = elDiv("db-table-wrap");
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
    var saveBtn = document.getElementById("admin-save-btn");
    if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = "저장 요청 중…"; }

    // 전역색과 동일하거나 빈 색상은 payload 에서 제외(시트에 빈 값으로 저장 = 전역색 사용)
    var colors = {};
    Object.keys(draft.colors || {}).forEach(function (id) {
      colors[id] = draft.colors[id] || "";
    });

    var payload = {
      headerTitle: draft.headerTitle,
      issueDate: draft.issueDate,
      blockColor: draft.blockColor,
      order: draft.order.slice(),
      colors: colors
    };

    WriteQueue.enqueue("saveSettings", payload)
      .then(function () {
        if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = "변경사항 저장"; }
      })
      .catch(function (err) {
        alert("저장 요청을 큐에 넣지 못했습니다: " + (err.message || err));
        if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = "변경사항 저장"; }
      });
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
  function textField(labelText, value, onInput) {
    var f = elDiv("settings-field");
    var l = document.createElement("label");
    l.textContent = labelText;
    var i = document.createElement("input");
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
    refresh: renderConsole
  };
})();
