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
  var cards = [];             // 화면에 놓인 카드(단 수가 바뀌면 다시 배치)

  // 지면처럼 2단 편집, 좁은 화면은 1단
  var twoColumns = window.matchMedia("(min-width: 821px)");

  // blockColor 가 이 값(시트·서버의 초기값)이면 "지정 안 함"으로 보고 지면 5색을 순환한다.
  var PAPER_PALETTE = "#2e7d32";
  var TONE_COUNT = 5; // css/styles.css 의 --tone-1 … --tone-5

  function init() {
    gridEl = document.getElementById("article-grid");
    statusEl = document.getElementById("reader-status");
    twoColumns.addEventListener("change", placeCards);
    return load();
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
    if (fixed) {
      node.removeAttribute("data-tone");
      node.style.setProperty("--card-color", fixed);
    } else {
      node.style.removeProperty("--card-color");
      node.setAttribute("data-tone", index % TONE_COUNT + 1);
    }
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

    if (!state.articles.length) {
      cards = [];
      gridEl.innerHTML = "";
      setStatus("아직 공개된 기사가 없습니다.", "empty");
      return;
    }

    var order = state.settings ? state.settings.order : [];
    var list = orderArticles(state.articles, order);

    var blockColor = state.settings ? state.settings.blockColor : "";
    cards = list.map(function (article, i) {
      var card = renderCard(article);
      paintBlock(card, article.color, blockColor, i);
      return card;
    });
    placeCards();
  }

  // 카드를 좌·우 단에 번갈아 쌓는다(높이가 달라도 단 안에 빈칸이 생기지 않음)
  function placeCards() {
    if (!cards.length) return;
    var count = twoColumns.matches && cards.length > 1 ? 2 : 1;
    var cols = [];
    gridEl.innerHTML = "";
    for (var i = 0; i < count; i++) {
      cols.push(el("div", "article-col"));
      gridEl.appendChild(cols[i]);
    }
    cards.forEach(function (card, n) { cols[n % count].appendChild(card); });
  }

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function renderCard(a) {
    var card = el("article", "article-card");
    card.setAttribute("data-id", a.id);

    // 헤더(제목 + 부제)
    var head = el("div", "article-card__head");
    head.appendChild(el("h2", "article-card__title", a.title));
    if (a.subtitle) head.appendChild(el("p", "article-card__subtitle", a.subtitle));
    card.appendChild(head);

    // 본문 영역
    var body = el("div", "article-card__body");

    var photos = a.photos && a.photos.length ? a.photos : (a.image ? [{ src: a.image, caption: "" }] : []);
    // 본문에서 [사진N] 표식이 가리키는 사진은 본문 위치에, 나머지는 맨 위에 둔다
    var usedInBody = bodyPhotoRefs(a.body);
    var topPhotos = photos.filter(function (_, i) { return usedInBody.indexOf(i + 1) === -1; });

    // 사진(표식 없는 것) + 리드(전문)
    if (topPhotos.length || a.lede) {
      var intro = el("div", "article-card__intro");
      topPhotos.forEach(function (ph) { intro.appendChild(renderFigure(ph)); });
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
      appendBodyLine(ft, line, photos);
    });
    inner.appendChild(ft);
    if (a.source) inner.appendChild(renderByline(a.source));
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
  function appendBodyLine(container, line, photos) {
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
      if (photos[idx]) container.appendChild(renderFigure(photos[idx]));
      last = m.index + m[0].length;
    }
    var after = line.slice(last).trim();
    if (after) container.appendChild(el("p", "", after));
  }

  // 인화지 한 장(figure) + 선택 캡션(figcaption)
  function renderFigure(ph) {
    var fig = el("figure", "article-card__figure");
    var img = document.createElement("img");
    img.className = "article-card__thumb";
    img.src = ph.src;
    img.alt = ph.caption || "";
    img.loading = "lazy";
    img.referrerPolicy = "no-referrer";
    img.onerror = function () { fig.remove(); }; // 깨진 사진은 캡션까지 통째로 숨김
    fig.appendChild(img);
    if (ph.caption) fig.appendChild(el("figcaption", "article-card__figcaption", ph.caption));
    return fig;
  }

  // 지면 바이라인: "27기 ○○○ 기자  mail@…" → 이름은 고딕, 메일은 이탤릭 명조
  function renderByline(source) {
    var p = el("p", "detail__source");
    var m = /^(.*?)\s*(\S+@\S+)$/.exec(source);
    var name = m ? m[1] : source;
    p.appendChild(document.createTextNode(/기자/.test(name) ? name : "출처 · " + name));
    if (m) p.appendChild(el("em", "", m[2]));
    return p;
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
    PAPER_PALETTE: PAPER_PALETTE,
    isPaperPalette: isPaperPalette,
    paintBlock: paintBlock,
    toneHex: toneHex,
    _state: state
  };
})();
