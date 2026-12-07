// loader.js - Thin loader for MessengerBot R (Legacy API)
// This file stays on the phone and rarely changes.
// It downloads main.js from GitHub, caches it locally, and runs it.
// Sending "!업데이트" from the admin chat reloads the latest main.js.

var CONFIG = {
  // "solo":  bot runs on the main phone; alerts are phone notifications,
  //          commands are typed in MessengerBot R's debug room
  // "relay": bot runs on a secondary phone; alerts go to the main account's 1:1 chat
  mode: "solo",
  // Relay mode only: exact name of the 1:1 chat room with the main account
  adminRoom: "MAIN_ACCOUNT_NAME",
  // Raw URL of main.js on GitHub
  // Must be the raw URL (raw.githubusercontent.com), not the github.com/.../blob/... page
  mainUrl: "https://raw.githubusercontent.com/pztnakro/plumbing-bot/main/main.js",
  // Local storage paths on the phone
  dataPath: "/sdcard/msgbot/plumbing/data.json",
  cachePath: "/sdcard/msgbot/plumbing/main.cache.js"
};

// Exposed to main.js as a global
var CTX = CONFIG;

var MAIN = null;
var LOAD_NOTE = "";

// Download main.js (cache-busting query to reduce stale responses)
function fetchRemote() {
  var url = CONFIG.mainUrl + "?t=" + Date.now();
  return String(
    org.jsoup.Jsoup.connect(url)
      .ignoreContentType(true)
      .timeout(15000)
      .execute()
      .body()
  );
}

// Build a module from source; throws if the code is broken
function buildModule(code) {
  var mod = new Function(code)();
  if (!mod || typeof mod.onMessage !== "function") {
    throw new Error("main.js did not return a valid module");
  }
  return mod;
}

// Swap in a new module and stop the old one
function activate(mod) {
  if (MAIN && typeof MAIN.stop === "function") {
    try { MAIN.stop(); } catch (e) {}
  }
  MAIN = mod;
}

// Try remote first; fall back to the local cache. Bad remote code never overwrites the cache.
function loadMain() {
  LOAD_NOTE = "";
  try {
    var remoteCode = fetchRemote();
    var remoteMod = buildModule(remoteCode);
    FileStream.write(CONFIG.cachePath, remoteCode);
    activate(remoteMod);
    return "remote v" + remoteMod.version;
  } catch (e) {
    LOAD_NOTE = String(e);
  }

  var cachedCode = FileStream.read(CONFIG.cachePath);
  if (!cachedCode) {
    throw new Error("No main.js available (" + LOAD_NOTE + ")");
  }
  var cachedMod = buildModule(cachedCode);
  activate(cachedMod);
  return "cache v" + cachedMod.version + " (remote failed: " + LOAD_NOTE + ")";
}

// Who may send commands:
// - solo:  MessengerBot R's debug room (anything not coming from KakaoTalk)
// - relay: the main account's 1:1 chat in KakaoTalk
function isAdminMessage(room, isGroupChat, packageName) {
  if (CONFIG.mode === "solo") return packageName !== "com.kakao.talk";
  return packageName === "com.kakao.talk" && !isGroupChat && room === CONFIG.adminRoom;
}

function response(room, msg, sender, isGroupChat, replier, imageDB, packageName) {
  room = String(room);
  msg = String(msg);
  packageName = String(packageName);

  var isAdmin = isAdminMessage(room, isGroupChat, packageName);
  if (!isAdmin && packageName !== "com.kakao.talk") return;
  if (isAdmin) Log.i("Admin command from room=" + room + " package=" + packageName);

  // Update command is handled here so it still works even if main.js is broken
  if (isAdmin && msg.trim() === "!업데이트") {
    try {
      replier.reply("업데이트 완료: " + loadMain());
    } catch (e) {
      replier.reply("업데이트 실패, 기존 버전 유지\n" + e);
    }
    return;
  }

  if (!MAIN) {
    try { loadMain(); } catch (e) { Log.e("Load failed: " + e); return; }
  }

  try {
    MAIN.onMessage(room, msg, String(sender), isGroupChat, replier, isAdmin);
  } catch (e) {
    Log.e("Runtime error: " + e);
  }
}

// Raw notification hook: passes every notification to main.js
// (needed because response() misreads group chats on recent KakaoTalk versions)
function onNotificationPosted(sbn, sm) {
  if (!MAIN || typeof MAIN.onNotification !== "function") return;
  try {
    MAIN.onNotification(sbn);
  } catch (e) {
    Log.e("Notification error: " + e);
  }
}

// Called by MessengerBot R before a recompile: stop the running module cleanly
function onStartCompile() {
  if (MAIN && typeof MAIN.stop === "function") {
    try { MAIN.stop(); } catch (e) {}
  }
}

// Initial load on compile
try {
  Log.i("Loaded: " + loadMain());
} catch (e) {
  Log.e("Initial load failed: " + e);
}
