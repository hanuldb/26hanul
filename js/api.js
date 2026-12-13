/* =========================================================
   api.js — 데이터 접근 계층
   - 읽기(READ): 정적 JSON(data/*.json)에서 직접 fetch.
     300명 동시 접속도 CDN이 처리하므로 Apps Script를 거치지 않음.
     실패 시 GitHub 원본의 공개 스냅샷, 그 다음 마지막 성공분을 사용한다.
   - 쓰기(WRITE): Apps Script 웹앱 doPost 호출.
     실제 CORS 응답(JSON)을 확인한다. no-cors 불투명 응답은 쓰지 않는다.
   ========================================================= */

window.API = (function () {
  "use strict";

  /* -----------------------------------------------------------
   * 설정값
   *   APPS_SCRIPT_URL: Apps Script 웹앱의 /exec 배포 URL.
   *   DATA_BASE / DATA_MIRROR_BASE: 정적 스냅샷의 기본 경로와 GitHub 원본 경로.
   * --------------------------------------------------------- */
  var CONFIG = {
    // 배포 URL이 바뀌면 갱신하세요 (README 참조).
    APPS_SCRIPT_URL: "https://script.google.com/macros/s/AKfycbyPcq_pzALyka5hZRobYy5weE6YL26iw-6bhqM65GI-Wyun2a6KVJjFMBoy6ZeeeyuZSA/exec",
    DATA_BASE: "data/",
    DATA_MIRROR_BASE: "https://raw.githubusercontent.com/hanuldb/26hanul/main/data/",
    READ_TIMEOUT_MS: 8000,   // 읽기 타임아웃
    WRITE_TIMEOUT_MS: 15000, // 쓰기 타임아웃 (20초 예산 내)
    CACHE_PREFIX: "hanul_cache_v1_"
  };

  /* ---------- 공통 유틸 ---------- */

  function withTimeout(promise, ms, label) {
    var timer;
    var timeout = new Promise(function (_, reject) {
      timer = setTimeout(function () {
        reject(new ApiError("TIMEOUT", (label || "요청") + " 시간이 초과되었습니다."));
      }, ms);
    });
    return Promise.race([promise, timeout]).finally(function () {
      clearTimeout(timer);
    });
  }

  // 구조화된 에러: code 로 분기 (TIMEOUT / HTTP / NETWORK / BUSY / CONFLICT / SERVER / PARSE)
  function ApiError(code, message, detail) {
    this.name = "ApiError";
    this.code = code;
    this.message = message || code;
    this.detail = detail || null;
  }
  ApiError.prototype = Object.create(Error.prototype);
  ApiError.prototype.constructor = ApiError;

  function cacheKey(name) { return CONFIG.CACHE_PREFIX + name; }

  function saveCache(name, data) {
    try {
      localStorage.setItem(cacheKey(name), JSON.stringify({ t: Date.now(), data: data }));
    } catch (e) { /* 저장 공간 부족 등은 무시 */ }
  }

  function readCache(name) {
    try {
      var raw = localStorage.getItem(cacheKey(name));
      if (!raw) return null;
      var parsed = JSON.parse(raw);
      return parsed && parsed.data ? parsed : null;
    } catch (e) { return null; }
  }

  /* ---------- 읽기 (정적 JSON) ---------- */

  function validSnapshot(data, cacheName) {
    if (cacheName === "articles") return Array.isArray(data) || !!(data && Array.isArray(data.articles));
    return !!data && typeof data === "object";
  }

  function readSnapshot(base, file, cacheName) {
    var url = base + file + "?v=" + Date.now();
    var req = fetch(url, { method: "GET", cache: "no-store" })
      .then(function (res) {
        if (!res.ok) throw new ApiError("HTTP", "데이터를 불러오지 못했습니다 (HTTP " + res.status + ").");
        return res.json().catch(function () { throw new ApiError("PARSE", "데이터 형식이 올바르지 않습니다."); });
      })
      .then(function (data) {
        if (!validSnapshot(data, cacheName)) throw new ApiError("PARSE", "데이터 형식이 올바르지 않습니다.");
        return data;
      })
      .catch(function (err) {
        if (err instanceof ApiError) throw err;
        throw new ApiError("NETWORK", "공개 데이터에 연결하지 못했습니다.", String(err));
      });
    return withTimeout(req, CONFIG.READ_TIMEOUT_MS, "데이터 읽기");
  }

  function fetchStatic(file, cacheName) {
    // HTML을 직접 열면 브라우저가 옆 폴더의 JSON 읽기를 막으므로 공개 원본에서 읽는다.
    var base = window.location.protocol === "file:" ? CONFIG.DATA_MIRROR_BASE : CONFIG.DATA_BASE;
    return readSnapshot(base, file, cacheName)
      .catch(function (err) {
        if (base === CONFIG.DATA_MIRROR_BASE) throw err;
        return readSnapshot(CONFIG.DATA_MIRROR_BASE, file, cacheName);
      })
      .then(function (data) {
        saveCache(cacheName, data);
        return { data: data, fromCache: false };
      })
      .catch(function (err) {
        var cached = readCache(cacheName);
        if (cached && validSnapshot(cached.data, cacheName)) {
          return { data: cached.data, fromCache: true, cachedAt: cached.t, error: err };
        }
        throw err;
      });
  }

  function getArticles() {
    return fetchStatic("articles.json", "articles").then(normalizeArticlesResult);
  }

  function getSettings() {
    return fetchStatic("settings.json", "settings").then(function (r) {
      r.data = normalizeSettings(r.data);
      return r;
    });
  }

  function normalizeArticlesResult(r) {
    var raw = r.data;
    var list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.articles) ? raw.articles : []);
    r.data = list.map(normalizeArticle).filter(function (a) { return a.published; });
    return r;
  }

  function normalizeArticle(a) {
    a = a || {};
    var kw = a["핵심어"] || a.keywords || "";
    if (typeof kw === "string") {
      kw = kw.split(/[,·]/).map(function (s) { return s.trim(); }).filter(Boolean);
    }
    // 사진: 새 "사진" 컬럼(여러 줄, 각 줄 "URL | 캡션") 우선,
    //       없으면 기존 "이미지URL"(단일) 하위호환
    var photos = parsePhotos(a["사진"] || a.photos || "");
    if (!photos.length) {
      var single = a["이미지URL"] || a.image || "";
      if (single) photos = parsePhotos(single);
    }

    return {
      id: String(a.id != null ? a.id : (a["id"] || "")),
      title: a["제목"] || a.title || "(제목 없음)",
      subtitle: a["부제"] || a.subtitle || "",
      lede: a["전문"] || a.lede || "",          // 전문 = 기사 도입부(리드)
      body: a["본문"] || a.body || "",
      source: a["출처"] || a.source || "",
      author: String(a["기자"] || a.author || "").trim(), // 기자(글쓴이). 출처와 다름
      keywords: kw,
      photos: photos,                            // [{ src, caption }]
      image: photos.length ? photos[0].src : "", // 하위호환(첫 장)
      section: String(a["섹션"] || a.section || "").trim(), // 기사 범주(비면 기타). 섹션별 보기에 사용
      hiddenInSheet: a.hiddenInSheet === true,   // 관리자 목록 전용: 시트에서 직접 숨긴 행
      published: toBool(a["게시여부"] != null ? a["게시여부"] : (a.published != null ? a.published : true))
    };
  }

  // 유효한 #rgb / #rrggbb 만 통과, 아니면 빈 문자열
  function normalizeColor(c) {
    c = String(c || "").trim();
    return /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(c) ? c : "";
  }

  /* ---------- 사진 파싱 & Google Drive 링크 정규화 ---------- */

  /*
   * parsePhotos(raw)
   *   입력: 한 셀 안의 여러 줄. 각 줄은 "URL" 또는 "URL | 캡션".
   *   출력: [{ src: 임베드가능URL, caption: "..." }, ...]
   *   - Google Drive 공유 링크/uc 링크/파일ID 를 임베드용 URL 로 변환.
   */
  function parsePhotos(raw) {
    var lines = Array.isArray(raw) ? raw : String(raw || "").split(/\r?\n/);
    return lines.map(function (entry) {
      var fields = typeof entry === "object" && entry
        ? [entry.src || entry.url, entry.caption]
        : String(entry || "").split(/\|(.*)/s);
      var src = normalizePhotoUrl(fields[0]);
      return src ? { src: src, caption: String(fields[1] || "").trim() } : null;
    }).filter(Boolean);
  }

  function normalizePhotoUrl(value) {
    var url = String(value || "").trim();
    if (/^[a-zA-Z0-9_-]{25,}$/.test(url)) {
      return "https://lh3.googleusercontent.com/d/" + url;
    }
    if (/^(?:\.\.?\/|\/(?!\/)|assets\/|data\/)/.test(url)) return url;
    var parsed;
    try { parsed = new URL(url); } catch (err) { return ""; }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return "";
    if (parsed.hostname === "drive.google.com" || parsed.hostname === "docs.google.com") {
      var matched = parsed.pathname.match(/\/d\/([a-zA-Z0-9_-]{10,})(?:\/|$)/);
      var id = matched ? matched[1] : parsed.searchParams.get("id");
      if (id && /^[a-zA-Z0-9_-]{10,}$/.test(id)) {
        return "https://lh3.googleusercontent.com/d/" + id;
      }
    }
    return parsed.href;
  }

  var PAGE_COPY_FIELDS = [
    { key: "imprintSubtitle", label: "제호 아래 안내 문구", initial: "미처 싣지 못한 교지의 전문", limit: 160 },
    { key: "imprintCreditLabel", label: "만든 곳 앞에 붙는 말", initial: "만든 곳", limit: 60 },
    { key: "imprintCreditText", label: "만든 곳 이름", initial: "성남고 신문반 한울", limit: 160 },
    { key: "imprintWebsiteLabel", label: "홈페이지 앞에 붙는 말", initial: "홈페이지", limit: 60 },
    { key: "imprintWebsiteText", label: "홈페이지 표시 문구", initial: "www.sungnam.hs.kr", limit: 160 },
    { key: "imprintWebsiteUrl", label: "홈페이지 주소", initial: "http://www.sungnam.hs.kr", limit: 2048 },
    { key: "footerText", label: "페이지 맨 아래 문구", initial: "성남고등학교 교지 · 미게재 전문 아카이브", limit: 160 }
  ];

  function normalizeWebsiteUrl(value) {
    var url = String(value || "").trim();
    if (!/^https?:\/\/[^\s\\/@?#<>"']+(?:[/?#][^\s\\<>"']*)?$/i.test(url)) return "";
    try { return new URL(url).href; } catch (err) { return ""; }
  }

  function normalizeSettings(raw) {
    // Settings 는 {key:value} 객체이거나 [{key,value}] 배열일 수 있음
    var obj = {};
    if (Array.isArray(raw)) {
      raw.forEach(function (row) {
        if (row && row.key != null) obj[row.key] = row.value;
      });
    } else if (raw && typeof raw === "object") {
      obj = raw;
    }
    var settings = {
      headerTitle: obj.headerTitle || "SUNGNAM HIGH SCHOOL",
      issueDate: obj.issueDate || "",
      blockColor: normalizeColor(obj.blockColor) || "#2e7d32",
      order: parseOrder(obj.order),
      colors: parseColors(obj.colors)
    };
    PAGE_COPY_FIELDS.forEach(function (field) {
      settings[field.key] = typeof obj[field.key] === "string" ? obj[field.key].trim() : field.initial;
    });
    settings.imprintWebsiteUrl = normalizeWebsiteUrl(settings.imprintWebsiteUrl);
    return settings;
  }

  // 기사별 색상 맵 { id: "#hex" }. 설정 시트에서 JSON 문자열로 오거나, 이전 스냅샷에서 객체로 올 수 있음
  function parseColors(raw) {
    var src = raw;
    if (typeof raw === "string") {
      if (!raw.trim()) return {};
      try { src = JSON.parse(raw); } catch (e) { return {}; }
    }
    if (!src || typeof src !== "object") return {};
    var out = {};
    Object.keys(src).forEach(function (id) {
      var c = normalizeColor(src[id]);
      if (c) out[id] = c;
    });
    return out;
  }

  function parseOrder(order) {
    if (Array.isArray(order)) return order.map(String);
    if (typeof order === "string" && order.trim()) {
      return order.split(",").map(function (s) { return s.trim(); }).filter(Boolean);
    }
    return [];
  }

  function toBool(v) {
    return !/^(false|0|no|n|off|x)$/i.test(String(v).trim());
  }

  /* ---------- 쓰기 (Apps Script doPost) ---------- */

  /*
   * postToScript(payload)
   *   Apps Script 로 JSON 을 POST 한다.
   *   - Content-Type: text/plain 으로 보내 CORS 프리플라이트를 피한다.
   *     (Apps Script 는 e.postData.contents 로 원문 수신)
   *   - 응답 JSON 의 status 로 결과를 판별한다.
   *       SUCCESS / ALREADY_SAVED → 성공
   *       BUSY        → ApiError("BUSY")    (재시도 대상)
   *       CONFLICT    → ApiError("CONFLICT")(재시도 금지)
   *       그 외       → ApiError("SERVER")
   *   - no-cors(불투명 응답)는 절대 사용하지 않는다: 저장 성공을 확인할 수 없기 때문.
   */
  function postToScript(payload) {
    if (!CONFIG.APPS_SCRIPT_URL || CONFIG.APPS_SCRIPT_URL.indexOf("REPLACE_WITH_YOUR") !== -1) {
      return Promise.reject(new ApiError("CONFIG", "Apps Script URL이 설정되지 않았습니다. js/api.js의 APPS_SCRIPT_URL을 교체하세요."));
    }

    var req = fetch(CONFIG.APPS_SCRIPT_URL, {
      method: "POST",
      // 단순 요청: 프리플라이트 없음. Apps Script 가 CORS 허용 헤더로 응답.
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(payload),
      redirect: "follow"
    })
      .then(function (res) {
        return res.text().then(function (text) {
          var json;
          try { json = JSON.parse(text); }
          catch (e) { throw new ApiError("PARSE", "서버 응답을 해석할 수 없습니다.", text); }
          return interpretResponse(res, json);
        });
      })
      .catch(function (err) {
        if (err instanceof ApiError) throw err;
        // fetch 자체 실패 = 네트워크/CORS 차단. 성공으로 간주하지 않는다.
        throw new ApiError("NETWORK", "서버에 연결하지 못했습니다.", String(err));
      });

    return withTimeout(req, CONFIG.WRITE_TIMEOUT_MS, "저장");
  }

  function interpretResponse(res, json) {
    var status = (json && json.status) ? String(json.status).toUpperCase() : "";
    switch (status) {
      case "SUCCESS":
      case "ALREADY_SAVED":
        return json; // 성공 (멱등)
      case "BUSY":
        throw new ApiError("BUSY", "서버가 혼잡합니다. 잠시 후 다시 시도합니다.", json);
      case "CONFLICT":
        throw new ApiError("CONFLICT", "동일 요청 ID에 다른 데이터가 감지되었습니다.", json);
      case "BAD_REQUEST":
      case "INVALID":
        throw new ApiError("BAD_REQUEST", (json && json.message) || "요청이 올바르지 않습니다.", json);
      case "UNAUTHORIZED":
        throw new ApiError("UNAUTHORIZED", (json && json.message) || "인증에 실패했습니다.", json);
      default:
        if (!res.ok) throw new ApiError("HTTP", "서버 오류 (HTTP " + res.status + ").", json);
        throw new ApiError("SERVER", (json && json.message) || "알 수 없는 서버 응답입니다.", json);
    }
  }

  /* ---------- 사진 업로드 payload 생성 ---------- */

  // 업로드 가능한 사진 최대 용량(약 5 MB). 서버(Code.gs)와 동일하게 유지한다.
  var MAX_PHOTO_BYTES = 5 * 1024 * 1024;

  /*
   * fileToUploadPayload(file, articleId, caption)
   *   File/Blob 을 uploadPhoto 액션용 payload 로 변환한다.
   *   - 전송 전에 용량(MAX_PHOTO_BYTES)을 먼저 검사해 초과 시 거부(ApiError).
   *   - FileReader 로 base64 로 읽어 { filename, mimeType, base64, articleId, caption } 로 resolve.
   */
  function fileToUploadPayload(file, articleId, caption) {
    return new Promise(function (resolve, reject) {
      if (!file) {
        reject(new ApiError("BAD_REQUEST", "업로드할 파일이 없습니다."));
        return;
      }
      if (file.size > MAX_PHOTO_BYTES) {
        var mb = (MAX_PHOTO_BYTES / (1024 * 1024)).toFixed(0);
        reject(new ApiError("BAD_REQUEST", "사진 용량이 너무 큽니다. 최대 " + mb + " MB까지 업로드할 수 있습니다."));
        return;
      }
      var reader = new FileReader();
      reader.onerror = function () {
        reject(new ApiError("PARSE", "사진 파일을 읽지 못했습니다."));
      };
      reader.onload = function () {
        var result = String(reader.result || "");
        var comma = result.indexOf(",");
        var base64 = comma >= 0 ? result.slice(comma + 1) : result; // data URL 접두부 제거
        resolve({
          filename: String(file.name || "photo"),
          mimeType: String(file.type || "application/octet-stream"),
          base64: base64,
          articleId: String(articleId || ""),
          caption: String(caption || "")
        });
      };
      reader.readAsDataURL(file);
    });
  }

  /* ---------- 로그인 (서버 측 비밀번호 검증) ---------- */
  function login(password) {
    return postToScript({ action: "login", password: String(password || "") })
      .then(function (json) {
        return { ok: true, token: json.token || "", expiresAt: json.expiresAt || 0 };
      });
  }

  /* ---------- 공개 API ---------- */
  return {
    CONFIG: CONFIG,
    ApiError: ApiError,
    getArticles: getArticles,
    getSettings: getSettings,
    postToScript: postToScript,
    login: login,
    MAX_PHOTO_BYTES: MAX_PHOTO_BYTES,
    fileToUploadPayload: fileToUploadPayload,
    _readCache: readCache,
    _normalizeArticle: normalizeArticle,
    _normalizeSettings: normalizeSettings,
    PAGE_COPY_FIELDS: PAGE_COPY_FIELDS,
    normalizeWebsiteUrl: normalizeWebsiteUrl,
    _parsePhotos: parsePhotos,
    _normalizePhotoUrl: normalizePhotoUrl
  };
})();
