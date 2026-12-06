// loader.js - Thin loader for MessengerBot R (Legacy API)
// This file stays on the bot phone and rarely changes.
// It downloads main.js from GitHub, caches it locally, and runs it.
// Sending "!업데이트" from the admin 1:1 chat reloads the latest main.js.

var CONFIG = {
  // Exact name of the 1:1 chat room with the main account, as shown in the bot account's chat list
  adminRoom: "민용규",
  // Raw URL of main.js on GitHub
  mainUrl: "https://raw.githubusercontent.com/pztnakro/plumbing-bot/refs/heads/main/main.js",
  // Local storage paths on the bot phone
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

function response(room, msg, sender, isGroupChat, replier, imageDB, packageName) {
  if (packageName !== "com.kakao.talk") return;

  room = String(room);
  msg = String(msg);

  // Update command is handled here so it still works even if main.js is broken
  if (!isGroupChat && room === CONFIG.adminRoom && msg.trim() === "!업데이트") {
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
    MAIN.onMessage(room, msg, String(sender), isGroupChat, replier);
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

// Initial load on compile
try {
  Log.i("Loaded: " + loadMain());
} catch (e) {
  Log.e("Initial load failed: " + e);
}
