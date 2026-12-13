/* =========================================================
   app.js — SPA 컨트롤러
   - 뷰 전환(열람 ↔ 관리자)
   - 헤더 버튼(홈 / 톱니바퀴) 연결
   - 큐 상태 토스트(저장 진행/성공/실패/수동복구) 표시
   ========================================================= */

window.App = (function () {
  "use strict";

  var readerView, adminView, homeBtn, gearBtn, toastEl, pendingToasts;

  function init() {
    readerView = document.getElementById("reader-view");
    adminView = document.getElementById("admin-view");
    homeBtn = document.getElementById("home-btn");
    gearBtn = document.getElementById("gear-btn");

    // 하위 모듈 초기화
    Admin.init();
    Reader.init();

    // 헤더 버튼
    homeBtn.addEventListener("click", onHome);
    gearBtn.addEventListener("click", onGear);

    // 큐 상태 토스트
    setupToast();
  }

  // 관리자 → 열람 전환. 관리자 영역을 떠날 때 저장 안 한 편집 확인 후 세션 파기.
  // 반환: 떠났으면 true, 사용자가 취소하면 false(현재 화면 유지).
  function showReader() {
    if (adminView.classList.contains("view--active")) {
      if (Admin.leave && !Admin.leave()) return false;
    }
    readerView.classList.add("view--active");
    readerView.hidden = false;
    adminView.classList.remove("view--active");
    adminView.hidden = true;
    gearBtn.setAttribute("aria-pressed", "false");
    return true;
  }

  function showAdmin() {
    adminView.classList.add("view--active");
    adminView.hidden = false;
    readerView.classList.remove("view--active");
    readerView.hidden = true;
    gearBtn.setAttribute("aria-pressed", "true");
    Admin.enter();
  }

  function onHome() {
    if (adminView.classList.contains("view--active")) {
      // 관리자 화면이면 열람으로 복귀하며 최신 데이터 반영(취소 시 머무름)
      if (showReader()) Reader.refresh();
    } else {
      Reader.goHome();
    }
  }

  function onGear() {
    if (adminView.classList.contains("view--active")) {
      showReader();
    } else {
      showAdmin();
    }
  }

  /* ---------- 큐 상태 토스트 ---------- */
  function setupToast() {
    toastEl = document.createElement("div");
    toastEl.className = "queue-toast";
    toastEl.id = "queue-toast";
    toastEl.setAttribute("aria-live", "polite");
    pendingToasts = document.createElement("div");
    pendingToasts.className = "queue-toast__pending";
    toastEl.appendChild(pendingToasts);
    document.body.appendChild(toastEl);

    WriteQueue.onChange(renderToast);

    // 저장 성공/실패 훅(일시 알림)
    window.onQueueDone = function (rec, res) {
      if (rec.action === "uploadPhoto") {
        Admin.photoUploaded(rec, res);
        flash("사진을 올렸습니다 · 게시에 반영됩니다(수십 초 내).", "success");
        return;
      }
      if (rec.action === "saveArticle") Admin.articleSaved(rec);
      if (rec.action === "saveSettings" && Admin.settingsSaved) Admin.settingsSaved(rec);
      flash("저장 완료 · 변경사항이 게시에 반영됩니다(수십 초 내).", "success");
    };
    window.onQueueError = function (rec, err) {
      if (err && err.code === "CONFLICT") {
        flash("동일 요청에 다른 데이터가 감지되었습니다. 새로고침 후 다시 시도하세요.", "error");
      }
    };
  }

  function renderToast(list) {
    if (!toastEl) return;
    if (Admin.updateSaveState) Admin.updateSaveState(list);
    var active = list.filter(function (r) { return r.state !== "done"; });
    pendingToasts.innerHTML = "";

    if (!active.length) return;

    active.forEach(function (rec) {
      var item = document.createElement("div");
      var cls = "queue-toast__item";
      var msg;

      // 서버가 알려준 실제 실패 이유(있으면 함께 표시 → 원인 진단용)
      var reason = rec.lastError && rec.lastError.message ? rec.lastError.message : "";
      var needsLogin = rec.lastError && rec.lastError.code === "UNAUTHORIZED";

      switch (rec.state) {
        case "sending":
          cls += " is-pending"; msg = "변경사항을 전송하고 있습니다…"; break;
        case "retry":
          cls += " is-pending"; msg = "일시적 오류 · 보관 후 재전송 예정 (시도 " + rec.attempts + "회)"; break;
        case "queued":
          cls += " is-pending"; msg = "변경사항 보관 완료 · 전송 대기 중"; break;
        case "manual":
          cls += " is-error";
          msg = needsLogin
            ? "이전 로그인 세션이 만료되었습니다. 보관된 변경사항을 다시 전송할 수 있습니다."
            : "변경사항을 전송하지 못했습니다. 아래 원인을 확인한 뒤 다시 시도해 주세요.";
          break;
        case "conflict":
          cls += " is-error"; msg = "데이터 충돌 · 새로고침 후 재시도가 필요합니다."; break;
        default:
          cls += " is-pending"; msg = "처리 중…";
      }

      item.className = cls;
      var p = document.createElement("div");
      p.textContent = msg;
      item.appendChild(p);

      // 실패 상태에서는 서버가 준 상세 이유를 작게 덧붙인다(예: GitHub 커밋 실패 HTTP 409)
      if ((rec.state === "manual" || rec.state === "retry") && reason && !needsLogin) {
        var detail = document.createElement("div");
        detail.className = "queue-toast__reason";
        detail.textContent = "원인: " + reason;
        item.appendChild(detail);
      }

      if (rec.state === "manual" || rec.state === "conflict") {
        var retry = document.createElement("button");
        retry.className = "btn btn--primary";
        retry.textContent = "다시 전송";
        retry.addEventListener("click", function () { WriteQueue.retryNow(rec.id); });
        item.appendChild(retry);

        var discard = document.createElement("button");
        discard.className = "btn btn--danger";
        discard.textContent = "폐기";
        discard.addEventListener("click", function () {
          if (confirm("이 저장 요청을 폐기할까요? 변경사항이 서버에 반영되지 않습니다.")) {
            WriteQueue.discard(rec.id);
          }
        });
        item.appendChild(discard);
      }

      pendingToasts.appendChild(item);
    });
  }

  function flash(msg, kind) {
    if (!toastEl) return;
    var item = document.createElement("div");
    item.className = "queue-toast__item is-" + (kind || "success");
    item.textContent = msg;
    toastEl.appendChild(item);
    setTimeout(function () {
      if (item.parentNode) item.parentNode.removeChild(item);
    }, 5000);
  }

  return {
    init: init,
    showReader: showReader,
    showAdmin: showAdmin
  };
})();

document.addEventListener("DOMContentLoaded", function () {
  App.init();
});
