/* =========================================================
 * Code.gs - Apps Script backend (Gyoji Archive)
 *
 * Roles:
 *  1) Auto-create Articles / Settings sheets
 *  2) doGet  : (debug/fallback) return articles+settings as JSON (JSONP ok)
 *  3) doPost : handle login / saveSettings
 *       - validate input first (Fail Fast)
 *       - LockService.tryLock (return BUSY immediately on failure)
 *       - idempotency key (requestId) checked in same lock scope
 *       - flush Sheets before publication, keep failed publications pending for retry
 *       - same id with different data => CONFLICT
 *  4) On successful save, build snapshot (articles.json / settings.json)
 *     and commit to GitHub via REST API so GitHub Pages serves it statically
 *
 * Script properties (File > Project Settings > Script Properties):
 *   ADMIN_PASSWORD   = (a unique administrator password)
 *   SPREADSHEET_ID   = 1xhWZ7BdphM131IR2AoQ1oNNeMu65BUfqFdlV75KK6Kw
 *   GITHUB_TOKEN     = (Fine-grained PAT, Contents: Read/Write on this repo)
 *   GITHUB_OWNER     = (GitHub username)
 *   GITHUB_REPO      = 26hanul
 *   GITHUB_BRANCH    = main            (optional, default main)
 *   SESSION_SECRET   = (a long random string, used to sign tokens)
 * ========================================================= */

/* ---------- property helpers ---------- */
function props_() { return PropertiesService.getScriptProperties(); }
function prop_(key, dflt) {
  var v = props_().getProperty(key);
  return (v === null || v === undefined || v === "") ? (dflt === undefined ? "" : dflt) : v;
}

var SHEET_ARTICLES = "기사 아카이브";
var SHEET_SETTINGS = "설정";
var SHEET_ARTICLES_LEGACY = "Articles";
var SHEET_SETTINGS_LEGACY = "Settings";
// Headers: "사진" holds one-or-more photo lines ("URL | caption").
// "이미지URL" is kept for backward compatibility (single legacy image).
// "기자" is the author (who wrote the article), distinct from "출처" (source).
// "id" stays a column but the app auto-fills it; the user never needs to type it.
var ARTICLE_HEADERS = ["id", "제목", "부제", "전문", "본문", "출처", "핵심어", "이미지URL", "게시여부", "사진", "섹션", "기자"];
var PROCESSED_KEY_PREFIX = "req_"; // idempotency key storage (script properties)

/* =========================================================
 * Spreadsheet / sheet setup
 * ========================================================= */
function getSpreadsheet_() {
  var id = prop_("SPREADSHEET_ID");
  if (!id) throw new Error("SPREADSHEET_ID script property is missing.");
  return SpreadsheetApp.openById(id);
}

/* Column index (0-based) of a header in ARTICLE_HEADERS; callers add 1 for 1-based ranges. */
function articleCol_(name) { return ARTICLE_HEADERS.indexOf(name); }

/* Find a sheet by its current name, else by a legacy name (renaming it in place to preserve
   existing data). Returns null if neither exists. */
function resolveSheet_(ss, name, legacyName) {
  var sh = ss.getSheetByName(name);
  if (sh) return sh;
  if (legacyName) {
    var legacy = ss.getSheetByName(legacyName);
    if (legacy) {
      legacy.setName(name);
      return legacy;
    }
  }
  return null;
}

/* Reconcile the Articles header row to ARTICLE_HEADERS without destroying populated data:
   keep columns that already carry a header we still use (by NAME), and append any missing
   header (e.g. 기자) as a new rightmost column. */
function reconcileArticleHeaders_(sh) {
  var lastCol = sh.getLastColumn();
  var existing = lastCol >= 1 ? sh.getRange(1, 1, 1, lastCol).getValues()[0] : [];
  var changed = false;
  var header = [];
  for (var c = 0; c < lastCol; c++) header.push(String(existing[c] || ""));
  for (var h = 0; h < ARTICLE_HEADERS.length; h++) {
    var name = ARTICLE_HEADERS[h];
    if (header.indexOf(name) === -1) { header.push(name); changed = true; }
  }
  if (changed || header.length !== lastCol) {
    sh.getRange(1, 1, 1, header.length).setValues([header]);
  }
}

function ensureSheets_() {
  var ss = getSpreadsheet_();

  var articles = resolveSheet_(ss, SHEET_ARTICLES, SHEET_ARTICLES_LEGACY);
  if (!articles) {
    articles = ss.insertSheet(SHEET_ARTICLES);
    articles.getRange(1, 1, 1, ARTICLE_HEADERS.length).setValues([ARTICLE_HEADERS]);
    articles.setFrozenRows(1);
  } else {
    reconcileArticleHeaders_(articles);
  }

  var settings = resolveSheet_(ss, SHEET_SETTINGS, SHEET_SETTINGS_LEGACY);
  if (!settings) {
    settings = ss.insertSheet(SHEET_SETTINGS);
    settings.getRange(1, 1, 1, 2).setValues([["key", "value"]]);
    settings.setFrozenRows(1);
    settings.getRange(2, 1, 4, 2).setValues([
      ["headerTitle", "SUNGNAM HIGH SCHOOL"],
      ["issueDate", "February 2024"],
      ["blockColor", "#2e7d32"],
      ["order", ""]
    ]);
  }
  return ss;
}

