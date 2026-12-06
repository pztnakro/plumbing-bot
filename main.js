// main.js - Plumbing job keyword alert bot (core logic)
// Hosted on GitHub and loaded by loader.js. Must end by returning a module object.
// ES5 only (Rhino engine): no arrow functions, no template literals, no let/const.

var VERSION = "1.2.0";

var ADMIN_ROOM = CTX.adminRoom;
var DATA_PATH = CTX.dataPath;
var DEDUPE_MS = 10 * 60 * 1000;   // Ignore the same post within 10 minutes (covers cross-posting)
var HEARTBEAT_HOUR = 8;           // Daily "alive" message after 08:00 (phone local time)
var MAX_PENDING = 50;
var MAX_RECENT_ROOMS = 15;

// Command label -> data key
var LISTS = { "작업": "jobs", "지역": "regions", "방": "rooms" };

var state = loadData();
var recent = {};        // dedupe cache: normalized message -> timestamp
var pending = [];       // alerts that could not be sent yet (no admin session)
var recentRooms = [];   // room names seen recently (newest first), for !최근방 / !방선택
var debugMode = false;  // when on, every incoming room message is reported to admin
var notifActive = false; // true once the raw notification hook has delivered a group message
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

function rememberRoom(room) {
  var idx = recentRooms.indexOf(room);
  if (idx !== -1) recentRooms.splice(idx, 1);
  recentRooms.unshift(room);
  if (recentRooms.length > MAX_RECENT_ROOMS) recentRooms.pop();
}

