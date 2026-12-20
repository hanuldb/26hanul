var SHEET_SYNC_MONITOR_STATE_ = "SHEET_SYNC_MONITOR_STATE";

// Run once in Apps Script as the account responsible for publishing.
function installSheetSyncMonitor() {
  monitorSheetSync();
  var installed = ScriptApp.getProjectTriggers().some(function (trigger) {
    return trigger.getHandlerFunction() === "monitorSheetSync";
  });
  if (!installed) {
    ScriptApp.newTrigger("monitorSheetSync").timeBased().everyMinutes(5).create();
  }
  console.info("시트 변경 확인이 5분 간격으로 예약되었습니다.");
}

function monitorSheetSync() {
  var lock = LockService.getUserLock();
  if (!lock.tryLock(1000)) return;
  try {
    var owner = prop_("GITHUB_OWNER");
    var repo = prop_("GITHUB_REPO");
    var token = prop_("GITHUB_TOKEN");
    if (!owner || !repo || !token) throw new Error("GitHub publishing is not configured.");

    var snapshots = buildSnapshots_();
    // Ignore the timestamp generated on every read.
    var contents = JSON.stringify([owner, repo, snapshots.articles.articles, snapshots.settings]);
    var fingerprint = Utilities.base64Encode(
      Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, contents, Utilities.Charset.UTF_8)
    );
    var properties = props_();
    var previous = JSON.parse(properties.getProperty(SHEET_SYNC_MONITOR_STATE_) || "{}");
    if (previous.fingerprint === fingerprint && !previous.pending) return;

    var api = "https://api.github.com/repos/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repo);
    if (previous.fingerprint === fingerprint) {
      var workflow = UrlFetchApp.fetch(api + "/actions/workflows/sync-sheet.yml", {
        headers: { "Accept": "application/vnd.github+json" },
        muteHttpExceptions: true
      });
      if (workflow.getResponseCode() !== 200) {
        throw new Error("Could not verify the sync workflow (HTTP " + workflow.getResponseCode() + ").");
      }
      var state = JSON.parse(workflow.getContentText()).state;
      if (state === "active") {
        properties.setProperty(SHEET_SYNC_MONITOR_STATE_, JSON.stringify({ fingerprint: fingerprint }));
        return;
      }
    }

    var dispatch = UrlFetchApp.fetch(api + "/dispatches", {
      method: "post",
      contentType: "application/json",
      headers: {
        "Accept": "application/vnd.github+json",
        "Authorization": "Bearer " + token
      },
      payload: JSON.stringify({ event_type: "sheet-updated" }),
      muteHttpExceptions: true
    });
    if (dispatch.getResponseCode() !== 204) {
      throw new Error("Could not request sheet sync recovery (HTTP " + dispatch.getResponseCode() + ").");
    }
    // Check activation on the next poll. A failed recovery can then be retried.
    properties.setProperty(SHEET_SYNC_MONITOR_STATE_, JSON.stringify({
      fingerprint: fingerprint,
      pending: true
    }));
  } finally {
    lock.releaseLock();
  }
}