/* setup(): run once manually in the editor to create sheets */
function setup() {
  ensureSheets_();
  return "OK: sheets are ready.";
}

/* =========================================================
 * Read (build snapshot objects)
 * ========================================================= */
/* Map {headerName: columnIndex0Based} from the actual header row of a sheet. */
function headerIndexMap_(sh) {
  var lastCol = sh.getLastColumn();
  var map = {};
  if (lastCol < 1) return map;
  var header = sh.getRange(1, 1, 1, lastCol).getValues()[0];
  for (var c = 0; c < header.length; c++) {
    var name = String(header[c] || "").trim();
    if (name && !(name in map)) map[name] = c;
  }
  return map;
}

/* Build an article object keyed by ARTICLE_HEADERS, reading each value by header NAME
   (never a fixed column number) so column order does not matter. */
function articleObjFromRow_(row, idxMap) {
  var obj = {};
  for (var h = 0; h < ARTICLE_HEADERS.length; h++) {
    var name = ARTICLE_HEADERS[h];
    var ci = idxMap[name];
    obj[name] = (ci != null && ci < row.length) ? row[ci] : "";
  }
  return obj;
}

/* A deterministic fallback id derived from an article's content, so a row with an empty
   id can still be keyed/rendered by the reader. Never returns empty for a non-empty row. */
function fallbackArticleId_(obj) {
  var basis = String(obj["제목"] || "") + "|" + String(obj["부제"] || "") + "|" + String(obj["본문"] || "");
  return "a" + hmac_(basis, "article-id").slice(0, 24);
}

function readArticles_() {
  var ss = ensureSheets_();
  var sh = ss.getSheetByName(SHEET_ARTICLES);
  var lastRow = sh.getLastRow();
  if (lastRow < 2) return [];
  var lastCol = sh.getLastColumn();
  var idxMap = headerIndexMap_(sh);
  var values = sh.getRange(2, 1, lastRow - 1, lastCol).getValues();
  var list = [];
  for (var i = 0; i < values.length; i++) {
    var row = values[i];
    var obj = articleObjFromRow_(row, idxMap);
    if (!obj["id"] && !obj["제목"]) continue; // skip empty rows
    var rowNumber = i + 2; // first data row is sheet row 2
    if (sh.isRowHiddenByUser(rowNumber) === true) continue; // manually hidden in the sheet
    if (!isArticlePublished_(obj["게시여부"])) continue;     // 게시여부 FALSE/off
    if (!obj["id"] && obj["제목"]) obj["id"] = fallbackArticleId_(obj); // never emit empty id
    list.push(obj);
  }
  return list;
}

function isArticlePublished_(value) {
  return !/^(false|0|no|n|off|x)$/i.test(String(value).trim());
}

/* Admin-only read: every non-empty row INCLUDING hidden ones.
   Mirrors readArticles_ but does NOT filter on the publish flag; annotates each row with
   hiddenInSheet so the admin UI can flag rows hidden in the sheet.
   Reached only through a token-verified doPost action, never the public snapshot. */
function readAllArticles_() {
  var ss = ensureSheets_();
  var sh = ss.getSheetByName(SHEET_ARTICLES);
  var lastRow = sh.getLastRow();
  if (lastRow < 2) return [];
  var lastCol = sh.getLastColumn();
  var idxMap = headerIndexMap_(sh);
  var values = sh.getRange(2, 1, lastRow - 1, lastCol).getValues();
  var list = [];
  for (var i = 0; i < values.length; i++) {
    var row = values[i];
    var obj = articleObjFromRow_(row, idxMap);
    if (!obj["id"] && !obj["제목"]) continue; // skip empty rows
    var rowNumber = i + 2;
    if (!obj["id"] && obj["제목"]) obj["id"] = fallbackArticleId_(obj);
    obj.hiddenInSheet = sh.isRowHiddenByUser(rowNumber) === true;
    list.push(obj);
  }
  return list;
}

var PAGE_COPY_LIMITS = {
  imprintSubtitle: 160,
  imprintCreditLabel: 60,
  imprintCreditText: 160,
  imprintWebsiteLabel: 60,
  imprintWebsiteText: 160,
  imprintWebsiteUrl: 2048,
  footerText: 160
};

