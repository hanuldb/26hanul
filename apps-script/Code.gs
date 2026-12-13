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

var SHEET_ARTICLES = "Articles";
var SHEET_SETTINGS = "Settings";
// Headers: "사진" holds one-or-more photo lines ("URL | caption"); "색상" is per-article color.
// "이미지URL" is kept for backward compatibility (single legacy image).
var ARTICLE_HEADERS = ["id", "제목", "부제", "전문", "본문", "출처", "핵심어", "이미지URL", "색상", "게시여부", "사진", "섹션"];
var PROCESSED_KEY_PREFIX = "req_"; // idempotency key storage (script properties)

/* =========================================================
 * Spreadsheet / sheet setup
 * ========================================================= */
function getSpreadsheet_() {
  var id = prop_("SPREADSHEET_ID");
  if (!id) throw new Error("SPREADSHEET_ID script property is missing.");
  return SpreadsheetApp.openById(id);
}

function ensureSheets_() {
  var ss = getSpreadsheet_();

  var articles = ss.getSheetByName(SHEET_ARTICLES);
  if (!articles) {
    articles = ss.insertSheet(SHEET_ARTICLES);
    articles.getRange(1, 1, 1, ARTICLE_HEADERS.length).setValues([ARTICLE_HEADERS]);
    articles.setFrozenRows(1);
  } else {
    // repair/extend header row to the full width
    articles.getRange(1, 1, 1, ARTICLE_HEADERS.length).setValues([ARTICLE_HEADERS]);
  }

  var settings = ss.getSheetByName(SHEET_SETTINGS);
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
function readArticles_() {
  var ss = ensureSheets_();
  var sh = ss.getSheetByName(SHEET_ARTICLES);
  var lastRow = sh.getLastRow();
  if (lastRow < 2) return [];
  var values = sh.getRange(2, 1, lastRow - 1, ARTICLE_HEADERS.length).getValues();
  var list = [];
  for (var i = 0; i < values.length; i++) {
    var row = values[i];
    if (!row[0] && !row[1]) continue; // skip empty rows
    var obj = {};
    for (var c = 0; c < ARTICLE_HEADERS.length; c++) obj[ARTICLE_HEADERS[c]] = row[c];
    if (isArticlePublished_(obj["게시여부"])) list.push(obj);
  }
  return list;
}

function isArticlePublished_(value) {
  return !/^(false|0|no|n|off|x)$/i.test(String(value).trim());
}

/* Admin-only read: every non-empty row INCLUDING hidden ones.
   Mirrors readArticles_ but does NOT filter on the publish flag.
   Reached only through a token-verified doPost action, never the public snapshot. */
function readAllArticles_() {
  var ss = ensureSheets_();
  var sh = ss.getSheetByName(SHEET_ARTICLES);
  var lastRow = sh.getLastRow();
  if (lastRow < 2) return [];
  var values = sh.getRange(2, 1, lastRow - 1, ARTICLE_HEADERS.length).getValues();
  var list = [];
  for (var i = 0; i < values.length; i++) {
    var row = values[i];
    if (!row[0] && !row[1]) continue; // skip empty rows
    var obj = {};
    for (var c = 0; c < ARTICLE_HEADERS.length; c++) obj[ARTICLE_HEADERS[c]] = row[c];
    list.push(obj);
  }
  return list;
}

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
  return {
    headerTitle: map.headerTitle || "SUNGNAM HIGH SCHOOL",
    issueDate: map.issueDate || "",
    blockColor: map.blockColor || "#2e7d32",
    order: map.order || ""
  };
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
  return { ok: true };
}

function writeSettings_(data) {
  var ss = ensureSheets_();
  var sh = ss.getSheetByName(SHEET_SETTINGS);

  var pairs = {
    headerTitle: data.headerTitle != null ? String(data.headerTitle) : undefined,
    issueDate: data.issueDate != null ? String(data.issueDate) : undefined,
    blockColor: data.blockColor != null ? String(data.blockColor) : undefined,
    order: Array.isArray(data.order) ? data.order.join(",") : undefined
  };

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

  // per-article colors -> write into Articles sheet color column
  if (data.colors && typeof data.colors === "object") {
    writeArticleColors_(ss, data.colors);
  }
}

