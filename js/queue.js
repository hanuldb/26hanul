/* =========================================================
   queue.js — 쓰기 안전장치 (관리자 저장 전용)
   참조 가이드의 8개 기술을 구현:
   - IndexedDB      : 미전송 저장 요청을 브라우저에 영속 보관
   - Client Queue   : 한 번에 하나씩만 전송(단일 전송 루프)
   - Idempotency    : 요청마다 고유 ID → 중복 전송에도 1회만 기록
   - Exponential Backoff + Jitter : 실패 시 간격을 늘리고 무작위 분산
   - Fail Fast      : CONFLICT/BAD_REQUEST 등 영구 오류는 재시도 안 함
   - 수동 복구      : 자동 재시도 한도 도달 시 사용자가 "다시 전송"

   중요: 서버가 SUCCESS/ALREADY_SAVED 로 "실제 저장"을 확인한 경우에만
         큐에서 제거한다. TIMEOUT/HTTP/NETWORK/BUSY 는 성공으로 처리하지 않는다.
   ========================================================= */

window.WriteQueue = (function () {
  "use strict";

  var DB_NAME = "hanul_outbox";
  var DB_VERSION = 1;
  var STORE = "pending";

  var RETRY = {
    baseDelayMs: 1000,   // 1s → 2s → 4s → 8s ...
    maxDelayMs: 30000,   // 최대 간격
    maxAttempts: 6,      // 자동 재시도 한도(도달 시 수동 복구로 전환)
    jitterRatio: 0.4     // ±40% 무작위 지터
  };

  var db = null;
  var sending = false;        // 단일 전송 루프 보장
  var listeners = [];         // 상태 변경 구독자(UI 토스트)

  /* ---------- IndexedDB 래퍼 ---------- */

  function idbAvailable() {
    try { return !!window.indexedDB; } catch (e) { return false; }
  }

  function openDB() {
    if (db) return Promise.resolve(db);
    return new Promise(function (resolve, reject) {
      if (!idbAvailable()) {
        return reject(new Error("이 브라우저에서 IndexedDB를 사용할 수 없습니다(사생활 보호 모드 등)."));
      }
      var req;
      try {
        req = window.indexedDB.open(DB_NAME, DB_VERSION);
      } catch (e) {
        return reject(e);
      }
      req.onupgradeneeded = function () {
        var d = req.result;
        if (!d.objectStoreNames.contains(STORE)) {
          var store = d.createObjectStore(STORE, { keyPath: "id" });
          store.createIndex("createdAt", "createdAt", { unique: false });
        }
      };
      req.onsuccess = function () { db = req.result; resolve(db); };
      req.onerror = function () { reject(req.error); };
      req.onblocked = function () { reject(new Error("IndexedDB가 차단되었습니다.")); };
    });
  }

  function tx(mode) {
    return openDB().then(function (d) {
      return d.transaction(STORE, mode).objectStore(STORE);
    });
  }

  function putRecord(rec) {
    return tx("readwrite").then(function (store) {
      return new Promise(function (resolve, reject) {
        var r = store.put(rec);
        r.onsuccess = function () { resolve(rec); };
        r.onerror = function () { reject(r.error); };
      });
    });
  }

  function deleteRecord(id) {
    return tx("readwrite").then(function (store) {
      return new Promise(function (resolve, reject) {
        var r = store.delete(id);
        r.onsuccess = function () { resolve(); };
        r.onerror = function () { reject(r.error); };
      });
    });
  }

  function getAllRecords() {
    return tx("readonly").then(function (store) {
      return new Promise(function (resolve, reject) {
        var r = store.getAll();
        r.onsuccess = function () {
          var list = r.result || [];
          list.sort(function (a, b) { return a.createdAt - b.createdAt; });
          resolve(list);
        };
        r.onerror = function () { reject(r.error); };
      });
    });
  }

  function getRecord(id) {
    return tx("readonly").then(function (store) {
      return new Promise(function (resolve, reject) {
        var r = store.get(id);
        r.onsuccess = function () { resolve(r.result || null); };
        r.onerror = function () { reject(r.error); };
      });
    });
  }

  /* ---------- 상태 알림 ---------- */

  function emit() {
    getAllRecords().then(function (list) {
      listeners.forEach(function (fn) {
        try { fn(list); } catch (e) {}
      });
    }).catch(function () {});
  }

  function onChange(fn) {
    listeners.push(fn);
    emit();
    return function () {
      listeners = listeners.filter(function (f) { return f !== fn; });
    };
  }

  /* ---------- 고유 ID (멱등 키) ---------- */

  function makeId() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return "id-" + Date.now() + "-" + Math.random().toString(16).slice(2);
  }

  /* ---------- enqueue: 저장 요청을 먼저 로컬에 보관 ---------- */

  /*
   * enqueue(action, payload)
   *   action   : 서버가 인식할 쓰기 액션(예: "saveSettings")
   *   payload  : 저장할 데이터 객체
   *   반환     : 생성된 레코드(멱등 id 포함)
   *   호출 즉시 전송 루프를 깨운다(비동기).
   */
  function enqueue(action, payload) {
    var rec = {
      id: makeId(),
      action: action,
      payload: payload,
      createdAt: Date.now(),
      attempts: 0,
      nextAttemptAt: Date.now(),
      state: "queued",        // queued | sending | retry | done | manual | conflict
      lastError: null
    };
    return putRecord(rec).then(function () {
      emit();
      kick();
      return rec;
    });
  }

  /* ---------- 전송 루프 (단일 실행 보장) ---------- */

  function backoffDelay(attempts) {
    var base = Math.min(RETRY.baseDelayMs * Math.pow(2, attempts), RETRY.maxDelayMs);
    var jitter = base * RETRY.jitterRatio * (Math.random() * 2 - 1); // ±ratio
    return Math.max(0, Math.round(base + jitter));
  }

  function sessionToken() {
    return window.AdminSession ? AdminSession.getToken() : "";
  }

  function kick() {
    if (sending) return;           // 이미 루프가 돌고 있으면 무시 → 중복 전송 방지
    if (!idbAvailable() || !sessionToken()) return;
    sending = true;
    Promise.resolve()
      .then(loop)
      .catch(function (e) { /* 큐 처리 실패는 앱을 멈추지 않는다 */ })
      .finally(function () { sending = false; });
  }

  function loop() {
    return getAllRecords().then(function (list) {
      var token = sessionToken();
      if (!token) return;

      // 전송 가능한(만료된 nextAttemptAt) 레코드만 대상
      var now = Date.now();
      var pending = list.filter(function (r) {
        return r.state !== "done" && r.state !== "manual" && r.state !== "conflict"
          && r.nextAttemptAt <= now;
      });

      if (pending.length === 0) {
        // 아직 대기(backoff 중)인 레코드가 있으면 가장 이른 시각에 다시 깨운다
        var waiting = list.filter(function (r) {
          return r.state === "retry" || r.state === "queued";
        });
        if (waiting.length) {
          var soonest = Math.min.apply(null, waiting.map(function (r) { return r.nextAttemptAt; }));
          var wait = Math.max(200, soonest - now);
          setTimeout(kick, wait);
        }
        return;
      }

      var rec = pending[0];       // 한 번에 하나
      return sendOne(rec, token).then(function () {
        return loop();            // 다음 레코드로 계속
      });
    });
  }

  function sendOne(rec, token) {
    rec.state = "sending";
    rec.attempts += 1;
    return putRecord(rec).then(function () {
      emit();
      // 서버에는 멱등 키(requestId)를 함께 보낸다
      var body = {
        action: rec.action,
        requestId: rec.id,
        attempt: rec.attempts,
        data: rec.payload,
        token: token
      };
      return API.postToScript(body);
    }).then(function (json) {
      // 서버가 실제 저장을 확인 → 큐에서 제거
      rec.state = "done";
      return deleteRecord(rec.id).then(function () {
        emit();
        notifyDone(rec, json);
      });
    }).catch(function (err) {
      return handleSendError(rec, err);
    });
  }

  function handleSendError(rec, err) {
    var code = (err && err.code) || "NETWORK";
    rec.lastError = { code: code, message: err && err.message };

    // 영구 오류 → 재시도하지 않음 (Fail Fast)
    if (code === "CONFLICT") {
      rec.state = "conflict";
      return putRecord(rec).then(function () { emit(); notifyError(rec, err); });
    }
    if (code === "BAD_REQUEST" || code === "UNAUTHORIZED" || code === "CONFIG") {
      rec.state = "manual"; // 사용자 개입 필요
      return putRecord(rec).then(function () { emit(); notifyError(rec, err); });
    }

    // 일시적 오류(BUSY/TIMEOUT/HTTP/NETWORK/SERVER/PARSE) → 백오프 재시도
    if (rec.attempts >= RETRY.maxAttempts) {
      rec.state = "manual"; // 자동 한도 도달 → 수동 복구로 전환
      return putRecord(rec).then(function () { emit(); notifyError(rec, err); });
    }

    rec.state = "retry";
    rec.nextAttemptAt = Date.now() + backoffDelay(rec.attempts);
    return putRecord(rec).then(function () {
      emit();
      var wait = Math.max(200, rec.nextAttemptAt - Date.now());
      setTimeout(kick, wait);
    });
  }

  /* ---------- 수동 복구 ---------- */

  // 특정 레코드를 즉시 재전송 (수동 "다시 전송")
  function retryNow(id) {
    return getRecord(id).then(function (rec) {
      if (!rec) return;
      rec.state = "queued";
      rec.nextAttemptAt = Date.now();
      rec.attempts = Math.min(rec.attempts, RETRY.maxAttempts - 1); // 자동 재시도 여지 복원
      rec.lastError = null;
      return putRecord(rec).then(function () { emit(); kick(); });
    });
  }

  // 모든 수동 대기 레코드 일괄 재전송
  function retryAll() {
    return getAllRecords().then(function (list) {
      var targets = list.filter(function (r) {
        return r.state === "manual" || r.state === "conflict" || r.state === "retry";
      });
      return Promise.all(targets.map(function (r) { return retryNow(r.id); }));
    });
  }

  // 레코드 폐기(사용자가 포기)
  function discard(id) {
    return deleteRecord(id).then(emit);
  }

  /* ---------- 백업 / 복구 (수동) ---------- */

  function exportBackup() {
    return getAllRecords().then(function (list) {
      return JSON.stringify({ exportedAt: Date.now(), records: list }, null, 2);
    });
  }

  function importBackup(jsonText) {
    var parsed = JSON.parse(jsonText);
    var records = (parsed && parsed.records) || [];
    return Promise.all(records.map(function (r) {
      // 동일 id 는 멱등 키이므로 그대로 보존(중복 기록 방지)
      r.state = "queued";
      r.nextAttemptAt = Date.now();
      return putRecord(r);
    })).then(function () { emit(); kick(); });
  }

  /* ---------- UI 알림 훅 (app.js에서 재정의 가능) ---------- */
  function notifyDone(rec, json) {
    if (window.onQueueDone) window.onQueueDone(rec, json);
  }
  function notifyError(rec, err) {
    if (window.onQueueError) window.onQueueError(rec, err);
  }

  /* ---------- 생애주기: 재접속/온라인 복귀/새로고침 ---------- */
  function resume() {
    // 새로고침 후 남은 큐 복원 → 전송 재개
    kick();
  }

  window.addEventListener("online", kick);
  window.addEventListener("focus", kick);

  // 미전송분이 있으면 종료 전 경고(전송 보장 아님, 안내용)
  window.addEventListener("beforeunload", function (e) {
    // 동기적으로 판단할 수 없으므로, 마지막으로 알려진 pending 수를 사용
    if (sessionToken() && WriteQueue._pendingCount > 0) {
      e.preventDefault();
      e.returnValue = "";
    }
  });

  // pending 수 캐싱(beforeunload 동기 판단용)
  // 전송 중/대기/재시도 중인 "미완료 전송"만 경고 대상으로 센다.
  // (manual/conflict 는 사용자가 이미 인지한 상태라 매번 경고하지 않음)
  onChange(function (list) {
    WriteQueue._pendingCount = list.filter(function (r) {
      return r.state === "queued" || r.state === "sending" || r.state === "retry";
    }).length;
  });

  /* ---------- 공개 API ---------- */
  return {
    RETRY: RETRY,
    enqueue: enqueue,
    onChange: onChange,
    retryNow: retryNow,
    retryAll: retryAll,
    discard: discard,
    exportBackup: exportBackup,
    importBackup: importBackup,
    getAllRecords: getAllRecords,
    resume: resume,
    _pendingCount: 0
  };
})();