function readSettings_() {
  var ss = ensureSheets_();
  var sh = ss.getSheetByName(SHEET_SETTINGS);
  var lastRow = sh.getLastRow();
  var map = {};
  if (lastRow >= 2) {
    var values = sh.getRange(2, 1, lastRow - 1, 2).getValues();
    for (var i = 0; i < values.length; i++) {
      var k = String(values[i][0] || "").trim();
      if (k) map[k] = values[i][1];
    }
  }
  var colors = {};
  if (map.colors != null && String(map.colors).trim()) {
    try {
      var parsed = JSON.parse(String(map.colors));
      if (parsed && typeof parsed === "object") colors = parsed;
    } catch (e) { colors = {}; }
  }
  var settings = {
    headerTitle: map.headerTitle || "SUNGNAM HIGH SCHOOL",
    issueDate: map.issueDate || "",
    blockColor: map.blockColor || "#2e7d32",
    order: map.order || "",
    colors: colors
  };
  Object.keys(PAGE_COPY_LIMITS).forEach(function (key) {
    if (map[key] != null) settings[key] = String(map[key]).trim();
  });
  return settings;
}

function buildSnapshots_() {
  return {
    articles: { articles: readArticles_(), generatedAt: new Date().toISOString() },
    settings: readSettings_()
  };
}

/* =========================================================
 * doGet - debug/fallback (JSONP supported)
 *   /exec?callback=cb   -> full snapshot
 *   /exec?init=1        -> create sheets only
 * ========================================================= */
function doGet(e) {
  e = e || {};
  var params = e.parameter || {};
  try {
    if (params.init) {
      ensureSheets_();
      return respond_({ status: "SUCCESS", message: "sheets ready" }, params.callback);
    }
    var snap = buildSnapshots_();
    return respond_({ status: "SUCCESS", data: snap }, params.callback);
  } catch (err) {
    return respond_({ status: "SERVER", message: String(err) }, params.callback);
  }
}

/* =========================================================
 * doPost - login / saveSettings
 *   body is a JSON string sent as text/plain
 * ========================================================= */
function doPost(e) {
  var body = {};
  try {
    body = JSON.parse((e && e.postData && e.postData.contents) || "{}");
  } catch (parseErr) {
    return respond_({ status: "BAD_REQUEST", message: "JSON parse failed" });
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return respond_({ status: "BAD_REQUEST", message: "body must be an object" });
  }
  var action = String(body.action || "");

  try {
    if (action === "login") return handleLogin_(body);
    if (action === "saveSettings") return handleSaveSettings_(body);
    if (action === "listAllArticles") return handleListAllArticles_(body);
    if (action === "saveArticle") return handleSaveArticle_(body);
    if (action === "deleteArticle") return handleDeleteArticle_(body);
    if (action === "uploadPhoto") return handleUploadPhoto_(body);
    if (action === "markPhotoUnused") return handleMarkPhotoUnused_(body);
    return respond_({ status: "BAD_REQUEST", message: "unknown action: " + action });
  } catch (err) {
    return respond_({ status: "SERVER", message: String(err) });
  }
}

/* ---------- login (server-side password check) ---------- */
function handleLogin_(body) {
  var expected = prop_("ADMIN_PASSWORD");
  if (!expected) return respond_({ status: "SERVER", message: "ADMIN_PASSWORD not set" });

  var given = String(body.password || "");
  if (!constantTimeEquals_(given, expected)) {
    return respond_({ status: "UNAUTHORIZED", message: "password mismatch" });
  }
  var ttlMs = 1000 * 60 * 60 * 6; // 6 hours
  var expiresAt = Date.now() + ttlMs;
  var token = signToken_(expiresAt);
  return respond_({ status: "SUCCESS", token: token, expiresAt: expiresAt });
}

/* ---------- save settings (idempotent + lock + flush + GitHub commit) ---------- */
function handleSaveSettings_(body) {
  // 1) auth
  if (!verifyToken_(body.token)) {
    return respond_({ status: "UNAUTHORIZED", message: "invalid token" });
  }

  // 2) validate input (Fail Fast)
  var requestId = String(body.requestId || "");
  if (!requestId) return respond_({ status: "BAD_REQUEST", message: "requestId missing" });
  var data = body.data || {};
  var validation = validateSettings_(data);
  if (!validation.ok) return respond_({ status: "BAD_REQUEST", message: validation.message });

  // 3) short lock (tryLock) - BUSY immediately on failure
  var lock = LockService.getScriptLock();
  var got = lock.tryLock(8000); // wait up to 8s
  if (!got) return respond_({ status: "BUSY", message: "another save in progress" });

  try {
    var properties = props_();
    var reqKey = PROCESSED_KEY_PREFIX + requestId;
    var previous = properties.getProperty(reqKey);
    var fingerprint = fingerprint_(data);
    var pending = "pending:" + fingerprint;

    if (previous === fingerprint) {
      return respond_({ status: "ALREADY_SAVED", requestId: requestId });
    }
    if (previous && previous !== pending) {
      return respond_({ status: "CONFLICT", message: "same requestId, different data" });
    }

    if (!previous) {
      writeSettings_(data);
      SpreadsheetApp.flush();
      properties.setProperty(reqKey, pending);
    }

    // A pending retry publishes current Sheets data without replaying the write.
    var publishResult = publishSnapshots_();
    if (!publishResult.committed) {
      return respond_({ status: "SERVER", message: publishResult.reason });
    }

    properties.setProperty(reqKey, fingerprint);
    return respond_({
      status: "SUCCESS",
      requestId: requestId,
      published: publishResult
    });
  } catch (err) {
    return respond_({ status: "SERVER", message: String(err) });
  } finally {
    lock.releaseLock();
  }
}