function writeArticleColors_(ss, colors) {
  var sh = ss.getSheetByName(SHEET_ARTICLES);
  var lastRow = sh.getLastRow();
  if (lastRow < 2) return;
  var colorColIndex = ARTICLE_HEADERS.indexOf("색상") + 1; // 1-based
  var idColIndex = 1;
  var ids = sh.getRange(2, idColIndex, lastRow - 1, 1).getValues();
  var current = sh.getRange(2, colorColIndex, lastRow - 1, 1).getValues();
  var changed = false;
  for (var i = 0; i < ids.length; i++) {
    var id = String(ids[i][0] || "");
    if (id && Object.prototype.hasOwnProperty.call(colors, id)) {
      var newVal = String(colors[id] || "");
      if (current[i][0] !== newVal) { current[i][0] = newVal; changed = true; }
    }
  }
  if (changed) sh.getRange(2, colorColIndex, lastRow - 1, 1).setValues(current);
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
  return respond_({ status: "SUCCESS", articles: readAllArticles_() });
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
  var color = String(data["색상"] != null ? data["색상"] : (data.color || ""));
  if (color && !/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(color)) {
    return { ok: false, message: "color invalid" };
  }
  if (String(data["제목"] != null ? data["제목"] : (data.title || "")).length > 300) {
    return { ok: false, message: "title too long" };
  }
  if (String(data["섹션"] != null ? data["섹션"] : (data.section || "")).length > 80) {
    return { ok: false, message: "section too long" };
  }
  if (String(data["본문"] != null ? data["본문"] : (data.body || "")).length > 50000) {
    return { ok: false, message: "body too long" };
  }
  return { ok: true };
}

/* Map an incoming article object (Korean or JS keys) to a full header-width row. */
function articleRowValues_(data) {
  var pick = {
    "id": data.id,
    "제목": data["제목"] != null ? data["제목"] : data.title,
    "부제": data["부제"] != null ? data["부제"] : data.subtitle,
    "전문": data["전문"] != null ? data["전문"] : data.lede,
    "본문": data["본문"] != null ? data["본문"] : data.body,
    "출처": data["출처"] != null ? data["출처"] : data.source,
    "핵심어": data["핵심어"] != null ? data["핵심어"] : data.keywords,
    "이미지URL": data["이미지URL"] != null ? data["이미지URL"] : data.image,
    "색상": data["색상"] != null ? data["색상"] : data.color,
    "게시여부": data["게시여부"] != null ? data["게시여부"] : data.published,
    "사진": data["사진"] != null ? data["사진"] : data.photos,
    "섹션": data["섹션"] != null ? data["섹션"] : data.section
  };
  var row = [];
  for (var c = 0; c < ARTICLE_HEADERS.length; c++) {
    var key = ARTICLE_HEADERS[c];
    var v = pick[key];
    if (Array.isArray(v)) v = v.join(", ");
    row.push(v == null ? "" : v);
  }
  return row;
}

function writeArticleRow_(data) {
  var ss = ensureSheets_();
  var sh = ss.getSheetByName(SHEET_ARTICLES);
  var id = String(data.id || "");
  var row = articleRowValues_(data);
  var rowIndex = findArticleRow_(sh, id);
  if (rowIndex > 0) {
    sh.getRange(rowIndex, 1, 1, ARTICLE_HEADERS.length).setValues([row]);
  } else {
    sh.appendRow(row);
  }
}

function setArticlePublished_(id, published) {
  var ss = ensureSheets_();
  var sh = ss.getSheetByName(SHEET_ARTICLES);
  var rowIndex = findArticleRow_(sh, String(id));
  if (rowIndex <= 0) return;
  var col = ARTICLE_HEADERS.indexOf("게시여부") + 1;
  sh.getRange(rowIndex, col).setValue(published ? "TRUE" : "FALSE");
}

function findArticleRow_(sh, id) {
  if (!id) return -1;
  var lastRow = sh.getLastRow();
  if (lastRow < 2) return -1;
  var ids = sh.getRange(2, 1, lastRow - 1, 1).getValues();
  for (var i = 0; i < ids.length; i++) {
    if (String(ids[i][0] || "") === id) return i + 2;
  }
  return -1;
}

function fingerprintArticle_(data) {
  var row = articleRowValues_(data);
  return hmac_(JSON.stringify(row), "fp");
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
