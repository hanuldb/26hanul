/* =========================================================
   reader.js — 열람 탭
   - 정적 JSON 에서 기사/설정을 읽어 교지풍 카드로 렌더
   - 새로고침마다 무작위 셔플(설정의 order 가 있으면 우선 적용)
   - 블록 클릭 시 아코디언으로 전문/본문/출처 펼침·접힘
   - 읽기 실패 시 "마지막 성공 캐시" 폴백 안내
   ========================================================= */

window.Reader = (function () {
  "use strict";

  var gridEl, statusEl;
  var state = { articles: [], settings: null };
  var loading = false;        // 중복 로드 방지(동시 호출 가드)
  var pendingReload = false;  // 로드 중 재요청이 오면 1회만 예약
  var blocks = [];            // [{ grid, cards }] 2단으로 짜는 묶음(기사별=1개, 섹션별=섹션마다 1개)
  var viewMode = "article";   // "article"(기사별, 평면) | "section"(섹션별, 묶음)
  var orderedList = [];       // 현재 렌더 순서(보기 방식을 바꿔도 다시 섞지 않음)
  var UNCATEGORIZED = "기타"; // 섹션이 없는 기사 묶음 이름
  var searchField = "title";  // "title"(기사명) | "author"(기자명) | "section"(섹션명)
  var searchQuery = "";       // 현재 검색어(소문자 정규화 전의 원본)

  // 지면처럼 2단 편집, 좁은 화면은 1단
  var twoColumns = window.matchMedia("(min-width: 821px)");

  // blockColor 가 이 값(시트·서버의 초기값)이면 "지정 안 함"으로 보고 지면 5색을 순환한다.
  var PAPER_PALETTE = "#2e7d32";
  var TONE_COUNT = 5; // css/styles.css 의 --tone-1 … --tone-5

  function init() {
    gridEl = document.getElementById("article-grid");
    statusEl = document.getElementById("reader-status");
    twoColumns.addEventListener("change", function () { blocks.forEach(placeCards); });
    setupViewMode();
    setupSearch();
    setupLightbox();
    return load();
  }

  /* ---------- 보기 방식 토글(기사별 / 섹션별) ---------- */
  function setupViewMode() {
    var byArticle = document.getElementById("viewmode-article");
    var bySection = document.getElementById("viewmode-section");
    if (!byArticle || !bySection) return;
    byArticle.addEventListener("click", function () { setViewMode("article"); });
    bySection.addEventListener("click", function () { setViewMode("section"); });
  }

  function setViewMode(mode) {
    if (mode !== "article" && mode !== "section") return;
    if (viewMode === mode) return;
    viewMode = mode;
    reflectViewModeButtons();
    layoutArticles(); // 데이터와 순서는 유지, 재배치만(재fetch·재셔플 없음)
  }

  // 기사가 없으면 검색과 보기 방식도 보이지 않는다
  function showTools(visible) {
    var tools = document.getElementById("reader-tools");
    if (tools) tools.hidden = !visible;
  }

  function reflectViewModeButtons() {
    var byArticle = document.getElementById("viewmode-article");
    var bySection = document.getElementById("viewmode-section");
    if (byArticle) {
      byArticle.classList.toggle("is-active", viewMode === "article");
      byArticle.setAttribute("aria-pressed", viewMode === "article" ? "true" : "false");
    }
    if (bySection) {
      bySection.classList.toggle("is-active", viewMode === "section");
      bySection.setAttribute("aria-pressed", viewMode === "section" ? "true" : "false");
    }
  }

  /* ---------- 기사 검색(기사명 / 기자명 / 섹션명) ---------- */
  function setupSearch() {
    var fieldEl = document.getElementById("search-field");
    var inputEl = document.getElementById("search-input");
    if (!fieldEl || !inputEl) return;
    fieldEl.addEventListener("change", function () {
      searchField = fieldEl.value || "title";
      layoutArticles(); // 재fetch·재셔플 없이 이미 섞인 목록만 거른다
    });
    inputEl.addEventListener("input", function () {
      searchQuery = inputEl.value || "";
      layoutArticles();
    });
  }

  // 한글을 자모로 풀어 비교한다. "성남"을 치는 도중의 "성나"도 맞아야 결과가 깜빡이지 않는다
  function searchKey(text) {
    return String(text || "").toLowerCase().normalize("NFD");
  }

  // 검색어가 비어 있으면 그대로, 아니면 선택한 기준으로 부분 일치(대소문자 무시) 필터
  function filterBySearch(list) {
    var q = searchKey(searchQuery.trim().replace(/[ㄱ-ㅣ]+$/, "")); // 아직 글자가 안 된 끝 자모는 뺀다
    if (!q) return list;
    return list.filter(function (a) {
      var value;
      if (searchField === "author") value = a.author;
      else if (searchField === "section") value = a.section;
      else value = a.title;
      return searchKey(value).indexOf(q) !== -1;
    });
  }

  function setStatus(msg, kind) {
    if (!statusEl) return;
    statusEl.textContent = msg || "";
    statusEl.className = "reader__status" + (kind ? " is-" + kind : "");
  }

  function showSkeleton(n) {
    if (!gridEl) return;
    var html = "";
    for (var i = 0; i < (n || 6); i++) html += '<div class="skeleton-card"></div>';
    gridEl.innerHTML = html;
  }

  function load() {
    // 이미 로드 중이면 재진입하지 않고, 끝난 뒤 한 번만 다시 로드하도록 예약
    if (loading) { pendingReload = true; return Promise.resolve(); }
    loading = true;

    // 이미 기사가 있으면 스켈레톤 대신 기존 화면 유지(깜빡임 방지)
    if (!state.articles.length) showSkeleton(6);
    setStatus("기사를 불러오는 중…");

    return Promise.all([API.getArticles(), API.getSettings()])
      .then(function (results) {
        var artRes = results[0];
        var setRes = results[1];

        state.articles = artRes.data || [];
        state.settings = setRes.data;

        applySettings(state.settings);

        if (artRes.fromCache || setRes.fromCache) {
          setStatus("오프라인 또는 네트워크 지연: 마지막으로 저장된 내용을 표시합니다.", "error");
        } else {
          setStatus("");
        }

        render();
      })
      .catch(function (err) {
        // 정적 읽기 + 캐시 모두 실패 → 기존 화면이 있으면 보존
        if (!state.articles.length) {
          gridEl.innerHTML = "";
          showTools(false);
          setStatus("기사를 불러오지 못했습니다. 잠시 후 새로고침해 주세요. (" + (err.message || err.code || "오류") + ")", "error");
        } else {
          setStatus("최신 데이터를 가져오지 못했습니다. 이전 내용을 표시합니다.", "error");
        }
      })
      .then(function () {
        loading = false;
        if (pendingReload) { pendingReload = false; return load(); }
      });
  }

  function applySettings(s) {
    if (!s) return;
    var titleEl = document.getElementById("header-title");
    var dateEl = document.getElementById("issue-date");
    if (titleEl && s.headerTitle) titleEl.textContent = s.headerTitle;
    if (dateEl) dateEl.textContent = s.issueDate || "";
  }

  /* ---------- 블록 색상 ---------- */
  function isPaperPalette(blockColor) {
    return !blockColor || blockColor.toLowerCase() === PAPER_PALETTE;
  }

  // 우선순위: 기사별 색상 → 관리자가 정한 기본 색상 → 지면 5색(놓인 순서대로)
  function paintBlock(node, color, blockColor, index) {
    var fixed = color || (isPaperPalette(blockColor) ? "" : blockColor);
    // 5색 중 하나를 직접 골랐으면 자동 순환과 같은 톤으로 칠한다(주황의 제목 잉크색 포함)
    var tone = fixed ? toneIndexOf(fixed) : index % TONE_COUNT;
    if (tone === -1) {
      node.removeAttribute("data-tone");
      node.style.setProperty("--card-color", fixed);
    } else {
      node.style.removeProperty("--card-color");
      node.setAttribute("data-tone", tone + 1);
    }
  }

  function toneIndexOf(color) {
    for (var i = 0; i < TONE_COUNT; i++) {
      if (toneHex(i).toLowerCase() === String(color).toLowerCase()) return i;
    }
    return -1;
  }

  function toneHex(index) {
    return getComputedStyle(document.documentElement)
      .getPropertyValue("--tone-" + (index % TONE_COUNT + 1)).trim();
  }

  /* ---------- 정렬: 설정 order 우선, 나머지는 무작위 ---------- */
  function orderArticles(articles, order) {
    var shuffled = shuffle(articles.slice());
    if (!order || !order.length) return shuffled;

    var byId = {};
    shuffled.forEach(function (a) { byId[a.id] = a; });

    var ordered = [];
    var used = {};
    order.forEach(function (id) {
      if (byId[id] && !used[id]) { ordered.push(byId[id]); used[id] = true; }
    });
    // order 에 없는 기사는 무작위 순서로 뒤에 붙임
    shuffled.forEach(function (a) {
      if (!used[a.id]) ordered.push(a);
    });
    return ordered;
  }

  // Fisher–Yates 셔플
  function shuffle(arr) {
    for (var i = arr.length - 1; i > 0; i--) {
      var j = Math.floor(Math.random() * (i + 1));
      var t = arr[i]; arr[i] = arr[j]; arr[j] = t;
    }
    return arr;
  }

  /* ---------- 렌더 ---------- */
  function render() {
    if (!gridEl) return;

    showTools(state.articles.length > 0);
    if (!state.articles.length) {
      blocks = [];
      orderedList = [];
      gridEl.innerHTML = "";
      setStatus("아직 공개된 기사가 없습니다.", "empty");
      return;
    }

    var order = state.settings ? state.settings.order : [];
    orderedList = orderArticles(state.articles, order);
    layoutArticles();
  }

  function layoutArticles() {
    if (!orderedList.length) return;
    var list = filterBySearch(orderedList);

    // 검색 결과가 없으면 격자를 비우고 안내만 남긴다
    if (!list.length) {
      blocks = [];
      gridEl.innerHTML = "";
      gridEl.classList.remove("article-grid--sections");
      setStatus("검색 결과가 없습니다.", "empty");
      return;
    }
    // 결과가 있으면 검색으로 인한 안내는 지운다(이전 로드 상태는 건드리지 않음)
    if (statusEl && statusEl.classList.contains("is-empty")) setStatus("");

    gridEl.innerHTML = "";
    gridEl.classList.toggle("article-grid--sections", viewMode === "section");
    if (viewMode === "section") renderSections(list);
    else renderFlat(list);
    blocks.forEach(placeCards);
  }

  function paintedCard(article, index, headingTag) {
    var card = renderCard(article, headingTag);
    // 기사별 색은 설정 시트의 colors 맵(기사 id 기준)에서 가져온다
    var perArticle = (state.settings && state.settings.colors) ? state.settings.colors[article.id] : "";
    paintBlock(card, perArticle || "", state.settings ? state.settings.blockColor : "", index);
    return card;
  }

  // 기사별(평면) 보기
  function renderFlat(list) {
    blocks = [{ grid: gridEl, cards: list.map(function (article, i) { return paintedCard(article, i, "h2"); }) }];
  }

  // 섹션별 보기: 섹션 제목 아래에 그 섹션의 기사만 놓는다. 단 짜기는 기사별 보기와 같다.
  function renderSections(list) {
    // 5색 순환 인덱스는 전체 목록을 가로질러 연속되게 유지(기존 색 규칙과 일치)
    var colorIndex = 0;
    blocks = groupBySection(list).map(function (group) {
      var sectionEl = el("section", "article-section");
      var grid = el("div", "article-grid");
      sectionEl.appendChild(el("h2", "article-section__title", group.name));
      sectionEl.appendChild(grid);
      gridEl.appendChild(sectionEl);
      return {
        grid: grid,
        cards: group.articles.map(function (article) { return paintedCard(article, colorIndex++, "h3"); })
      };
    });
  }

  // 섹션별로 묶되 원래 순서를 보존. 섹션 없는 기사는 "기타"로 맨 뒤에.
  function groupBySection(list) {
    var order = [];
    var byName = {};
    list.forEach(function (a) {
      var name = (a.section || "").trim() || UNCATEGORIZED;
      if (!byName[name]) {
        byName[name] = { name: name, articles: [] };
        order.push(name);
      }
      byName[name].articles.push(a);
    });
    // "기타"는 항상 마지막
    order.sort(function (x, y) {
      if (x === UNCATEGORIZED) return 1;
      if (y === UNCATEGORIZED) return -1;
      return 0;
    });
    return order.map(function (name) { return byName[name]; });
  }

  // 카드를 좌·우 단에 번갈아 쌓는다(높이가 달라도 단 안에 빈칸이 생기지 않음)
  function placeCards(block) {
    // 섹션별 보기에서는 기사가 하나여도 다른 섹션과 단 너비를 맞춘다
    var count = twoColumns.matches && (block.cards.length > 1 || viewMode === "section") ? 2 : 1;
    var cols = [];
    block.grid.innerHTML = "";
    for (var i = 0; i < count; i++) {
      cols.push(el("div", "article-col"));
      block.grid.appendChild(cols[i]);
    }
    block.cards.forEach(function (card, n) { cols[n % count].appendChild(card); });
  }

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function renderCard(a, headingTag) {
    var card = el("article", "article-card");
    card.setAttribute("data-id", a.id);

    // 헤더(제목 + 부제)
    var head = el("div", "article-card__head");
    head.appendChild(el(headingTag || "h2", "article-card__title", a.title));
    if (a.subtitle) head.appendChild(el("p", "article-card__subtitle", a.subtitle));
    card.appendChild(head);

    // 본문 영역
    var body = el("div", "article-card__body");

    var photos = a.photos && a.photos.length ? a.photos : (a.image ? [{ src: a.image, caption: "" }] : []);
    // 본문에서 [사진N] 표식이 가리키는 사진은 본문 위치에, 나머지는 맨 위에 둔다
    var usedInBody = bodyPhotoRefs(a.body);

    // 사진(표식 없는 것) + 리드(전문)
    var topPhotos = [];
    photos.forEach(function (ph, i) { if (usedInBody.indexOf(i + 1) === -1) topPhotos.push({ ph: ph, i: i }); });
    if (topPhotos.length || a.lede) {
      var intro = el("div", "article-card__intro");
      topPhotos.forEach(function (entry) { intro.appendChild(renderFigure(entry.ph, a.id, entry.i, photos)); });
      if (a.lede) intro.appendChild(el("p", "article-card__lede", a.lede));
      body.appendChild(intro);
    }

    // 아코디언 상세(본문 + 바이라인) — 리드에 바로 이어진다
    var detail = el("div", "article-card__detail");
    var inner = el("div", "detail__inner");
    var ft = el("div", "detail__fulltext");
    // 시트의 줄바꿈 한 번 = 문단 하나(빈 줄은 빈 문단으로 남겨 간격 유지)
    // 문단 안의 [사진N] 은 해당 위치에 사진을 끼워 넣고 표식 텍스트는 제거
    (a.body || "(본문이 등록되지 않았습니다.)").split(/\r?\n/).forEach(function (line) {
      appendBodyLine(ft, line, photos, a.id);
    });
    inner.appendChild(ft);
    if (a.source || a.author) inner.appendChild(renderByline(a.source, a.author));
    detail.appendChild(inner);
    body.appendChild(detail);

    // 핵심어 + 펼침 버튼
    var foot = el("div", "article-card__foot");
    if (a.keywords && a.keywords.length) {
      var kwWrap = el("div", "article-card__keywords");
      a.keywords.forEach(function (k) { kwWrap.appendChild(el("span", "keyword", k)); });
      foot.appendChild(kwWrap);
    }
    var toggle = el("button", "article-card__toggle", "전문 보기 ▾");
    toggle.type = "button";
    toggle.setAttribute("aria-expanded", "false");
    foot.appendChild(toggle);
    body.appendChild(foot);

    card.appendChild(body);

    // 토글 동작
    toggle.addEventListener("click", function () {
      var open = card.classList.toggle("is-open");
      toggle.setAttribute("aria-expanded", open ? "true" : "false");
      toggle.textContent = open ? "접기 ▴" : "전문 보기 ▾";
      // 긴 글 끝에서 접으면 엉뚱한 위치에 남으므로 해당 기사 머리로 되돌린다
      if (!open && card.getBoundingClientRect().top < 0) card.scrollIntoView({ block: "start" });
    });

    return card;
  }

  /* ---------- 사진(그림) ---------- */

  // 본문에 등장하는 [사진N] 의 N 목록(중복 제거, 1-기반)
  function bodyPhotoRefs(bodyText) {
    var refs = [];
    var re = /\[\s*사진\s*(\d+)\s*\]/g;
    var m;
    while ((m = re.exec(String(bodyText || "")))) {
      var n = parseInt(m[1], 10);
      if (n > 0 && refs.indexOf(n) === -1) refs.push(n);
    }
    return refs;
  }

  // 본문 한 줄을 문단으로 추가하되, [사진N] 표식 자리에 사진을 끼워 넣는다
  function appendBodyLine(container, line, photos, articleId) {
    var re = /\[\s*사진\s*(\d+)\s*\]/g;
    if (!re.test(line)) {
      container.appendChild(el("p", "", line.trim()));
      return;
    }
    re.lastIndex = 0;
    var last = 0, m;
    while ((m = re.exec(line))) {
      // 표식 앞 텍스트가 있으면 문단으로
      var before = line.slice(last, m.index).trim();
      if (before) container.appendChild(el("p", "", before));
      var idx = parseInt(m[1], 10) - 1; // 1-기반 → 0-기반
      if (photos[idx]) container.appendChild(renderFigure(photos[idx], articleId, idx, photos));
      last = m.index + m[0].length;
    }
    var after = line.slice(last).trim();
    if (after) container.appendChild(el("p", "", after));
  }

  // 인화지 한 장(figure) + 선택 캡션(figcaption)
  // articleId/photoIndex/photoSet: 클릭 시 라이트박스가 "그 기사의 사진들"만 넘긴다
  function renderFigure(ph, articleId, photoIndex, photoSet) {
    var fig = el("figure", "article-card__figure");
    var img = document.createElement("img");
    img.className = "article-card__thumb";
    img.src = ph.src;
    img.alt = ph.caption || "";
    img.loading = "lazy";
    img.referrerPolicy = "no-referrer";
    img.onerror = function () { fig.remove(); }; // 깨진 사진은 캡션까지 통째로 숨김
    // 라이트박스 열기(클릭 + 키보드)
    img.setAttribute("role", "button");
    img.setAttribute("tabindex", "0");
    img.setAttribute("aria-label", (ph.caption || "사진") + " 크게 보기");
    img.addEventListener("click", function () { openLightbox(photoSet || [ph], photoIndex || 0); });
    img.addEventListener("keydown", function (ev) {
      if (ev.key === "Enter" || ev.key === " " || ev.key === "Spacebar") {
        ev.preventDefault();
        openLightbox(photoSet || [ph], photoIndex || 0);
      }
    });
    fig.appendChild(img);
    if (ph.caption) fig.appendChild(el("figcaption", "article-card__figcaption", ph.caption));
    return fig;
  }

  /* ---------- 전체 화면 라이트박스 ---------- */
  // <dialog>.showModal(): 포커스 이동·가두기, ESC 닫기, 닫은 뒤 포커스 복귀를 브라우저가 맡는다
  var lb = null; // { overlay, img, caption, prevBtn, nextBtn, set, index }

  function setupLightbox() {
    if (lb || typeof document === "undefined") return;
    var overlay = el("dialog", "lightbox");
    overlay.setAttribute("aria-label", "사진 크게 보기");

    var stage = el("div", "lightbox__stage");
    var img = document.createElement("img");
    img.className = "lightbox__img";
    img.referrerPolicy = "no-referrer";
    img.alt = "";
    var caption = el("figcaption", "lightbox__caption");

    var closeBtn = el("button", "lightbox__close", "\u00D7"); // ×
    closeBtn.type = "button";
    closeBtn.setAttribute("aria-label", "닫기");
    closeBtn.addEventListener("click", closeLightbox);

    var prevBtn = el("button", "lightbox__nav lightbox__nav--prev", "\u2039"); // ‹
    prevBtn.type = "button";
    prevBtn.setAttribute("aria-label", "이전 사진");
    prevBtn.addEventListener("click", function () { stepLightbox(-1); });

    var nextBtn = el("button", "lightbox__nav lightbox__nav--next", "\u203A"); // ›
    nextBtn.type = "button";
    nextBtn.setAttribute("aria-label", "다음 사진");
    nextBtn.addEventListener("click", function () { stepLightbox(1); });

    var figure = el("figure", "lightbox__figure");
    figure.appendChild(img);
    figure.appendChild(caption);
    stage.appendChild(prevBtn);
    stage.appendChild(figure);
    stage.appendChild(nextBtn);

    overlay.appendChild(closeBtn);
    overlay.appendChild(stage);
    document.body.appendChild(overlay);

    // 사진·버튼이 아닌 바깥을 누르면 닫는다
    overlay.addEventListener("click", function (ev) {
      if (ev.target === overlay || ev.target === stage) closeLightbox();
    });
    overlay.addEventListener("close", function () { document.body.classList.remove("lightbox-open"); });
    // 끝 사진에서 화살표 버튼이 비활성화되면 포커스가 풀리므로 문서에서 듣는다
    document.addEventListener("keydown", onLightboxKey);

    lb = { overlay: overlay, img: img, caption: caption, prevBtn: prevBtn, nextBtn: nextBtn, set: [], index: 0 };
  }

  function openLightbox(set, index) {
    if (!lb) setupLightbox();
    if (!lb || !set || !set.length) return;
    lb.set = set;
    lb.index = Math.max(0, Math.min(index || 0, set.length - 1));
    paintLightbox();
    document.body.classList.add("lightbox-open");
    if (!lb.overlay.open) lb.overlay.showModal();
  }

  function paintLightbox() {
    if (!lb) return;
    var ph = lb.set[lb.index];
    if (!ph) return;
    lb.img.src = ph.src;
    lb.img.alt = ph.caption || "";
    lb.caption.textContent = ph.caption || "";
    lb.caption.hidden = !ph.caption;
    var single = lb.set.length <= 1;
    // 끝에서는 클램프(순환하지 않음) — "그 기사의 사진" 범위를 분명히
    lb.prevBtn.disabled = single || lb.index === 0;
    lb.nextBtn.disabled = single || lb.index === lb.set.length - 1;
    lb.prevBtn.hidden = single;
    lb.nextBtn.hidden = single;
  }

  function stepLightbox(dir) {
    if (!lb) return;
    var next = lb.index + dir;
    if (next < 0 || next >= lb.set.length) return; // 클램프
    lb.index = next;
    paintLightbox();
  }

  function onLightboxKey(ev) {
    if (!lb || !lb.overlay.open) return;
    if (ev.key === "ArrowRight") { ev.preventDefault(); stepLightbox(1); }
    else if (ev.key === "ArrowLeft") { ev.preventDefault(); stepLightbox(-1); }
  }

  function closeLightbox() {
    if (lb && lb.overlay.open) lb.overlay.close();
  }

  // 지면 바이라인: 글쓴이(기자)는 "글 OOO" 로, 출처는 아래 줄에.
  //   출처: "27기 ○○○ 기자  mail@…" → 이름은 고딕, 메일은 이탤릭 명조
  function renderByline(source, author) {
    var wrap = el("div", "detail__byline");
    author = String(author || "").trim();
    if (author) wrap.appendChild(el("p", "detail__author", "글 " + author));
    if (typeof source === "string" && source.trim()) {
      var sources = source.split(/\r?\n/).map(function (line) { return line.trim(); }).filter(Boolean);
      sources.forEach(function (line, index) { wrap.appendChild(renderSourceLine(line, index === 0)); });
    }
    return wrap;
  }

  function renderSourceLine(source, first) {
    var p = el("p", "detail__source");
    if (first) p.appendChild(document.createTextNode("출처 · "));
    var labeled = /^(.+?)\s*\|\s*(https?:\/\/[^\s<>"\[\]]+)$/i.exec(source);
    if (labeled) {
      p.appendChild(sourceLink(labeled[2], labeled[1].trim()));
      return p;
    }
    var links = /https?:\/\/[^\s<>"()[\]]+/gi;
    var offset = 0;
    var match;
    while ((match = links.exec(source))) {
      p.appendChild(document.createTextNode(source.slice(offset, match.index)));
      var url = match[0].replace(/[.,;!?]+$/, "");
      p.appendChild(sourceLink(url, url));
      offset = match.index + url.length;
    }
    p.appendChild(document.createTextNode(source.slice(offset)));
    return p;
  }

  function sourceLink(url, label) {
    var link = el("a", "", label);
    link.href = url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    return link;
  }

  /* 홈 버튼: 모든 아코디언 접고 맨 위로 + 재셔플 */
  function goHome() {
    if (!gridEl) return;
    render(); // 재렌더(새 무작위 순서)
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function refresh() { return load(); }

  return {
    init: init,
    refresh: refresh,
    goHome: goHome,
    setViewMode: setViewMode,
    getViewMode: function () { return viewMode; },
    openLightbox: openLightbox,
    closeLightbox: closeLightbox,
    stepLightbox: stepLightbox,
    lightboxIndex: function () { return lb ? lb.index : -1; },
    lightboxSetLength: function () { return lb ? lb.set.length : 0; },
    isLightboxOpen: function () { return !!(lb && lb.overlay.open); },
    PAPER_PALETTE: PAPER_PALETTE,
    isPaperPalette: isPaperPalette,
    paintBlock: paintBlock,
    toneHex: toneHex,
    toneIndexOf: toneIndexOf,
    _state: state
  };
})();