function validateSettings_(data) {
  if (typeof data !== "object" || data === null) return { ok: false, message: "data format error" };
  if (data.blockColor && !/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(String(data.blockColor))) {
    return { ok: false, message: "blockColor invalid" };
  }
  if (data.order && !Array.isArray(data.order)) {
    return { ok: false, message: "order must be an array" };
  }
  // per-article colors map { id: "#rrggbb" }
  if (data.colors && typeof data.colors === "object") {
    var keys = Object.keys(data.colors);
    for (var i = 0; i < keys.length; i++) {
      var val = String(data.colors[keys[i]] || "");
      if (val && !/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(val)) {
        return { ok: false, message: "color invalid for " + keys[i] };
      }
    }
  }
  if (String(data.headerTitle || "").length > 120) return { ok: false, message: "headerTitle too long" };
  if (String(data.issueDate || "").length > 60) return { ok: false, message: "issueDate too long" };
  var copyKeys = Object.keys(PAGE_COPY_LIMITS);
  for (var n = 0; n < copyKeys.length; n++) {
    var key = copyKeys[n];
    if (data[key] === undefined) continue;
    if (typeof data[key] !== "string" || data[key].trim().length > PAGE_COPY_LIMITS[key]) {
      return { ok: false, message: key + " invalid" };
    }
  }
  var website = (data.imprintWebsiteUrl || "").trim();
  if (website && !/^https?:\/\/[^\s\\/@?#<>"']+(?:[/?#][^\s\\<>"']*)?$/i.test(website)) {
    return { ok: false, message: "홈페이지 주소는 http:// 또는 https://로 시작해야 합니다." };
  }
  return { ok: true };
}

function writeSettings_(data) {
  var ss = ensureSheets_();
  var sh = ss.getSheetByName(SHEET_SETTINGS);

  var pairs = {
    headerTitle: data.headerTitle != null ? String(data.headerTitle) : undefined,
    issueDate: data.issueDate != null ? String(data.issueDate) : undefined,
    blockColor: data.blockColor != null ? String(data.blockColor) : undefined,
    order: Array.isArray(data.order) ? data.order.join(",") : undefined,
    // per-article colors live in the Settings sheet (not an Articles column) as a JSON map
    colors: (data.colors && typeof data.colors === "object") ? JSON.stringify(data.colors) : undefined
  };
  Object.keys(PAGE_COPY_LIMITS).forEach(function (key) {
    if (typeof data[key] !== "string") return;
    var text = data[key].trim();
    pairs[key] = text ? "'" + text : ""; // 안내 문구는 수식이나 숫자로 변환하지 않는다.
  });

  var lastRow = sh.getLastRow();
  var rowByKey = {};
  if (lastRow >= 2) {
    var keys = sh.getRange(2, 1, lastRow - 1, 1).getValues();
    for (var i = 0; i < keys.length; i++) {
      var k = String(keys[i][0] || "").trim();
      if (k) rowByKey[k] = i + 2;
    }
  }

  Object.keys(pairs).forEach(function (key) {
    if (pairs[key] === undefined) return;
    if (rowByKey[key]) {
      sh.getRange(rowByKey[key], 2).setValue(pairs[key]);
    } else {
      sh.appendRow([key, pairs[key]]);
    }
  });
}

/* =========================================================
 * Article CRUD (admin console) - token + lock + idempotency + GitHub commit
 * Reads here are admin-only POST actions, so the public static-read path is untouched.
 * ========================================================= */

/* listAllArticles: return every row including hidden (admin-only read). */
function handleListAllArticles_(body) {
  if (!verifyToken_(body.token)) {
    return respond_({ status: "UNAUTHORIZED", message: "invalid token" });
  }
  return respond_({ status: "SUCCESS", articles: readAllArticles_(), settings: readSettings_() });
}

/* saveArticle: upsert one article row by id (new id generated when absent). */
function handleSaveArticle_(body) {
  if (!verifyToken_(body.token)) {
    return respond_({ status: "UNAUTHORIZED", message: "invalid token" });
  }
  var requestId = String(body.requestId || "");
  if (!requestId) return respond_({ status: "BAD_REQUEST", message: "requestId missing" });
  var data = body.data || {};
  var validation = validateArticle_(data);
  if (!validation.ok) return respond_({ status: "BAD_REQUEST", message: validation.message });

  var lock = LockService.getScriptLock();
  var got = lock.tryLock(8000);
  if (!got) return respond_({ status: "BUSY", message: "another save in progress" });

  try {
    var properties = props_();
    var reqKey = PROCESSED_KEY_PREFIX + requestId;
    var previous = properties.getProperty(reqKey);

    // id is assigned before fingerprinting so retries match the committed value.
    var id = String(data.id || "");
    if (!id && previous && previous.indexOf("committed:") === 0) {
      // retry after a prior commit that generated an id: recover it from the marker
      var recovered = previous.split("committed:")[1].split("|")[0];
      if (recovered) id = recovered;
    }
    if (!id) id = "a" + hmac_(requestId, "article-id").slice(0, 24);
    data.id = id;

    var fingerprint = fingerprintArticle_(data);
    var pending = "pending:" + fingerprint;
    var committed = "committed:" + id + "|" + fingerprint;

    if (previous === committed) {
      return respond_({ status: "ALREADY_SAVED", requestId: requestId, id: id });
    }
    if (previous && previous !== pending) {
      return respond_({ status: "CONFLICT", message: "same requestId, different data" });
    }

    if (!previous) {
      writeArticleRow_(data);
      SpreadsheetApp.flush();
      properties.setProperty(reqKey, pending);
    }

    var publishResult = publishSnapshots_();
    if (!publishResult.committed) {
      return respond_({ status: "SERVER", message: publishResult.reason });
    }

    properties.setProperty(reqKey, committed);
    return respond_({ status: "SUCCESS", requestId: requestId, id: id, published: publishResult });
  } catch (err) {
    return respond_({ status: "SERVER", message: String(err) });
  } finally {
    lock.releaseLock();
  }
}

/* deleteArticle: hide a row by setting the publish flag to FALSE (row kept). */
function handleDeleteArticle_(body) {
  if (!verifyToken_(body.token)) {
    return respond_({ status: "UNAUTHORIZED", message: "invalid token" });
  }
  var requestId = String(body.requestId || "");
  if (!requestId) return respond_({ status: "BAD_REQUEST", message: "requestId missing" });
  var data = body.data || {};
  var id = String(data.id || "");
  if (!id) return respond_({ status: "BAD_REQUEST", message: "id missing" });

  var lock = LockService.getScriptLock();
  var got = lock.tryLock(8000);
  if (!got) return respond_({ status: "BUSY", message: "another save in progress" });

  try {
    var properties = props_();
    var reqKey = PROCESSED_KEY_PREFIX + requestId;
    var previous = properties.getProperty(reqKey);
    var fingerprint = hmac_("delete:" + id, "fp");
    var pending = "pending:" + fingerprint;
    var committed = "committed:" + fingerprint;

    if (previous === committed) {
      return respond_({ status: "ALREADY_SAVED", requestId: requestId, id: id });
    }
    if (previous && previous !== pending && previous !== committed) {
      return respond_({ status: "CONFLICT", message: "same requestId, different data" });
    }

    if (!previous) {
      setArticlePublished_(id, false);
      SpreadsheetApp.flush();
      properties.setProperty(reqKey, pending);
    }

    var publishResult = publishSnapshots_();
    if (!publishResult.committed) {
      return respond_({ status: "SERVER", message: publishResult.reason });
    }

    properties.setProperty(reqKey, committed);
    return respond_({ status: "SUCCESS", requestId: requestId, id: id, published: publishResult });
  } catch (err) {
    return respond_({ status: "SERVER", message: String(err) });
  } finally {
    lock.releaseLock();
  }
}

function validateArticle_(data) {
  if (typeof data !== "object" || data === null) return { ok: false, message: "data format error" };
  if (String(data["제목"] != null ? data["제목"] : (data.title || "")).length > 300) {
    return { ok: false, message: "title too long" };
  }
  if (String(data["섹션"] != null ? data["섹션"] : (data.section || "")).length > 80) {
    return { ok: false, message: "section too long" };
  }
  if (String(data["기자"] != null ? data["기자"] : (data.author || "")).length > 120) {
    return { ok: false, message: "author too long" };
  }
  if (String(data["본문"] != null ? data["본문"] : (data.body || "")).length > 50000) {
    return { ok: false, message: "body too long" };
  }
  return { ok: true };
}

/* Pick values for an incoming article object (Korean or JS keys), by header name. */
function articlePick_(data) {
  return {
    "id": data.id,
    "제목": data["제목"] != null ? data["제목"] : data.title,
    "부제": data["부제"] != null ? data["부제"] : data.subtitle,
    "전문": data["전문"] != null ? data["전문"] : data.lede,
    "본문": data["본문"] != null ? data["본문"] : data.body,
    "출처": data["출처"] != null ? data["출처"] : data.source,
    "핵심어": data["핵심어"] != null ? data["핵심어"] : data.keywords,
    "이미지URL": data["이미지URL"] != null ? data["이미지URL"] : data.image,
    "게시여부": data["게시여부"] != null ? data["게시여부"] : data.published,
    "사진": data["사진"] != null ? data["사진"] : data.photos,
    "섹션": data["섹션"] != null ? data["섹션"] : data.section,
    "기자": data["기자"] != null ? data["기자"] : data.author
  };
}

/* Map an incoming article object to a full ARTICLE_HEADERS-width row (used for fingerprinting). */
function articleRowValues_(data) {
  var pick = articlePick_(data);
  var row = [];
  for (var c = 0; c < ARTICLE_HEADERS.length; c++) {
    var v = pick[ARTICLE_HEADERS[c]];
    if (Array.isArray(v)) v = v.join(", ");
    row.push(v == null ? "" : v);
  }
  return row;
}

function writeArticleRow_(data) {
  var ss = ensureSheets_();
  var sh = ss.getSheetByName(SHEET_ARTICLES);
  // Auto-fill id when empty but a title is present, so edit/reorder/hide keep matching it.
  if (!String(data.id || "") && String(data["제목"] != null ? data["제목"] : (data.title || ""))) {
    data.id = fallbackArticleId_(articlePick_(data));
  }
  var id = String(data.id || "");
  var idxMap = headerIndexMap_(sh);
  var lastCol = sh.getLastColumn();
  var pick = articlePick_(data);
  // Build a row in the sheet's actual column order (header-name based, not fixed columns).
  var row = Array(lastCol).fill("");
  var managed = [];
  ARTICLE_HEADERS.forEach(function (name) {
    var ci = idxMap[name];
    if (ci == null) return;
    var v = pick[name];
    if (Array.isArray(v)) v = v.join(", ");
    row[ci] = (v == null) ? "" : v;
    managed[ci] = true;
  });
  var rowIndex = findArticleRow_(sh, id);
  if (rowIndex <= 0) {
    sh.appendRow(row);
    return;
  }

  // Write only known columns so manual notes, formulas and old colors survive an edit.
  for (var start = 0; start < lastCol;) {
    if (!managed[start]) { start++; continue; }
    var end = start + 1;
    while (managed[end]) end++;
    sh.getRange(rowIndex, start + 1, 1, end - start).setValues([row.slice(start, end)]);
    start = end;
  }
}

function setArticlePublished_(id, published) {
  var ss = ensureSheets_();
  var sh = ss.getSheetByName(SHEET_ARTICLES);
  var rowIndex = findArticleRow_(sh, String(id));
  if (rowIndex <= 0) return;
  var idxMap = headerIndexMap_(sh);
  var ci = idxMap["게시여부"];
  if (ci == null) return;
  sh.getRange(rowIndex, ci + 1).setValue(published ? "TRUE" : "FALSE");
}

/* Locate a row by id, finding the id column BY HEADER NAME (not hardcoded column 1),
   because column order may change. */
function findArticleRow_(sh, id) {
  if (!id) return -1;
  var lastRow = sh.getLastRow();
  if (lastRow < 2) return -1;
  var idxMap = headerIndexMap_(sh);
  var ci = idxMap["id"];
  if (ci == null) return -1;
  var ids = sh.getRange(2, ci + 1, lastRow - 1, 1).getValues();
  for (var i = 0; i < ids.length; i++) {
    if (String(ids[i][0] || "") === id) return i + 2;
  }
  if (!/^a[0-9a-f]{24}$/.test(id) || !ids.some(function (row) { return !row[0]; })) return -1;
  var rows = sh.getRange(2, 1, lastRow - 1, sh.getLastColumn()).getValues();
  for (var j = 0; j < rows.length; j++) {
    if (ids[j][0]) continue;
    var article = articleObjFromRow_(rows[j], idxMap);
    if (article["제목"] && fallbackArticleId_(article) === id) return j + 2;
  }
  return -1;
}

function fingerprintArticle_(data) {
  var row = articleRowValues_(data);
  return hmac_(JSON.stringify(row), "fp");
}

/* =========================================================
 * Photo upload / management (Google Drive)
 * Mirrors api.js normalizePhotoUrl so a stored embed/share URL round-trips to a file id.
 * ========================================================= */

/* Extract a Drive file id from an embed/share URL or a bare id. Returns "" when none. */
function driveIdFromUrl_(url) {
  var v = String(url || "").trim();
  if (!v) return "";
  if (/^[a-zA-Z0-9_-]{25,}$/.test(v)) return v; // bare id
  var m = v.match(/\/d\/([a-zA-Z0-9_-]{10,})(?:\/|$)/); // /d/<id>
  if (m) return m[1];
  m = v.match(/[?&]id=([a-zA-Z0-9_-]{10,})/); // uc?id=<id>
  if (m) return m[1];
  return "";
}

/* uploadPhoto: save a base64 image to the Drive folder, share it, append
   "embedUrl | caption" to the target article's 사진 cell, republish snapshots.
   Idempotent by requestId so retries never create a second Drive file. */
function handleUploadPhoto_(body) {
  if (!verifyToken_(body.token)) return respond_({ status: "UNAUTHORIZED", message: "invalid token" });
  var requestId = String(body.requestId || "");
  if (!requestId) return respond_({ status: "BAD_REQUEST", message: "requestId missing" });

  var data = body.data || {};
  var filename = String(data.filename || "photo");
  var mimeType = String(data.mimeType || "").toLowerCase();
  var base64 = String(data.base64 || "");
  var articleId = String(data.articleId || "");
  var caption = String(data.caption || "").replace(/\r?\n/g, " ").trim();
  if (!base64 || !articleId || !/^image\/(jpeg|png|gif|webp|avif|bmp|tiff|heic|heif)$/.test(mimeType)) {
    return respond_({ status: "BAD_REQUEST", message: "valid image and article required" });
  }
  var maxBytes = 5 * 1024 * 1024;
  if (base64.length > Math.ceil(maxBytes / 3) * 4) return respond_({ status: "BAD_REQUEST", message: "photo too large" });
  var bytes;
  try { bytes = Utilities.base64Decode(base64); }
  catch (err) { return respond_({ status: "BAD_REQUEST", message: "base64 decode failed" }); }
  if (!bytes.length || bytes.length > maxBytes) return respond_({ status: "BAD_REQUEST", message: "invalid photo size" });
  var digest = Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, bytes));
  var fingerprint = hmac_(JSON.stringify([articleId, filename, mimeType, caption, digest]), "fp");

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(8000)) return respond_({ status: "BUSY", message: "another save in progress" });

  try {
    var properties = props_();
    var reqKey = PROCESSED_KEY_PREFIX + requestId;
    var previous = properties.getProperty(reqKey);
    var marker = previous && /^upload:(pending|committed):([\w-]+)\|([0-9a-f]+)$/.exec(previous);
    if (previous && (!marker || marker[3] !== fingerprint)) {
      return respond_({ status: "CONFLICT", message: "same requestId, different data" });
    }
    if (marker && marker[1] === "committed") return photoResult_("ALREADY_SAVED", requestId, marker[2]);

    var cell = articlePhotoCell_(articleId);
    if (!cell) return respond_({ status: "BAD_REQUEST", message: "article not found" });
    var file;
    if (marker) {
      file = DriveApp.getFileById(marker[2]);
    } else {
      var folder = DriveApp.getFolderById(photoFolderId_());
      file = folder.createFile(Utilities.newBlob(bytes, mimeType, filename));
      properties.setProperty(reqKey, "upload:pending:" + file.getId() + "|" + fingerprint);
    }

    var fileId = file.getId();
    file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
    var url = photoEmbedUrl_(fileId);
    var existing = String(cell.getValue() || "").trimEnd();
    var alreadyListed = existing.split(/\r?\n/).some(function (line) {
      return line.split("|")[0].trim() === url;
    });
    if (!alreadyListed) cell.setValue((existing ? existing + "\n" : "") + url + (caption ? " | " + caption : ""));
    SpreadsheetApp.flush();

    var published = publishSnapshots_();
    if (!published.committed) return respond_({ status: "SERVER", message: published.reason });
    properties.setProperty(reqKey, "upload:committed:" + fileId + "|" + fingerprint);
    return photoResult_("SUCCESS", requestId, fileId);
  } catch (err) {
    return respond_({ status: "SERVER", message: String(err) });
  } finally {
    lock.releaseLock();
  }
}

