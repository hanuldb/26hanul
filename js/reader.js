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

  function init() {
    gridEl = document.getElementById("article-grid");
    statusEl = document.getElementById("reader-status");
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
    var root = document.documentElement;
    if (s.blockColor) root.style.setProperty("--green", s.blockColor);
    var titleEl = document.getElementById("header-title");
    var dateEl = document.getElementById("issue-date");
    if (titleEl && s.headerTitle) titleEl.textContent = s.headerTitle;
    if (dateEl) dateEl.textContent = s.issueDate || "";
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
      gridEl.innerHTML = "";
      setStatus("아직 공개된 기사가 없습니다.", "empty");
      return;
    }

    var order = state.settings ? state.settings.order : [];
    var list = orderArticles(state.articles, order);

    gridEl.innerHTML = "";
    list.forEach(function (article) {
      gridEl.appendChild(renderCard(article));
    });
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
    // 기사별 개별 색상이 있으면 카드 단위로 --card-color 지정(없으면 전역 --green 사용)
    if (a.color) card.style.setProperty("--card-color", a.color);

    // 헤더(제목 + 부제)
    var head = el("div", "article-card__head");
    head.appendChild(el("h2", "article-card__title", a.title));
    if (a.subtitle) head.appendChild(el("p", "article-card__subtitle", a.subtitle));
    card.appendChild(head);

    // 본문 영역
    var body = el("div", "article-card__body");

    if (a.image) {
      var img = document.createElement("img");
      img.className = "article-card__thumb";
      img.src = a.image;
      img.alt = "";
      img.loading = "lazy";
      img.referrerPolicy = "no-referrer";
      img.onerror = function () { img.remove(); };
      body.appendChild(img);
    }

    // 리드(전문) 미리보기
    if (a.lede) body.appendChild(el("p", "article-card__lede", a.lede));

    // 핵심어
    if (a.keywords && a.keywords.length) {
      var kwWrap = el("div", "article-card__keywords");
      a.keywords.forEach(function (k) { kwWrap.appendChild(el("span", "keyword", k)); });
      body.appendChild(kwWrap);
    }

    // 펼침 버튼
    var toggle = el("button", "article-card__toggle", "전문 보기 ▾");
    toggle.type = "button";
    toggle.setAttribute("aria-expanded", "false");
    body.appendChild(toggle);

    // 아코디언 상세
    var detail = el("div", "article-card__detail");
    var detailInnerWrap = document.createElement("div");
    var inner = el("div", "detail__inner");

    if (a.lede) inner.appendChild(el("p", "detail__lede", a.lede));
    var ft = el("div", "detail__fulltext");
    ft.textContent = a.body || "(본문이 등록되지 않았습니다.)";
    inner.appendChild(ft);

    if (a.source) {
      inner.appendChild(el("p", "detail__source", "출처 · " + a.source));
    }
    detailInnerWrap.appendChild(inner);
    detail.appendChild(detailInnerWrap);
    body.appendChild(detail);

    card.appendChild(body);

    // 토글 동작
    toggle.addEventListener("click", function () {
      var open = card.classList.toggle("is-open");
      toggle.setAttribute("aria-expanded", open ? "true" : "false");
      toggle.textContent = open ? "접기 ▴" : "전문 보기 ▾";
    });

    return card;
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
    _state: state
  };
})();
