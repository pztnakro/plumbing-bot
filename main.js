// main.js - Plumbing job keyword alert bot (core logic)
// Hosted on GitHub and loaded by loader.js. Must end by returning a module object.
// ES5 only (Rhino engine): no arrow functions, no template literals, no let/const.

var VERSION = "1.0.0";

var ADMIN_ROOM = CTX.adminRoom;
var DATA_PATH = CTX.dataPath;
var DEDUPE_MS = 10 * 60 * 1000;   // Ignore the same post within 10 minutes (covers cross-posting)
var HEARTBEAT_HOUR = 8;           // Daily "alive" message after 08:00 (phone local time)
var MAX_PENDING = 50;

// Command label -> data key
var LISTS = { "작업": "jobs", "지역": "regions", "방": "rooms" };

var state = loadData();
var recent = {};    // dedupe cache: normalized message -> timestamp
var pending = [];   // alerts that could not be sent yet (no admin session)
var hbThread = null;

// ---------- Storage ----------

function defaultData() {
  return { rooms: [], jobs: [], regions: [], lastHeartbeat: "" };
}

function loadData() {
  var def = defaultData();
  try {
    var raw = FileStream.read(DATA_PATH);
    if (raw) {
      var d = JSON.parse(raw);
      for (var k in def) {
        if (d[k] === undefined) d[k] = def[k];
      }
      return d;
    }
  } catch (e) {
    Log.e("Data load failed: " + e);
  }
  return def;
}

function saveData() {
  FileStream.write(DATA_PATH, JSON.stringify(state, null, 2));
}

// ---------- Helpers ----------

// Remove whitespace and lowercase so "누 수" matches "누수"
function norm(s) {
  return String(s).replace(/\s+/g, "").toLowerCase();
}

function findHits(text, list) {
  var t = norm(text);
  var hits = [];
  for (var i = 0; i < list.length; i++) {
    if (t.indexOf(norm(list[i])) !== -1) hits.push(list[i]);
  }
  return hits;
}

function indexOfNorm(list, item) {
  var n = norm(item);
  for (var i = 0; i < list.length; i++) {
    if (norm(list[i]) === n) return i;
  }
  return -1;
}

function isDuplicate(msg) {
  var now = Date.now();
  for (var k in recent) {
    if (now - recent[k] > DEDUPE_MS) delete recent[k];
  }
  var key = norm(msg);
  if (recent[key]) return true;
  recent[key] = now;
  return false;
}

function today() {
  var d = new Date();
  return d.getFullYear() + "-" + (d.getMonth() + 1) + "-" + d.getDate();
}

// ---------- Sending ----------

// Api.replyRoom only works after the admin room has sent at least one message since the bot started
function sendAdmin(text) {
  var ok = false;
  try { ok = Api.replyRoom(ADMIN_ROOM, text); } catch (e) { ok = false; }
  if (!ok) {
    pending.push(text);
    if (pending.length > MAX_PENDING) pending.shift();
  }
  return ok;
}

function flushPending(replier) {
  if (!pending.length) return;
  replier.reply("[미전송 알림 " + pending.length + "건]");
  while (pending.length) replier.reply(pending.shift());
}

// ---------- Group message matching ----------

function handleGroup(room, msg, sender) {
  if (indexOfNorm(state.rooms, room) === -1) return;

  var jobs = findHits(msg, state.jobs);
  if (!jobs.length) return;

  var regions = findHits(msg, state.regions);
  if (!regions.length) return;

  if (isDuplicate(msg)) return;

  sendAdmin(
    "[매칭] " + room + "\n" +
    "작업: " + jobs.join(", ") + " / 지역: " + regions.join(", ") + "\n" +
    "보낸이: " + sender + "\n" +
    "원문: " + msg
  );
}

// ---------- Admin commands ----------

function listText() {
  return "[감시 방]\n" + (state.rooms.join("\n") || "(없음)") +
    "\n\n[작업]\n" + (state.jobs.join(", ") || "(없음)") +
    "\n\n[지역]\n" + (state.regions.join(", ") || "(없음)");
}

function helpText() {
  return "[명령어]\n" +
    "!작업추가 누수, 막힘\n" +
    "!작업삭제 누수\n" +
    "!지역추가 풍무동, 사우동\n" +
    "!지역삭제 풍무동\n" +
    "!방추가 단체방이름\n" +
    "!방삭제 단체방이름\n" +
    "!목록  !상태  !업데이트  !도움말\n" +
    "(쉼표로 여러 개 한 번에 가능)";
}

function handleCommand(msg, replier) {
  var text = msg.trim();

  // !<label>추가 / !<label>삭제 <items>
  var m = text.match(/^!(작업|지역|방)(추가|삭제)\s+(.+)$/);
  if (m) {
    var key = LISTS[m[1]];
    var items = m[3].split(",");
    var done = [];
    for (var i = 0; i < items.length; i++) {
      var item = items[i].trim();
      if (!item) continue;
      var idx = indexOfNorm(state[key], item);
      if (m[2] === "추가" && idx === -1) {
        state[key].push(item);
        done.push(item);
      } else if (m[2] === "삭제" && idx !== -1) {
        state[key].splice(idx, 1);
        done.push(item);
      }
    }
    saveData();
    replier.reply(
      m[1] + " " + m[2] + ": " + (done.join(", ") || "변경 없음") + "\n" +
      "현재 " + m[1] + ": " + (state[key].join(", ") || "(없음)")
    );
    return;
  }

  if (text === "!목록") {
    replier.reply(listText());
  } else if (text === "!상태") {
    replier.reply(
      "[정상 동작 중] v" + VERSION + "\n" +
      "방 " + state.rooms.length + " / 작업 " + state.jobs.length +
      " / 지역 " + state.regions.length + "\n" +
      "미전송 알림: " + pending.length
    );
  } else if (text === "!도움말") {
    replier.reply(helpText());
  }
}

// ---------- Daily heartbeat ----------

function startHeartbeat() {
  hbThread = new java.lang.Thread(new java.lang.Runnable({
    run: function () {
      try {
        while (!java.lang.Thread.currentThread().isInterrupted()) {
          var d = today();
          if (new Date().getHours() >= HEARTBEAT_HOUR && state.lastHeartbeat !== d) {
            state.lastHeartbeat = d;
            saveData();
            sendAdmin("[정상 동작 중] v" + VERSION + " / 방 " + state.rooms.length +
              ", 작업 " + state.jobs.length + ", 지역 " + state.regions.length);
          }
          java.lang.Thread.sleep(60 * 1000);
        }
      } catch (e) {
        // Interrupted on reload; exit quietly
      }
    }
  }));
  hbThread.start();
}

startHeartbeat();

// ---------- Module ----------

return {
  version: VERSION,

  onMessage: function (room, msg, sender, isGroupChat, replier) {
    if (!isGroupChat && room === ADMIN_ROOM) {
      flushPending(replier);
      handleCommand(msg, replier);
      return;
    }
    if (isGroupChat) handleGroup(room, msg, sender);
  },

  stop: function () {
    if (hbThread) hbThread.interrupt();
  }
};