function photoFolderId_() { return prop_("DRIVE_FOLDER_ID", "14nskbYPZmbBUER0mI0N1ys02MjRoP5DX"); }
function photoEmbedUrl_(id) { return "https://lh3.googleusercontent.com/d/" + id; }
function photoResult_(status, requestId, id) {
  return respond_({ status: status, requestId: requestId, fileId: id, embedUrl: photoEmbedUrl_(id) });
}

function articlePhotoCell_(articleId) {
  var sh = ensureSheets_().getSheetByName(SHEET_ARTICLES);
  var row = findArticleRow_(sh, articleId);
  var col = headerIndexMap_(sh)["사진"];
  return row > 0 && col != null ? sh.getRange(row, col + 1) : null;
}

/* markPhotoUnused: prepend "[미반영] " to a detached photo's Drive file title (idempotent).
   Changes only the Drive file name, not sheet data, so no republish is needed. */
function handleMarkPhotoUnused_(body) {
  if (!verifyToken_(body.token)) {
    return respond_({ status: "UNAUTHORIZED", message: "invalid token" });
  }
  var data = body.data || {};
  var id = driveIdFromUrl_(data.url != null ? data.url : data.id);
  if (!id) return respond_({ status: "SUCCESS", skipped: true });

  var PREFIX = "[미반영] ";
  try {
    var file = DriveApp.getFileById(id);
    var folderId = photoFolderId_();
    var parents = file.getParents();
    var inPhotoFolder = false;
    while (parents.hasNext()) {
      if (parents.next().getId() === folderId) { inPhotoFolder = true; break; }
    }
    if (!inPhotoFolder) return respond_({ status: "SUCCESS", skipped: true });
    var name = file.getName();
    if (name.indexOf(PREFIX) !== 0) {
      file.setName(PREFIX + name);
    }
    return respond_({ status: "SUCCESS", id: id });
  } catch (err) {
    return respond_({ status: "SERVER", message: String(err) });
  }
}

