/* =========================================================
   admin.js — 관리자 탭
   - 로그인: 서버(Apps Script)에서 비밀번호 검증. 성공 시에만 콘솔 노출.
   - 기사 편집: 추가·수정·숨김(saveArticle / deleteArticle).
   - 배치와 색상: 순서 + 지면 5색 지정 → WriteQueue 로 저장(saveSettings).
   - 전체 기사 목록: 저장된 내용을 확인하는 읽기 전용 표.
   비밀번호는 클라이언트에 존재하지 않는다(서버에서만 대조).
   ========================================================= */

/* 관리자 세션 토큰 보관(서버 발급) — queue.js 가 참조
   보안 강화: 관리자 영역을 벗어날 때마다 세션을 파기하고, 서버 토큰 TTL 과 별개로
   짧은 "유휴 시간" 제한을 둔다. 마지막 활동 시각을 기록해 유휴가 지나면 토큰을 비운다. */
window.AdminSession = (function () {
  "use strict";
  var KEY = "hanul_admin_session";
  var IDLE_MS = 1000 * 60 * 10; // 10분 무조작 시 자동 로그아웃
  function get() {
    try { return JSON.parse(sessionStorage.getItem(KEY) || "null"); }
    catch (e) { return null; }
  }
  function set(token, expiresAt) {
    sessionStorage.setItem(KEY, JSON.stringify({
      token: token, expiresAt: expiresAt, lastActive: Date.now()
    }));
  }
  function clear() { sessionStorage.removeItem(KEY); }
  function touch() {
    var s = get();
    if (s) { s.lastActive = Date.now(); sessionStorage.setItem(KEY, JSON.stringify(s)); }
  }
  function getToken() {
    var s = get();
    if (!s) return "";
    if (s.expiresAt && Date.now() > s.expiresAt) { clear(); return ""; }
    if (s.lastActive && Date.now() - s.lastActive > IDLE_MS) { clear(); return ""; }
    return s.token || "";
  }
  function isLoggedIn() { return !!getToken(); }
  return { set: set, clear: clear, touch: touch, getToken: getToken, isLoggedIn: isLoggedIn, IDLE_MS: IDLE_MS };
})();