// Rooms are split by line break only, because room names often contain commas.
// Jobs and regions are split by comma or line break.
function splitItems(label, raw) {
  var parts = label === "방" ? raw.split(/\n/) : raw.split(/[,\n]/);
  var out = [];
  for (var i = 0; i < parts.length; i++) {
    var p = parts[i].trim();
    if (p) out.push(p);
  }
  return out;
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

// ---------- Room message matching ----------

// isGroupChat is not trusted here; any non-admin room on the watch list is checked
function handleRoom(room, msg, sender, isGroupChat) {
  rememberRoom(room);

  var watched = indexOfNorm(state.rooms, room) !== -1;
  var jobs = watched ? findHits(msg, state.jobs) : [];
  var regions = watched ? findHits(msg, state.regions) : [];

  if (debugMode) {
    sendAdmin(
      "[디버그]\n방: " + room + "\n" +
      "단체방 판정: " + isGroupChat + " / 감시 대상: " + (watched ? "예" : "아니오") + "\n" +
      "작업: " + (jobs.join(", ") || "-") + " / 지역: " + (regions.join(", ") || "-") + "\n" +
      "보낸이: " + sender
    );
  }

  if (!watched || !jobs.length || !regions.length) return;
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

function recentRoomsText() {
  if (!recentRooms.length) return "최근 메시지가 들어온 방이 없습니다.";
  var lines = ["[최근 메시지가 들어온 방]"];
  for (var i = 0; i < recentRooms.length; i++) {
    var mark = indexOfNorm(state.rooms, recentRooms[i]) !== -1 ? " (등록됨)" : "";
    lines.push((i + 1) + ". " + recentRooms[i] + mark);
  }
  lines.push("\n등록: !방선택 번호");
  return lines.join("\n");
}

function helpText() {
  return "[명령어]\n" +
    "!작업추가 누수, 막힘\n" +
    "!작업삭제 누수\n" +
    "!지역추가 풍무동, 사우동\n" +
    "!지역삭제 풍무동\n" +
    "!방추가 단체방이름 (여러 개는 줄바꿈으로 구분)\n" +
    "!방삭제 단체방이름\n" +
    "!최근방  최근 메시지가 들어온 방 목록\n" +
    "!방선택 번호  최근방 목록에서 바로 등록\n" +
    "!디버그 켜기 / !디버그 끄기\n" +
    "!목록  !상태  !업데이트  !도움말";
}

function handleCommand(msg, replier) {
  var text = msg.trim();

  // !<label>추가 / !<label>삭제 <items>
  var m = text.match(/^!(작업|지역|방)(추가|삭제)\s+([\s\S]+)$/);
  if (m) {
    var key = LISTS[m[1]];
    var items = splitItems(m[1], m[3]);
    var done = [];
    for (var i = 0; i < items.length; i++) {
      var idx = indexOfNorm(state[key], items[i]);
      if (m[2] === "추가" && idx === -1) {
        state[key].push(items[i]);
        done.push(items[i]);
      } else if (m[2] === "삭제" && idx !== -1) {
        state[key].splice(idx, 1);
        done.push(items[i]);
      }
    }
    saveData();
    var sep = m[1] === "방" ? "\n" : ", ";
    replier.reply(
      m[1] + " " + m[2] + ": " + (done.join(sep) || "변경 없음") + "\n\n" +
      "현재 " + m[1] + ":\n" + (state[key].join(sep) || "(없음)")
    );
    return;
  }

  // !방선택 <number from !최근방>
  var s = text.match(/^!방선택\s+(\d+)$/);
  if (s) {
    var n = parseInt(s[1], 10) - 1;
    if (n < 0 || n >= recentRooms.length) {
      replier.reply("번호가 올바르지 않습니다. !최근방으로 목록을 먼저 확인하세요.");
      return;
    }
    var room = recentRooms[n];
    if (indexOfNorm(state.rooms, room) === -1) {
      state.rooms.push(room);
      saveData();
      replier.reply("방 추가: " + room);
    } else {
      replier.reply("이미 등록된 방입니다: " + room);
    }
    return;
  }

  if (text === "!목록") {
    replier.reply(listText());
  } else if (text === "!최근방") {
    replier.reply(recentRoomsText());
  } else if (text === "!디버그 켜기") {
    debugMode = true;
    replier.reply("디버그 켜짐: 들어오는 모든 방 메시지를 보고합니다. 테스트 후 꼭 끄세요.");
  } else if (text === "!디버그 끄기") {
    debugMode = false;
    replier.reply("디버그 꺼짐");
  } else if (text === "!상태") {
    replier.reply(
      "[정상 동작 중] v" + VERSION + "\n" +
      "방 " + state.rooms.length + " / 작업 " + state.jobs.length +
      " / 지역 " + state.regions.length + "\n" +
      "미전송 알림: " + pending.length + " / 디버그: " + (debugMode ? "켜짐" : "꺼짐")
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

// ---------- Raw notification parsing ----------

// Read a text extra safely; returns "" when missing
function extraText(extras, key) {
  var v = extras.getCharSequence(key);
  return v == null ? "" : String(v);
}

// Group chat room name comes from conversationTitle (newer KakaoTalk) or subText (older)
function handleNotification(sbn) {
  if (String(sbn.getPackageName()) !== "com.kakao.talk") return;

  var extras = sbn.getNotification().extras;
  var title = extraText(extras, "android.title");
  var text = extraText(extras, "android.text");
  var sub = extraText(extras, "android.subText");
  var conv = extraText(extras, "android.conversationTitle");
  var summary = extraText(extras, "android.summaryText");
  var isGroupConv = extras.getBoolean("android.isGroupConversation", false);

  if (debugMode) {
    sendAdmin(
      "[알림원본]\n" +
      "title: " + title + "\n" +
      "text: " + text + "\n" +
      "subText: " + sub + "\n" +
      "conversationTitle: " + conv + "\n" +
      "summaryText: " + summary + "\n" +
      "isGroupConversation: " + isGroupConv
    );
  }

  var room = conv || sub;
  if (!room || !text) return;          // 1:1 chats are handled by response()
  if (room === ADMIN_ROOM) return;

  notifActive = true;
  handleRoom(room, text, title, true);
}

// ---------- Module ----------

return {
  version: VERSION,

  onMessage: function (room, msg, sender, isGroupChat, replier) {
    Log.i("[" + room + "] group=" + isGroupChat + " sender=" + sender);

    if (room === ADMIN_ROOM) {
      flushPending(replier);
      handleCommand(msg, replier);
      return;
    }
    // Group messages are handled by the notification hook once it is working
    if (!notifActive) handleRoom(room, msg, sender, isGroupChat);
  },

  onNotification: function (sbn) {
    handleNotification(sbn);
  },

  stop: function () {
    if (hbThread) hbThread.interrupt();
  }
};