/* =========================================================
 * GitHub commit (publish snapshots)
 * ========================================================= */
function publishSnapshots_() {
  var token = prop_("GITHUB_TOKEN");
  var owner = prop_("GITHUB_OWNER");
  var repo = prop_("GITHUB_REPO");
  var branch = prop_("GITHUB_BRANCH", "main");

  if (!token || !owner || !repo) {
    return { committed: false, reason: "GitHub not configured (snapshot commit skipped)" };
  }

  var snap = buildSnapshots_();
  var out = {};
  out.articles = commitFile_(owner, repo, branch, token, "data/articles.json",
    JSON.stringify(snap.articles, null, 2));
  out.settings = commitFile_(owner, repo, branch, token, "data/settings.json",
    JSON.stringify(snap.settings, null, 2));
  if (!out.articles.ok || !out.settings.ok) {
    return {
      committed: false,
      reason: "GitHub snapshot commit failed (articles HTTP " + out.articles.code +
        ", settings HTTP " + out.settings.code + ")"
    };
  }
  return { committed: true, files: out };
}

function commitFile_(owner, repo, branch, token, path, content) {
  var apiBase = "https://api.github.com/repos/" + owner + "/" + repo + "/contents/" + path;
  var headers = {
    "Authorization": "token " + token,
    "Accept": "application/vnd.github+json",
    "User-Agent": "hanul-archive-appscript"
  };

  var sha = null;
  var getRes = UrlFetchApp.fetch(apiBase + "?ref=" + encodeURIComponent(branch), {
    method: "get", headers: headers, muteHttpExceptions: true
  });
  if (getRes.getResponseCode() === 200) {
    try { sha = JSON.parse(getRes.getContentText()).sha; } catch (e) {}
  }

  var payload = {
    message: "chore: update " + path + " (" + new Date().toISOString() + ")",
    content: Utilities.base64Encode(content, Utilities.Charset.UTF_8),
    branch: branch
  };
  if (sha) payload.sha = sha;

  var putRes = UrlFetchApp.fetch(apiBase, {
    method: "put",
    headers: headers,
    contentType: "application/json",
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  });

  var code = putRes.getResponseCode();
  if (code === 200 || code === 201) {
    return { ok: true, code: code };
  }
  return { ok: false, code: code };
}