window.Admin = (function () {
  "use strict";

  var loginEl, consoleEl, loginForm, pwInput, loginError, loginBtn;
  var draft = null;
  var saveQueue = [];
  var enqueueing = false;
  var articlesById = {};   // 편집용 전체 기사(숨김 포함) 원본(한글 키)
  var dirty = false;       // 저장하지 않은 편집 여부
  var idleTimer = null;
  var redrawOrder = function () {}; // 순서 목록 다시 그리기(buildOrderSection 이 채움)

  function init() {
    loginEl = document.getElementById("admin-login");
    consoleEl = document.getElementById("admin-console");
    loginForm = document.getElementById("login-form");
    pwInput = document.getElementById("admin-password");
    loginError = document.getElementById("login-error");
    loginBtn = document.getElementById("login-submit");

    loginForm.addEventListener("submit", onLogin);

    // 보안 강화: 탭 숨김/블러 시 자동 로그아웃
    window.addEventListener("blur", onBlurLogout);
    document.addEventListener("visibilitychange", function () {
      if (document.hidden) onBlurLogout();
    });
    // 관리자 영역에서 조작하면 유휴 타이머를 되살린다
    ["pointerdown", "keydown"].forEach(function (evt) {
      document.addEventListener(evt, onActivity, true);
    });
  }

  function inAdmin() {
    return consoleEl && !consoleEl.hidden;
  }

  function onBlurLogout() {
    // 콘솔이 열려 있는 동안에만 세션을 파기(열람 화면에서는 세션이 이미 없음)
    if (inAdmin() && AdminSession.isLoggedIn()) {
      AdminSession.clear();
      stopIdleTimer();
      showLogin();
    }
  }

  function onActivity() {
    if (inAdmin() && AdminSession.isLoggedIn()) {
      AdminSession.touch();
      startIdleTimer();
    }
  }

  function startIdleTimer() {
    stopIdleTimer();
    idleTimer = setTimeout(function () {
      if (inAdmin() && !AdminSession.isLoggedIn()) { showLogin(); }
      else if (inAdmin()) { AdminSession.clear(); showLogin(); }
    }, AdminSession.IDLE_MS + 500);
  }

  function stopIdleTimer() {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  }

  /* 관리자 영역을 떠날 때 호출(app.js). 저장 안 한 편집이 있으면 확인 후 세션 파기.
     반환: 떠나도 되면 true, 사용자가 취소하면 false. */
  function leave() {
    if (dirty) {
      var ok = window.confirm("저장하지 않은 변경사항이 있습니다. 그래도 나가시겠습니까?");
      if (!ok) return false;
    }
    dirty = false;
    stopIdleTimer();
    AdminSession.clear();
    return true;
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
    consoleEl.textContent = "";
    loginError.hidden = true;
    if (pwInput) { pwInput.value = ""; pwInput.focus(); }
  }

  function showConsole() {
    loginEl.hidden = true;
    consoleEl.hidden = false;
    pwInput.value = "";
    AdminSession.touch();
    startIdleTimer();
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
    dirty = false;
    stopIdleTimer();
    AdminSession.clear();
    showLogin();
  }

  /* ---------- 콘솔 렌더 ---------- */
  function renderConsole() {
    consoleEl.textContent = "관리자 설정을 불러오는 중…";
    // 관리자는 숨김 기사까지 편집해야 하므로 인증된 listAllArticles(POST)로 전체 행을 읽는다.
    // (읽기지만 공개 스냅샷에는 없는 숨김 기사가 필요하므로 큐가 아닌 직접 호출)
    var token = AdminSession.getToken();
    var listReq = API.postToScript({ action: "listAllArticles", token: token })
      .then(function (json) { return (json && json.articles) || []; })
      .catch(function () { return null; }); // 실패 시 공개 스냅샷으로 폴백

    Promise.all([listReq, API.getSettings(), API.getArticles()])
      .then(function (r) {
        if (!token || AdminSession.getToken() !== token || !inAdmin()) return;
        var rawAll = r[0];
        var settings = r[1].data;
        var publicArticles = r[2].data || [];

        // rawAll(한글 키, 숨김 포함)을 편집용 정규화. 실패하면 공개분으로 폴백.
        var articles;
        if (rawAll) {
          articles = rawAll.map(function (row) { return API._normalizeArticle(row); });
        } else {
          articles = publicArticles;
        }

        articlesById = {};
        articles.forEach(function (a) { articlesById[a.id] = a; });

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
        dirty = false;
        consoleEl.innerHTML = "";
        consoleEl.appendChild(buildToolbar());
        consoleEl.appendChild(buildSettingsSection());
        consoleEl.appendChild(buildEditorSection(articles));
        consoleEl.appendChild(buildOrderSection(articles));
        consoleEl.appendChild(buildDbSection(articles));
      })
      .catch(function (err) {
        if (!token || AdminSession.getToken() !== token || !inAdmin()) return;
        consoleEl.innerHTML = '<p class="reader__status is-error">데이터를 불러오지 못했습니다: ' +
          escapeHtml(err.message || "오류") + "</p>";
      });
  }

  function markDirty() { dirty = true; }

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
      redrawOrder();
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

  // 지면 5색(분홍·파랑·초록·보라·주황) 이름 — 스와치 라벨용
  var TONE_NAMES = ["분홍", "파랑", "초록", "보라", "주황"];

  function toneName(color) {
    return TONE_NAMES[Reader.toneIndexOf(color)] || color;
  }

  // 기사 색상은 여기서만 바꾼다: 편집기의 선택 상자와 순서 목록의 스와치를 함께 맞춘다
  function setArticleColor(id, color) {
    draft.colors[id] = color;
    if (articlesById[id]) articlesById[id].color = color;
    markDirty();
    eachWithId(".order-item", id, function (item) { paintOrderItem(item, color); });
    eachWithId(".editor-item", id, function (item) { item.querySelector("select").value = color; });
  }

  function eachWithId(selector, id, fn) {
    consoleEl.querySelectorAll(selector).forEach(function (node) {
      if (node.getAttribute("data-id") === id) fn(node);
    });
  }

  // 순서 목록 한 줄의 색 띠를 열람 화면과 같은 규칙으로 칠하고 활성 스와치를 표시
  function paintOrderItem(item, color) {
    Reader.paintBlock(item, color, draft.blockColor, Number(item.getAttribute("data-color-index")));
    item.querySelectorAll(".tone-swatch").forEach(function (sw) {
      sw.setAttribute("aria-pressed", sw.getAttribute("data-color") === (color || "").toLowerCase() ? "true" : "false");
    });
  }

  function statusBadge(published) {
    var badge = document.createElement("span");
    paintBadge(badge, published);
    return badge;
  }
  function paintBadge(badge, published) {
    badge.className = "status-badge" + (published ? "" : " is-hidden");
    badge.textContent = published ? "게시" : "숨김";
  }

  /* ---------- 배치(순서) + 기사별 색상(5색 한정) ---------- */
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
      markDirty();
      redraw();
    });
    controls.appendChild(orderStatus);
    controls.appendChild(resetOrder);
    sec.appendChild(controls);

    var ul = document.createElement("ul");
    ul.className = "order-list";
    ul.id = "order-list";

    function redraw() {
      var hasOrder = draft.publicationOrder.length > 0;
      orderStatus.textContent = hasOrder ? "지정한 순서로 표시" : "무작위 순서로 표시";
      resetOrder.disabled = !hasOrder;
      ul.innerHTML = "";
      var shown = 0; // 방문자에게 보이는 기사만 세어야 5색 순환이 열람 화면과 맞는다
      draft.order.forEach(function (id, idx) {
        var a = articlesById[id];
        if (!a) return;
        var li = document.createElement("li");
        li.className = "order-item";
        li.setAttribute("data-id", id);
        li.setAttribute("data-color-index", shown);
        if (a.published) shown++;

        // 드래그 손잡이 + draggable
        li.setAttribute("draggable", "true");
        var handle = elDiv("order-item__drag");
        handle.setAttribute("aria-hidden", "true");
        handle.textContent = "\u2630"; // ☰
        li.appendChild(handle);
        wireDrag(li, idx);

        var name = elDiv("order-item__title");
        name.textContent = hasOrder ? (idx + 1) + ". " + a.title : a.title;
        li.appendChild(name);
        if (!a.published) li.appendChild(statusBadge(false));

        // 기사별 색상: 5색 스와치 + 기본색만 (자유 색상 입력 없음)
        var toneWrap = elDiv("order-item__tones");
        TONE_NAMES.forEach(function (toneLabel, i) {
          toneWrap.appendChild(swatch(id, Reader.toneHex(i), a.title + " " + toneLabel + " 색상"));
        });
        // 기본색(지우기 → 기본/5색 순환 따름)
        toneWrap.appendChild(swatch(id, "", a.title + " 기본색(기본 순환 따름)"));
        li.appendChild(toneWrap);
        paintOrderItem(li, draft.colors[id]);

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

    function swatch(id, color, label) {
      var sw = button("", "tone-swatch" + (color ? "" : " tone-swatch--default"), function () { setArticleColor(id, color); });
      sw.setAttribute("data-color", color.toLowerCase());
      sw.setAttribute("aria-label", label);
      if (color) sw.style.backgroundColor = color;
      return sw;
    }

    function move(idx, dir) {
      var j = idx + dir;
      if (j < 0 || j >= draft.order.length) return;
      var t = draft.order[idx];
      draft.order[idx] = draft.order[j];
      draft.order[j] = t;
      draft.publicationOrder = draft.order.slice();
      markDirty();
      redraw();
      var movedControls = ul.children[j].querySelectorAll(".order-item__btns button");
      var nextControl = movedControls[dir < 0 ? 0 : 1];
      (nextControl.disabled ? movedControls[dir < 0 ? 1 : 0] : nextControl).focus();
    }

    // 드래그 앤 드롭 재배치(접근성용 ▲▼ 는 그대로 유지)
    function wireDrag(li, idx) {
      li.addEventListener("dragstart", function (ev) {
        li.classList.add("is-dragging");
        if (ev.dataTransfer) {
          ev.dataTransfer.effectAllowed = "move";
          try { ev.dataTransfer.setData("text/plain", li.getAttribute("data-id")); } catch (e) {}
        }
      });
      li.addEventListener("dragend", function () {
        li.classList.remove("is-dragging");
        Array.prototype.forEach.call(ul.children, function (c) { c.classList.remove("is-drop-target", "is-drop-after"); });
      });
      li.addEventListener("dragover", function (ev) {
        ev.preventDefault();
        if (ev.dataTransfer) ev.dataTransfer.dropEffect = "move";
        li.classList.add("is-drop-target");
        // 아래로 끌면 놓은 줄의 뒤에, 위로 끌면 앞에 들어가므로 표시 선도 그 자리에 긋는다
        var dragged = ul.querySelector(".is-dragging");
        li.classList.toggle("is-drop-after", !!dragged && Array.prototype.indexOf.call(ul.children, dragged) < idx);
      });
      li.addEventListener("dragleave", function () {
        li.classList.remove("is-drop-target");
      });
      li.addEventListener("drop", function (ev) {
        ev.preventDefault();
        var fromId = ev.dataTransfer ? ev.dataTransfer.getData("text/plain") : "";
        var toId = li.getAttribute("data-id");
        if (!fromId || fromId === toId) return;
        var from = draft.order.indexOf(fromId);
        var to = draft.order.indexOf(toId);
        if (from === -1 || to === -1) return;
        draft.order.splice(from, 1);
        draft.order.splice(to, 0, fromId);
        draft.publicationOrder = draft.order.slice();
        markDirty();
        redraw();
      });
    }

    redrawOrder = redraw;
    redraw();
    sec.appendChild(ul);
    return sec;
  }

  /* ---------- 기사 CRUD 편집기 ---------- */
  function buildEditorSection(articles) {
    var sec = elDiv("admin-section");
    sec.appendChild(sectionTitle("기사 편집"));

    var toolbar = elDiv("editor-toolbar");
    toolbar.appendChild(button("기사 추가", "btn btn--primary", function () { addArticle(ul); }));
    sec.appendChild(toolbar);

    var ul = document.createElement("ul");
    ul.className = "editor-list";
    ul.id = "editor-list";

    articles.forEach(function (a) { ul.appendChild(buildEditorItem(a)); });
    sec.appendChild(ul);
    return sec;
  }

  function buildEditorItem(a) {
    var li = document.createElement("li");
    li.className = "editor-item";
    li.setAttribute("data-id", a.id);

    var details = document.createElement("details");
    var summary = document.createElement("summary");
    summary.className = "editor-item__summary";
    var badge = statusBadge(a.published);
    var label = document.createElement("span");
    label.textContent = a.title || "(제목 없음)";
    summary.appendChild(badge);
    summary.appendChild(label);
    details.appendChild(summary);

    var fields = elDiv("editor-fields");
    fields.appendChild(editorText("제목", a.title, function (v) { a.title = v; label.textContent = v || "(제목 없음)"; markDirty(); redrawOrder(); }));
    fields.appendChild(editorText("부제", a.subtitle, function (v) { a.subtitle = v; markDirty(); }));
    fields.appendChild(editorText("섹션", a.section, function (v) { a.section = v; markDirty(); }));
    fields.appendChild(editorTextarea("전문", a.lede, function (v) { a.lede = v; markDirty(); }));
    fields.appendChild(editorTextarea("본문", a.body, function (v) { a.body = v; markDirty(); }));
    fields.appendChild(editorText("출처", a.source, function (v) { a.source = v; markDirty(); }));
    fields.appendChild(editorText("핵심어(쉼표 구분)", (a.keywords || []).join(", "), function (v) { a._keywordsRaw = v; markDirty(); }));
    fields.appendChild(editorTextarea("사진(한 줄에 URL | 캡션)", a._photosRaw != null ? a._photosRaw : photosToText(a.photos), function (v) { a._photosRaw = v; markDirty(); }));

    // 색상: 5색 + 기본색 셀렉트(자유 색상 입력 없음)
    fields.appendChild(editorColorSelect("색상", a));

    // 게시여부
    fields.appendChild(editorCheckbox("게시", a.published, function (v) {
      a.published = v;
      paintBadge(badge, v);
      markDirty();
      redrawOrder();
    }));

    var actions = elDiv("editor-item__actions");
    actions.appendChild(button("이 기사 저장", "btn btn--primary", function () { saveArticleEdit(a); }));
    actions.appendChild(button("숨김(삭제)", "btn btn--danger", function () { hideArticle(a, badge); }));
    fields.appendChild(actions);

    details.appendChild(fields);
    li.appendChild(details);
    return li;
  }

  function addArticle(ul) {
    var id = "a" + Date.now();
    var a = {
      id: id, title: "새 기사", subtitle: "", section: "", lede: "", body: "",
      source: "", keywords: [], photos: [], image: "", color: "", published: true,
      _photosRaw: ""
    };
    articlesById[id] = a;
    draft.order.push(id);
    draft.colors[id] = "";
    markDirty();
    redrawOrder();
    var item = buildEditorItem(a);
    ul.insertBefore(item, ul.firstChild);
    var det = item.querySelector("details");
    if (det) det.open = true;
  }

  // 편집 내용을 서버 저장(saveArticle 액션) — 큐 경유
  function saveArticleEdit(a) {
    if (!requireSession()) return;
    var keywords = a._keywordsRaw != null
      ? a._keywordsRaw.split(/[,·]/).map(function (s) { return s.trim(); }).filter(Boolean).join(", ")
      : (a.keywords || []).join(", ");
    var photos = a._photosRaw != null ? a._photosRaw : photosToText(a.photos);
    var payload = {
      id: a.id,
      "제목": a.title || "",
      "부제": a.subtitle || "",
      "섹션": a.section || "",
      "전문": a.lede || "",
      "본문": a.body || "",
      "출처": a.source || "",
      "핵심어": keywords,
      "사진": photos,
      "색상": a.color || "",
      "게시여부": a.published ? "TRUE" : "FALSE"
    };
    enqueueWrite("saveArticle", payload);
  }

  function hideArticle(a, badge) {
    if (!requireSession()) return;
    if (!window.confirm("이 기사를 숨길까요? (행은 유지되고 방문자에게는 보이지 않습니다)")) return;
    a.published = false;
    paintBadge(badge, false);
    redrawOrder();
    enqueueWrite("deleteArticle", { id: a.id });
  }

  function requireSession() {
    if (!AdminSession.isLoggedIn()) {
      alert("세션이 만료되었습니다. 다시 로그인해 주세요.");
      logout();
      return false;
    }
    return true;
  }

  function enqueueWrite(action, payload) {
    WriteQueue.enqueue(action, payload)
      .then(function () { dirty = false; })
      .catch(function (err) { alert("저장 요청을 시작할 수 없습니다: " + (err.message || err)); });
  }

  function photosToText(photos) {
    if (!photos || !photos.length) return "";
    return photos.map(function (p) {
      return p.caption ? (p.src + " | " + p.caption) : p.src;
    }).join("\n");
  }

  /* ---------- DB 보기(읽기 전용) ---------- */
  function buildDbSection(articles) {
    var sec = document.createElement("details");
    sec.className = "admin-section admin-db";
    var summary = document.createElement("summary");
    summary.className = "admin-section__title";
    summary.textContent = "전체 기사 목록 · " + articles.length + "건";
    sec.appendChild(summary);
    var help = document.createElement("p");
    help.className = "admin-db__help";
    help.textContent = "저장된 내용을 확인하는 표입니다. 수정은 위의 기사 편집에서 합니다.";
    sec.appendChild(help);

    var wrap = elDiv("db-table-wrap");
    wrap.tabIndex = 0;
    wrap.setAttribute("role", "region");
    wrap.setAttribute("aria-label", "전체 기사 표");
    var table = document.createElement("table");
    table.className = "db-table";

    var cols = ["id", "제목", "부제", "섹션", "전문", "본문", "출처", "핵심어", "색상", "게시"];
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
      tr.appendChild(td(a.section));
      tr.appendChild(tdClip(a.lede));
      tr.appendChild(tdClip(a.body));
      tr.appendChild(td(a.source));
      tr.appendChild(td((a.keywords || []).join(", ")));
      tr.appendChild(tdColor(a.color));
      var state = document.createElement("td");
      state.appendChild(statusBadge(a.published));
      tr.appendChild(state);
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

    // 빈 값으로 저장하면 기본색(기본 블록 색상 또는 5색 순환)을 따른다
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
      return (record.action === "saveSettings" || record.action === "saveArticle" || record.action === "deleteArticle")
        && record.state !== "done";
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
  /* ---------- 편집기 필드 유틸 ---------- */
  var fieldSeq = 0;
  function editorField(labelText, control) {
    var f = elDiv("editor-field");
    var l = document.createElement("label");
    l.textContent = labelText;
    l.htmlFor = control.id = "editor-field-" + (++fieldSeq);
    f.appendChild(l);
    f.appendChild(control);
    return f;
  }
  function editorText(labelText, value, onInput) {
    var i = document.createElement("input");
    i.type = "text";
    i.value = value || "";
    i.addEventListener("input", function () { onInput(i.value); });
    return editorField(labelText, i);
  }
  function editorTextarea(labelText, value, onInput) {
    var t = document.createElement("textarea");
    t.value = value || "";
    t.addEventListener("input", function () { onInput(t.value); });
    return editorField(labelText, t);
  }
  function editorColorSelect(labelText, a) {
    var sel = document.createElement("select");
    function option(value, text) {
      var o = document.createElement("option");
      o.value = value;
      o.textContent = text;
      sel.appendChild(o);
    }
    option("", "기본색(기본 순환)");
    TONE_NAMES.forEach(function (name, i) { option(Reader.toneHex(i), name); });
    // 시트에 직접 적은 5색 밖의 색은 사라지지 않게 그대로 보여 준다
    if (a.color && Reader.toneIndexOf(a.color) === -1) option(a.color, "시트에서 지정한 색 " + a.color);
    sel.value = a.color ? (Reader.toneIndexOf(a.color) === -1 ? a.color : Reader.toneHex(Reader.toneIndexOf(a.color))) : "";
    sel.addEventListener("change", function () { setArticleColor(a.id, sel.value); });
    return editorField(labelText, sel);
  }
  function editorCheckbox(labelText, checked, onChange) {
    var f = elDiv("editor-field");
    var l = document.createElement("label");
    l.className = "editor-field__check";
    var c = document.createElement("input");
    c.type = "checkbox";
    c.checked = !!checked;
    c.addEventListener("change", function () { onChange(c.checked); });
    l.appendChild(c);
    l.appendChild(document.createTextNode(labelText));
    f.appendChild(l);
    return f;
  }

  function td(text) { var c = document.createElement("td"); c.textContent = text || ""; return c; }
  function tdColor(color) {
    var c = document.createElement("td");
    c.className = "col-tone";
    if (color) {
      var sw = document.createElement("span");
      sw.className = "db-table__tone";
      sw.style.backgroundColor = color;
      c.appendChild(sw);
      c.appendChild(document.createTextNode(toneName(color)));
    } else {
      c.textContent = "기본색";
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
    leave: leave,
    logout: logout,
    inAdmin: inAdmin,
    refresh: renderConsole,
    updateSaveState: updateSaveState,
    _isDirty: function () { return dirty; }
  };
})();
