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
  // 저장하지 않은 편집이 있는 대상: 기사 객체들, 또는 draft(표시 설정·배치·색상)
  var unsaved = new Set();
  var uploading = {};      // 사진을 올리는 중인 기사 id
  var preparingUploads = {}; // 파일을 읽어 큐에 넣기 전인 기사 id
  var saveAfterUpload = {}; // 사진이 올라간 뒤 저장할 기사 id
  var uploadsDone = 0;     // 끝난 업로드 수(목록을 불러오는 사이 끝났는지 확인용)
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

    // 보안: 관리자 화면에서 조작할 때마다 유휴 타이머를 되살린다.
    // (blur/탭 숨김 자동 로그아웃은 모바일 색상 선택·주소창 조작 등에서
    //  즉시 튕겨나오는 문제가 있어 제거했다. 세션은 '관리자 영역을 벗어날 때'
    //  app.js 의 Admin.leave() 에서 파기하고, 그 외에는 유휴 시간으로만 만료한다.)
    ["pointerdown", "keydown"].forEach(function (evt) {
      document.addEventListener(evt, onActivity, true);
    });
    // 창을 닫거나 새로고침할 때도 브라우저가 확인하게 한다
    window.addEventListener("beforeunload", function (e) {
      if (unsaved.size) { e.preventDefault(); e.returnValue = ""; }
    });
  }

  function inAdmin() {
    return consoleEl && !consoleEl.hidden;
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
    if (unsaved.size) {
      // 저장 버튼이 기사마다 따로 있으므로 무엇이 남았는지 알려 준다
      var names = [];
      unsaved.forEach(function (item) {
        names.push(item === draft ? "· 표시 설정·배치·색상" : "· 기사: " + (item.title || "(제목 없음)"));
      });
      var ok = window.confirm("저장하지 않은 변경사항이 있습니다.\n" + names.join("\n") + "\n그래도 나가시겠습니까?");
      if (!ok) return false;
    }
    unsaved.clear();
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
    unsaved.clear(); // 아래에서 콘솔을 비우므로 남은 편집도 없다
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
    WriteQueue.resume();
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
    stopIdleTimer();
    AdminSession.clear();
    showLogin();
  }

  /* ---------- 콘솔 렌더 ---------- */
  function renderConsole() {
    consoleEl.innerHTML = '<p class="reader__status">관리자 설정을 불러오는 중…</p>';
    // 관리자는 숨김 기사까지 편집해야 하므로 인증된 listAllArticles(POST)로 전체 행을 읽는다.
    // (읽기지만 공개 스냅샷에는 없는 숨김 기사가 필요하므로 큐가 아닌 직접 호출)
    var token = AdminSession.getToken();
    var uploadsSeen = uploadsDone;
    saveAfterUpload = {};
    var contentReq = API.postToScript({ action: "listAllArticles", token: token })
      .then(function (json) {
        if (!json || !Array.isArray(json.articles)) throw new API.ApiError("PARSE", "전체 기사 목록을 읽을 수 없습니다.");
        return {
          articles: json.articles.map(API._normalizeArticle),
          settings: json.settings && API._normalizeSettings(json.settings)
        };
      })
      .catch(function () {
        return API.getArticles().then(function (result) { return { articles: result.data }; });
      });

    contentReq.then(function (result) {
      if (result.settings) return result;
      return API.getSettings().then(function (response) {
        result.settings = response.data;
        return result;
      });
    })
      .then(function (result) {
        if (!token || AdminSession.getToken() !== token || !inAdmin()) return;
        // 불러오는 사이 업로드가 끝났으면 방금 읽은 목록에 그 사진이 없을 수 있어 다시 읽는다
        if (uploadsDone !== uploadsSeen) return renderConsole();
        var articles = result.articles;
        var settings = result.settings;

        articlesById = {};
        articles.forEach(function (a) { articlesById[a.id] = a; });

        // 기사별 색은 설정 시트의 colors 맵(기사 id 기준)에서 불러온다
        var colors = {};
        articles.forEach(function (a) {
          colors[a.id] = (settings.colors && settings.colors[a.id]) || "";
        });
        draft = {
          headerTitle: settings.headerTitle,
          issueDate: settings.issueDate,
          blockColor: settings.blockColor,
          order: buildOrder(settings.order, articles),
          publicationOrder: settings.order.slice(),
          colors: colors,
          pageCopy: {},
          editedPageCopy: new Set()
        };
        API.PAGE_COPY_FIELDS.forEach(function (field) {
          draft.pageCopy[field.key] = settings[field.key];
        });
        unsaved.clear();
        consoleEl.innerHTML = "";
        consoleEl.appendChild(buildToolbar());
        consoleEl.appendChild(buildSettingsSection());
        consoleEl.appendChild(buildPageCopySection());
        consoleEl.appendChild(buildEditorSection(articles));
        consoleEl.appendChild(buildOrderSection(articles));
        consoleEl.appendChild(buildDbSection(articles));
      })
      .catch(function (err) {
        if (!token || AdminSession.getToken() !== token || !inAdmin()) return;
        var status = document.createElement("p");
        status.className = "reader__status is-error";
        status.textContent = "데이터를 불러오지 못했습니다. " + (err.message || "잠시 후 다시 시도해 주세요.");
        consoleEl.textContent = "";
        consoleEl.appendChild(status);
        consoleEl.appendChild(button("다시 불러오기", "btn btn--primary", function () {
          if (requireSession()) renderConsole();
        }));
      });
  }

  function markDirty(item) { unsaved.add(item); }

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
    actions.appendChild(saveBtn);

    var publishBtn = button("시트 변경 게시", "btn", publishSheet);
    publishBtn.id = "admin-publish-sheet-btn";
    actions.appendChild(publishBtn);
    setSaveButtons(saveBtn, publishBtn);

    actions.appendChild(button("열람으로 돌아가기", "btn btn--ghost", function () {
      App.showReader();
    }));
    actions.appendChild(button("로그아웃", "btn", function () { if (leave()) showLogin(); }));

    bar.appendChild(actions);
    return bar;
  }

  /* ---------- 설정(헤더/발행월/색상) ---------- */
  function buildSettingsSection() {
    var sec = elDiv("admin-section");
    sec.appendChild(sectionTitle("표시 설정 · 블록 색상"));

    var row = elDiv("settings-row");

    row.appendChild(textField("admin-header-title", "헤더 제목", draft.headerTitle, function (v) { draft.headerTitle = v; markDirty(draft); }));
    row.appendChild(textField("admin-issue-date", "발행 표시", draft.issueDate, function (v) { draft.issueDate = v; markDirty(draft); }));

    // 색상 피커
    var colorField = elDiv("settings-field");
    var lbl = document.createElement("label");
    lbl.textContent = "기본 블록 색상";
    lbl.htmlFor = "admin-block-color";
    var color = document.createElement("input");
    color.id = lbl.htmlFor;
    color.type = "color";
    // 기본 색상을 지정하지 않으면 지면 5색(분홍·파랑·초록·보라·주황)을 순서대로 쓴다
    var paperBtn = button("", "btn btn--small btn--ghost", function () { setBlockColor(Reader.PAPER_PALETTE); });
    color.addEventListener("input", function () { setBlockColor(color.value); });

    function setBlockColor(value) {
      draft.blockColor = value;
      markDirty(draft);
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

  function buildPageCopySection() {
    var sec = elDiv("admin-section");
    sec.appendChild(sectionTitle("제호 아래 띠 · 페이지 하단"));
    var help = document.createElement("p");
    help.className = "settings-copy-note";
    help.textContent = "표시 문구를 비우면 해당 항목이 숨겨집니다. 홈페이지 주소는 http:// 또는 https://로 시작합니다.";
    sec.appendChild(help);
    var row = elDiv("settings-row settings-row--page-copy");
    API.PAGE_COPY_FIELDS.forEach(function (field) {
      var key = field.key;
      row.appendChild(textField("admin-page-copy-" + key, field.label, draft.pageCopy[key], function (value) {
        draft.pageCopy[key] = value;
        draft.editedPageCopy.add(key);
        markDirty(draft);
      }, { type: key === "imprintWebsiteUrl" ? "url" : "text", limit: field.limit }));
    });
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
    markDirty(draft);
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
  // 시트에서 직접 숨긴 행 표시(게시여부와 별개)
  function sheetHiddenBadge() {
    var badge = statusBadge(false);
    badge.textContent = "시트 숨김";
    return badge;
  }
  // 방문자에게 실제로 보이는 기사인지(게시여부와 시트 행 숨김을 함께 본다)
  function isPublic(a) { return a.published && !a.hiddenInSheet; }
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
      markDirty(draft);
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
        if (isPublic(a)) shown++;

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
        if (!isPublic(a)) li.appendChild(a.hiddenInSheet ? sheetHiddenBadge() : statusBadge(false));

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
        var up = button("\u25B2", "btn btn--icon", function () { move(idx, -1); });
        up.disabled = idx === 0;
        up.setAttribute("aria-label", a.title + " 위로 이동");
        var down = button("\u25BC", "btn btn--icon", function () { move(idx, +1); });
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
      markDirty(draft);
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
        markDirty(draft);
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
    if (a.hiddenInSheet) summary.appendChild(sheetHiddenBadge());
    summary.appendChild(label);
    details.appendChild(summary);

    var fields = elDiv("editor-fields");
    fields.appendChild(editorText("제목", a.title, function (v) { a.title = v; label.textContent = v || "(제목 없음)"; markDirty(a); redrawOrder(); }));
    fields.appendChild(editorText("부제", a.subtitle, function (v) { a.subtitle = v; markDirty(a); }));
    fields.appendChild(editorText("섹션", a.section, function (v) { a.section = v; markDirty(a); }));
    fields.appendChild(editorTextarea("전문", a.lede, function (v) { a.lede = v; markDirty(a); }));
    fields.appendChild(editorTextarea("본문", a.body, function (v) { a.body = v; markDirty(a); }));
    fields.appendChild(editorText("기자(글쓴이)", a.author, function (v) { a.author = v; markDirty(a); }));
    fields.appendChild(editorTextarea("출처 (한 줄에 하나, 링크는 자료명 | URL)", a.source, function (v) { a.source = v; markDirty(a); }));
    fields.appendChild(editorText("핵심어(쉼표 구분)", (a.keywords || []).join(", "), function (v) { a._keywordsRaw = v; markDirty(a); }));
    fields.appendChild(buildPhotoManager(a));

    // 색상: 5색 + 기본색 셀렉트(자유 색상 입력 없음). 값은 설정의 colors 맵에 저장
    fields.appendChild(editorColorSelect("색상", a));

    // 게시여부
    fields.appendChild(editorCheckbox("게시", a.published, function (v) {
      a.published = v;
      paintBadge(badge, v);
      markDirty(a);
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

  /* ---------- 사진 관리자 (업로드 / 이동 / 캡션 / 재배치 / 떼어내기) ---------- */
  // a._photosRaw(한 줄 "URL | 캡션")을 기준으로 동작한다. 서버 저장은 기존 saveArticle 경로.
  function photoLines(a) {
    var raw = a._photosRaw != null ? a._photosRaw : photosToText(a.photos);
    return String(raw || "").split(/\r?\n/).filter(function (s) { return s.trim(); });
  }
  function setPhotoLines(a, lines) {
    a._photosRaw = lines.join("\n");
    if (a._syncPhotoText) a._syncPhotoText();
    markDirty(a);
  }
  function parsePhotoLine(line) {
    var m = String(line || "").split(/\|(.*)/s);
    return { src: String(m[0] || "").trim(), caption: String(m[1] || "").trim() };
  }
  function composePhotoLine(src, caption) {
    return caption ? (src + " | " + caption) : src;
  }

  function buildPhotoManager(a) {
    var f = elDiv("editor-field photo-manager");
    f.setAttribute("role", "group");
    f.setAttribute("aria-label", "사진");
    var lbl = elDiv("editor-field__label");
    lbl.textContent = "사진";
    f.appendChild(lbl);

    var list = elDiv("photo-list");
    f.appendChild(list);

    function redraw() {
      list.innerHTML = "";
      var lines = photoLines(a);
      lines.forEach(function (line, idx) {
        list.appendChild(buildPhotoRow(a, line, idx, lines.length, redraw));
      });
    }
    redraw();

    // 업로드: 기사에 사진을 추가(서버가 Drive 저장 + 사진 셀에 줄 추가 + 재게시)
    var upRow = elDiv("photo-upload");
    var sizeMb = (API.MAX_PHOTO_BYTES / (1024 * 1024)).toFixed(0);
    var file = document.createElement("input");
    file.type = "file";
    file.accept = "image/*";
    file.className = "photo-upload__input";
    file.setAttribute("aria-label", "사진 올리기");
    var note = document.createElement("span");
    note.className = "photo-upload__note";
    note.textContent = "최대 " + sizeMb + " MB · 비율 유지";
    file.addEventListener("change", function () {
      var chosen = file.files && file.files[0];
      if (!chosen) return;
      uploadPhoto(a, chosen);
      file.value = "";
    });
    upRow.appendChild(file);
    upRow.appendChild(note);
    f.appendChild(upRow);

    // 원문 편집(폴백): 직접 "URL | 캡션" 줄을 고치고 싶을 때
    var fallback = document.createElement("details");
    fallback.className = "photo-fallback";
    var fsum = document.createElement("summary");
    fsum.textContent = "직접 편집(URL | 캡션)";
    fallback.appendChild(fsum);
    var ta = document.createElement("textarea");
    ta.setAttribute("aria-label", "사진 주소와 캡션 직접 편집");
    ta.value = a._photosRaw != null ? a._photosRaw : photosToText(a.photos);
    ta.addEventListener("input", function () { a._photosRaw = ta.value; markDirty(a); });
    ta.addEventListener("change", redraw);
    fallback.appendChild(ta);
    f.appendChild(fallback);

    // 캡션 칸에서 고친 내용을 직접 편집 칸에도 맞춘다(따로 두면 옛 캡션으로 되돌아간다)
    a._syncPhotoText = function () {
      ta.value = a._photosRaw != null ? a._photosRaw : photosToText(a.photos);
    };
    a._redrawPhotos = function () {
      a._syncPhotoText();
      redraw();
    };
    // 올라간 사진을 끝에 한 줄만 더한다. 목록을 새로 그리지 않아 입력 중인 칸의 커서가 유지된다
    a._addPhoto = function (line) {
      var end = ta.value.length;
      ta.setRangeText((/[^\n]$/.test(ta.value) ? "\n" : "") + line, end, end, "preserve");
      a._photosRaw = ta.value;
      var total = photoLines(a).length;
      if (list.children.length !== total - 1) { redraw(); return; }
      if (list.lastChild) list.lastChild.querySelector(".photo-row__btns button:nth-child(2)").disabled = false;
      list.appendChild(buildPhotoRow(a, line, total - 1, total, redraw));
    };
    return f;
  }

  function buildPhotoRow(a, line, idx, total, redraw) {
    var parsed = parsePhotoLine(line);
    var row = elDiv("photo-row");

    var thumb = document.createElement("img");
    thumb.className = "photo-row__thumb";
    thumb.src = API._normalizePhotoUrl(parsed.src);
    thumb.alt = "";
    thumb.loading = "lazy";
    row.appendChild(thumb);

    var cap = document.createElement("input");
    cap.type = "text";
    cap.className = "photo-row__caption";
    cap.value = parsed.caption;
    cap.placeholder = "캡션";
    cap.setAttribute("aria-label", "사진 " + (idx + 1) + " 캡션");
    cap.addEventListener("input", function () {
      var lines = photoLines(a);
      lines[idx] = composePhotoLine(parsed.src, cap.value.trim());
      setPhotoLines(a, lines);
    });
    row.appendChild(cap);

    var btns = elDiv("photo-row__btns");
    var up = button("\u25B2", "btn btn--icon", function () { reorderPhoto(a, idx, -1, redraw); });
    up.disabled = idx === 0;
    up.setAttribute("aria-label", "사진 위로");
    var down = button("\u25BC", "btn btn--icon", function () { reorderPhoto(a, idx, +1, redraw); });
    down.disabled = idx === total - 1;
    down.setAttribute("aria-label", "사진 아래로");
    var moveBtn = button("이동", "btn btn--small", function () { movePhoto(a, idx); });
    moveBtn.setAttribute("aria-label", "다른 기사로 이동");
    var detach = button("떼어내기", "btn btn--small btn--danger", function () { detachPhoto(a, idx); });
    btns.appendChild(up);
    btns.appendChild(down);
    btns.appendChild(moveBtn);
    btns.appendChild(detach);
    row.appendChild(btns);
    return row;
  }

  function reorderPhoto(a, idx, dir, redraw) {
    var lines = photoLines(a);
    var j = idx + dir;
    if (j < 0 || j >= lines.length) return;
    var t = lines[idx]; lines[idx] = lines[j]; lines[j] = t;
    setPhotoLines(a, lines);
    if (a._redrawPhotos) a._redrawPhotos(); else redraw();
  }

  // 떼어내기: 줄을 제거한 뒤 Drive 파일 제목에 [미반영] 표시(markPhotoUnused)하고, 기사 저장.
  function detachPhoto(a, idx) {
    if (!requireSession()) return;
    var lines = photoLines(a);
    var removed = parsePhotoLine(lines[idx] || "");
    if (!window.confirm("이 사진을 기사에서 떼어낼까요? (Drive 파일 제목에 [미반영] 표시됩니다)")) return;
    lines.splice(idx, 1);
    setPhotoLines(a, lines);
    if (a._redrawPhotos) a._redrawPhotos();
    if (removed.src) WriteQueue.enqueue("markPhotoUnused", { url: removed.src });
    saveArticleEdit(a);
  }

  // 이동: 현재 기사에서 줄을 빼고 선택한 다른 기사에 붙인 뒤, 두 기사 모두 저장.
  function movePhoto(a, idx) {
    if (!requireSession()) return;
    var others = Object.keys(articlesById)
      .map(function (id) { return articlesById[id]; })
      .filter(function (o) { return o && o.id !== a.id; });
    if (!others.length) { alert("이동할 다른 기사가 없습니다."); return; }
    var labels = others.map(function (o, i) { return (i + 1) + ". " + (o.title || "(제목 없음)"); }).join("\n");
    var pick = window.prompt("사진을 옮길 기사 번호를 입력하세요:\n" + labels);
    if (pick == null) return;
    var n = parseInt(String(pick).trim(), 10);
    if (!(n >= 1 && n <= others.length)) { alert("올바른 번호가 아닙니다."); return; }
    var target = others[n - 1];

    var lines = photoLines(a);
    var moved = lines[idx];
    if (!moved) return;
    lines.splice(idx, 1);
    setPhotoLines(a, lines);
    if (a._redrawPhotos) a._redrawPhotos();

    var tLines = photoLines(target);
    tLines.push(moved);
    setPhotoLines(target, tLines);
    if (target._redrawPhotos) target._redrawPhotos();

    saveArticleEdit(a);
    saveArticleEdit(target);
  }

  // 업로드: payload 를 만들어 큐에 넣는다. 서버가 사진 셀에 줄을 추가하고 스냅샷을 재게시한다.
  // 기사 행이 시트에 있어야 사진을 붙일 수 있으므로 새 기사는 먼저 저장해야 한다.
  function uploadPhoto(a, chosenFile) {
    if (!requireSession()) return;
    if (a._unsavedNew) { alert("새 기사는 '이 기사 저장'을 먼저 누른 뒤 사진을 올려 주세요."); return; }
    var id = a.id;
    if (preparingUploads[id] || uploading[id]) {
      alert("이 기사의 사진 업로드를 먼저 마쳐 주세요.");
      return;
    }
    preparingUploads[id] = true;
    API.fileToUploadPayload(chosenFile, id, "")
      .then(function (payload) { return WriteQueue.enqueue("uploadPhoto", payload); })
      .then(function () { uploading[id] = true; })
      .catch(function (err) { alert("사진 업로드를 시작할 수 없습니다: " + (err.message || err)); })
      .finally(function () {
        delete preparingUploads[id];
        WriteQueue.getAllRecords().then(updateSaveState).catch(function () {});
      });
  }

  // 업로드 완료(app.js 의 onQueueDone). 콘솔을 다시 그리면 저장하지 않은 편집이 사라지므로
  // 서버가 시트에 붙인 것과 같은 줄을 화면의 사진 목록에도 더하기만 한다.
  function photoUploaded(rec, res) {
    uploadsDone++;
    var a = articlesById[rec.payload.articleId];
    if (!a || !a._addPhoto || !res || !res.embedUrl) return;
    var shown = photoLines(a).some(function (line) {
      return API._normalizePhotoUrl(parsePhotoLine(line).src) === res.embedUrl;
    });
    if (!shown) a._addPhoto(composePhotoLine(res.embedUrl, rec.payload.caption));
  }

  function addArticle(ul) {
    var id = "a" + Date.now();
    var a = {
      id: id, title: "새 기사", subtitle: "", section: "", lede: "", body: "",
      source: "", author: "", keywords: [], photos: [], image: "", published: true,
      _photosRaw: "", _unsavedNew: true
    };
    articlesById[id] = a;
    draft.order.push(id);
    draft.colors[id] = "";
    markDirty(a);
    redrawOrder();
    var item = buildEditorItem(a);
    ul.insertBefore(item, ul.firstChild);
    var det = item.querySelector("details");
    if (det) det.open = true;
  }

  // 편집 내용을 서버 저장(saveArticle 액션) — 큐 경유
  function saveArticleEdit(a) {
    if (!requireSession()) return;
    // 올리는 중에 저장하면 새 사진이 빠진 목록이 나중에 전송되어 시트의 사진을 지운다 → 올라간 뒤 저장
    if (preparingUploads[a.id] || uploading[a.id]) {
      saveAfterUpload[a.id] = true;
      markDirty(a);
      paintArticleSave(a.id);
      return;
    }
    var keywords = a._keywordsRaw != null
      ? a._keywordsRaw.split(/[,·]/).map(function (s) { return s.trim(); }).filter(Boolean).join(", ")
      : (a.keywords || []).join(", ");
    var photos = a._photosRaw != null ? a._photosRaw : photosToText(a.photos);
    // id가 비어 있는데 제목+부제가 있으면 저장 전에 자동 생성(시트 재배치·숨김이 계속 매칭되도록)
    if (!a.id && a.title && a.subtitle) {
      a.id = "a" + Date.now();
      articlesById[a.id] = a;
      if (draft && draft.colors && !(a.id in draft.colors)) draft.colors[a.id] = "";
    }
    var payload = {
      id: a.id,
      "제목": a.title || "",
      "부제": a.subtitle || "",
      "섹션": a.section || "",
      "전문": a.lede || "",
      "본문": a.body || "",
      "출처": a.source || "",
      "기자": a.author || "",
      "핵심어": keywords,
      "사진": photos,
      "게시여부": a.published ? "TRUE" : "FALSE"
    };
    enqueueWrite("saveArticle", payload, a);
  }

  function articleSaved(rec) {
    var article = articlesById[rec.payload.id];
    if (article) article._unsavedNew = false;
  }

  function paintArticleSave(id) {
    var waiting = !!saveAfterUpload[id];
    eachWithId(".editor-item", id, function (item) {
      var btn = item.querySelector(".editor-item__actions .btn--primary");
      btn.disabled = waiting;
      btn.textContent = waiting ? "사진을 올린 뒤 저장" : "이 기사 저장";
    });
  }

  function hideArticle(a, badge) {
    if (!requireSession()) return;
    if (!window.confirm("이 기사를 숨길까요? (행은 유지되고 방문자에게는 보이지 않습니다)")) return;
    a.published = false;
    paintBadge(badge, false);
    redrawOrder();
    WriteQueue.enqueue("deleteArticle", { id: a.id })
      .catch(function (err) { saveFailed(a, err); }); // 숨김만 보내므로 다른 편집은 저장 안 됨으로 남긴다
  }

  function requireSession() {
    if (!AdminSession.isLoggedIn()) {
      alert("세션이 만료되었습니다. 다시 로그인해 주세요.");
      logout();
      return false;
    }
    return true;
  }

  // payload 를 만든 시점까지가 저장분이다. 그 뒤에 고친 것은 다시 unsaved 에 들어간다
  function enqueueWrite(action, payload, item) {
    unsaved.delete(item);
    return WriteQueue.enqueue(action, payload).catch(function (err) { saveFailed(item, err); });
  }

  function saveFailed(item, err) {
    if (item) markDirty(item);
    alert("저장 요청을 시작할 수 없습니다: " + (err.message || err));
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

    var cols = ["id", "제목", "부제", "섹션", "전문", "본문", "출처", "기자", "핵심어", "색상", "게시"];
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
      tr.appendChild(td(a.author));
      tr.appendChild(td((a.keywords || []).join(", ")));
      tr.appendChild(tdColor(draft.colors[a.id] || ""));
      var state = document.createElement("td");
      state.appendChild(a.hiddenInSheet ? sheetHiddenBadge() : statusBadge(a.published));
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
    if (!requireSession()) return;
    if (enqueueing || saveQueue.length) return;
    if (draft.editedPageCopy.has("imprintWebsiteUrl")) {
      var website = document.getElementById("admin-page-copy-imprintWebsiteUrl");
      var value = website.value.trim();
      website.setCustomValidity(value && !API.normalizeWebsiteUrl(value) ? "http:// 또는 https://로 시작하는 주소를 입력해 주세요." : "");
      if (!website.reportValidity()) return;
    }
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
    draft.editedPageCopy.forEach(function (key) {
      payload[key] = draft.pageCopy[key].trim();
    });

    queueSettings(payload, draft);
  }

  function publishSheet() {
    if (!requireSession() || enqueueing || saveQueue.length) return;
    queueSettings({});
  }

  function queueSettings(payload, item) {
    enqueueing = true;
    setSaveButtons();
    enqueueWrite("saveSettings", payload, item)
      .then(function (record) {
        if (record && !saveQueue.some(function (entry) { return entry.id === record.id; })) {
          saveQueue.push(record);
        }
      })
      .finally(function () {
        enqueueing = false;
        setSaveButtons();
      });
  }

  function settingsSaved(rec) {
    if (!draft) return;
    draft.editedPageCopy.forEach(function (key) {
      if (draft.pageCopy[key].trim() === rec.payload[key]) draft.editedPageCopy.delete(key);
    });
  }

  function updateSaveState(records) {
    saveQueue = records.filter(function (record) {
      return (record.action === "saveSettings" || record.action === "saveArticle" || record.action === "deleteArticle")
        && record.state !== "done";
    });
    setSaveButtons();

    // 다시 보내거나 정리해야 하는 업로드도 끝날 때까지 기사 저장을 보류한다
    uploading = {};
    records.forEach(function (r) {
      if (r.action === "uploadPhoto" && r.state !== "done") {
        uploading[r.payload.articleId] = true;
      }
    });
    Object.keys(saveAfterUpload).forEach(function (id) {
      if (preparingUploads[id] || uploading[id] || !articlesById[id] || !AdminSession.isLoggedIn()) return;
      delete saveAfterUpload[id];
      paintArticleSave(id);
      saveArticleEdit(articlesById[id]);
    });
  }

  function setSaveButtons(saveBtn, publishBtn) {
    saveBtn = saveBtn || document.getElementById("admin-save-btn");
    publishBtn = publishBtn || document.getElementById("admin-publish-sheet-btn");
    if (!saveBtn || !publishBtn) return;
    var blocked = saveQueue.some(function (record) {
      return record.state === "manual" || record.state === "conflict";
    });
    saveBtn.disabled = enqueueing || saveQueue.length > 0;
    publishBtn.disabled = saveBtn.disabled;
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
  function textField(id, labelText, value, onInput, options) {
    var f = elDiv("settings-field");
    var l = document.createElement("label");
    l.textContent = labelText;
    l.htmlFor = id;
    var i = document.createElement("input");
    i.id = id;
    i.type = options ? options.type : "text";
    if (options) i.maxLength = options.limit;
    i.value = value || "";
    i.addEventListener("input", function () {
      i.setCustomValidity("");
      onInput(i.value);
    });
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
    var current = (draft && draft.colors) ? (draft.colors[a.id] || "") : "";
    option("", "기본색(기본 순환)");
    TONE_NAMES.forEach(function (name, i) { option(Reader.toneHex(i), name); });
    // 설정에 저장된 5색 밖의 색은 사라지지 않게 그대로 보여 준다
    if (current && Reader.toneIndexOf(current) === -1) option(current, "지정한 색 " + current);
    sel.value = current ? (Reader.toneIndexOf(current) === -1 ? current : Reader.toneHex(Reader.toneIndexOf(current))) : "";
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
  return {
    init: init,
    enter: enter,
    leave: leave,
    logout: logout,
    inAdmin: inAdmin,
    refresh: renderConsole,
    updateSaveState: updateSaveState,
    photoUploaded: photoUploaded,
    articleSaved: articleSaved,
    settingsSaved: settingsSaved,
    _isDirty: function () { return unsaved.size > 0; }
  };
})();