/* =========================================================
 * Token sign/verify (simple HMAC) - keep session without re-exposing password
 * ========================================================= */
function signToken_(expiresAt) {
  var secret = prop_("SESSION_SECRET");
  if (!secret) throw new Error("SESSION_SECRET not set");
  var payload = "admin." + expiresAt;
  var sig = hmac_(payload, secret);
  return Utilities.base64EncodeWebSafe(payload) + "." + sig;
}

function verifyToken_(token) {
  if (!token) return false;
  var parts = String(token).split(".");
  if (parts.length !== 2) return false;
  var payload;
  try { payload = Utilities.newBlob(Utilities.base64DecodeWebSafe(parts[0])).getDataAsString(); }
  catch (e) { return false; }
  var secret = prop_("SESSION_SECRET");
  if (!secret) return false;
  var expected = hmac_(payload, secret);
  if (!constantTimeEquals_(parts[1], expected)) return false;
  var seg = payload.split(".");
  if (seg[0] !== "admin") return false;
  var expiresAt = parseInt(seg[1], 10);
  return Date.now() < expiresAt;
}

function hmac_(message, key) {
  var raw = Utilities.computeHmacSha256Signature(message, key);
  return raw.map(function (b) {
    var v = (b < 0 ? b + 256 : b).toString(16);
    return v.length === 1 ? "0" + v : v;
  }).join("");
}

function constantTimeEquals_(a, b) {
  a = String(a); b = String(b);
  if (a.length !== b.length) return false;
  var diff = 0;
  for (var i = 0; i < a.length; i++) diff |= (a.charCodeAt(i) ^ b.charCodeAt(i));
  return diff === 0;
}

function fingerprint_(data) {
  var norm = {
    headerTitle: data.headerTitle || "",
    issueDate: data.issueDate || "",
    blockColor: data.blockColor || "",
    order: Array.isArray(data.order) ? data.order.join(",") : "",
    colors: data.colors && typeof data.colors === "object" ? stableColors_(data.colors) : ""
  };
  Object.keys(PAGE_COPY_LIMITS).forEach(function (key) {
    if (typeof data[key] === "string") norm[key] = data[key].trim();
  });
  return hmac_(JSON.stringify(norm), "fp");
}

function stableColors_(colors) {
  var keys = Object.keys(colors).sort();
  return keys.map(function (k) { return k + "=" + colors[k]; }).join(";");
}

/* =========================================================
 * response helper (CORS + JSONP)
 * ========================================================= */
function respond_(obj, callback) {
  var json = JSON.stringify(obj);
  if (callback) {
    return ContentService
      .createTextOutput(callback + "(" + json + ")")
      .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }
  return ContentService
    .createTextOutput(json)
    .setMimeType(ContentService.MimeType.JSON);
}
