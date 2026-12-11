// main.js - Plumbing job keyword alert bot (core logic)
// Hosted on GitHub and loaded by loader.js. Must end by returning a module object.
// ES5 only (Rhino engine): no arrow functions, no template literals, no let/const.
//
// Message flow:
// - Group chat messages arrive via loader's onNotificationPosted -> handleNotification()
//   (response() misreads group chats on recent KakaoTalk versions).
// - Admin 1:1 commands arrive via loader's response() -> onMessage().

var VERSION = "2.0.5";

// Mode (set in loader CONFIG):
// - "relay": bot runs on a secondary phone/account and reports to the main account's 1:1 chat
// - "solo":  bot runs on the main phone itself; alerts are phone notifications,
//            commands are typed in MessengerBot R's debug room
var MODE = CTX.mode === "solo" ? "solo" : "relay";
var SOLO = MODE === "solo";

var ADMIN_ROOM = CTX.adminRoom;
var DATA_PATH = CTX.dataPath;

var DEDUPE_MS = 10 * 60 * 1000;   // Ignore the same post within 10 minutes (covers cross-posting)
var HEARTBEAT_HOUR = 8;           // Daily "alive" message after 08:00 (phone local time)
var MAX_PENDING = 50;
var MAX_RECENT_ROOMS = 15;
var RATE_WINDOW_MS = 60 * 1000;   // Loop guard: at most RATE_MAX sends per window
var RATE_MAX = 15;

// Auto reply
var REPLY_TEXT = "네";
var REPLY_MAX_PER_HOUR = 3;
var REPLY_MAX_AGE_MS = 3 * 60 * 1000;   // only auto reply to posts newer than 3 minutes
var SEEN_MS = 60 * 60 * 1000;           // per-message processing memory
var DEFAULT_RECRUIT = ["구함", "구합니다", "구해요", "구해봅니다", "하실분", "가능하신분", "급구"];

// Android notification flags
var FLAG_ONGOING_EVENT = 2;
var FLAG_GROUP_SUMMARY = 512;

// Extras that may hold the group room name (display only, never used as the room key).
// subText/summaryText are excluded: they can hold message counts and change per message.
var ROOM_NAME_KEYS = [
  "android.conversationTitle",
  "android.hiddenConversationTitle"
];

// Command label -> data key
var LISTS = {
  "작업": "jobs", "지역": "regions", "방": "rooms", "구인": "recruit",
  "광역작업": "wideJobs", "광역지역": "wideRegions"
};

var state = loadData();
var recent = {};         // cross-room dedupe: normalized message -> { t, room, replied }
var debugSeen = {};      // debug dedupe: room key + message -> timestamp
var pending = [];        // messages waiting to be sent to admin
var sentTimes = [];      // timestamps of recent admin sends (loop guard)
var recentRooms = [];    // [{ key, label, sample }] newest first
var debugMode = false;
var replyTimes = [];     // timestamps of recent auto replies (hourly limit)
var seenMsgs = {};       // room|time|text -> timestamp, so repeated updates are not reprocessed
var analyzeOnce = false;
var notifActive = false; // true once the notification hook delivers KakaoTalk messages
var hbThread = null;

// ---------- Storage ----------

function defaultData() {
  return {
    rooms: [], roomNames: {}, jobs: [], regions: [],
    wideJobs: [],       // jobs that also match wideRegions
    wideRegions: [],    // extra regions used only for wideJobs
    recruit: DEFAULT_RECRUIT.slice(),
    monitoring: true,   // master switch for alerts and auto replies
    autoReply: false,   // off by default for safety
    lastHeartbeat: ""
  };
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

// Returns true if key was seen within windowMs; otherwise records it
function seenRecently(cache, key, windowMs) {
  var now = Date.now();
  for (var k in cache) {
    if (now - cache[k] > windowMs) delete cache[k];
  }
  if (cache[key]) return true;
  cache[key] = now;
  return false;
}

function today() {
  var d = new Date();
  return d.getFullYear() + "-" + (d.getMonth() + 1) + "-" + d.getDate();
}

function shorten(s, max) {
  s = String(s).replace(/\s+/g, " ");
  return s.length > max ? s.substring(0, max) + "..." : s;
}

// Display name for a room key: user alias > resolved label > raw key
function roomDisplay(key, label) {
  return state.roomNames[key] || label || key;
}

function rememberRoom(key, label, sample) {
  for (var i = 0; i < recentRooms.length; i++) {
    if (recentRooms[i].key === key) {
      recentRooms.splice(i, 1);
      break;
    }
  }
  recentRooms.unshift({ key: key, label: label, sample: sample });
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

function queuePending(text) {
  pending.push(text);
  if (pending.length > MAX_PENDING) pending.shift();
}

// ---------- Phone notifications (solo mode) ----------

var CH_ALERT = "plumbing_alert";    // match alerts: sound + vibration
var CH_STATUS = "plumbing_status";  // status/debug messages: silent
var localNotifId = 1000;

function ensureChannels(nm) {
  if (android.os.Build.VERSION.SDK_INT < 26) return;
  var NM = android.app.NotificationManager;
  var a = new android.app.NotificationChannel(CH_ALERT, "작업 매칭 알림", NM.IMPORTANCE_HIGH);
  a.enableVibration(true);
  nm.createNotificationChannel(a);
  nm.createNotificationChannel(new android.app.NotificationChannel(CH_STATUS, "봇 상태 알림", NM.IMPORTANCE_LOW));
}

// Fallback tap action: open KakaoTalk itself
function kakaoLaunchIntent(ctx) {
  var i = ctx.getPackageManager().getLaunchIntentForPackage("com.kakao.talk");
  if (i == null) return null;
  return android.app.PendingIntent.getActivity(ctx, 0, i, 67108864); // FLAG_IMMUTABLE
}

// Post a notification on this phone. Tapping it opens the chat room when the original
// KakaoTalk notification is given (its own "open chat" intent is reused).
function postLocal(text, sbn, alert) {
  var ctx = getContext();
  var nm = ctx.getSystemService(android.content.Context.NOTIFICATION_SERVICE);
  ensureChannels(nm);

  var nl = text.indexOf("\n");
  var title = nl === -1 ? text : text.substring(0, nl);
  var body = nl === -1 ? "" : text.substring(nl + 1);

  var b = android.os.Build.VERSION.SDK_INT >= 26
    ? new android.app.Notification.Builder(ctx, alert ? CH_ALERT : CH_STATUS)
    : new android.app.Notification.Builder(ctx);
  b.setSmallIcon(android.R.drawable.ic_dialog_info)
    .setContentTitle(title)
    .setContentText(body)
    .setStyle(new android.app.Notification.BigTextStyle().bigText(body))
    .setAutoCancel(true);

  var tap = null;
  if (sbn) { try { tap = sbn.getNotification().contentIntent; } catch (e) {} }
  if (tap == null) { try { tap = kakaoLaunchIntent(ctx); } catch (e) {} }
  if (tap != null) b.setContentIntent(tap);

  nm.notify(localNotifId++, b.build());
  if (localNotifId > 1999) localNotifId = 1000;
  return true;
}

// Relay: send to the main account's 1:1 chat. Solo: show a phone notification.
// Api.replyRoom needs the admin room to have sent a message since the bot started.
// Rate limited so a notification feedback loop can never flood.
function sendAdmin(text, sbn, alert) {
  var now = Date.now();
  while (sentTimes.length && now - sentTimes[0] > RATE_WINDOW_MS) sentTimes.shift();
  if (sentTimes.length >= RATE_MAX) {
    queuePending(text);
    return false;
  }

  var ok = false;
  if (SOLO) {
    try { ok = postLocal(text, sbn, alert === true); } catch (e) { Log.e("Notify failed: " + e); ok = false; }
  } else {
    try { ok = Api.replyRoom(ADMIN_ROOM, text); } catch (e) { ok = false; }
  }
  if (ok) {
    sentTimes.push(now);
  } else {
    queuePending(text);
  }
  return ok;
}

function flushPending(replier) {
  if (!pending.length) return;
  replier.reply("[미전송 알림 " + pending.length + "건]");
  while (pending.length) replier.reply(pending.shift());
}

// ---------- Room message matching ----------

// ---------- Auto reply ----------

function getContext() {
  try { return Api.getContext(); } catch (e) {}
  return App.getContext();
}

// Reply into the same chat through the notification's own reply action (RemoteInput).
// Targets exactly the room the notification came from; no room name needed.
function replyViaNotification(sbn, text) {
  var n = sbn.getNotification();
  var lists = [n.actions];
  try {
    lists.push(new android.app.Notification.WearableExtender(n).getActions().toArray());
  } catch (e) {}

  for (var l = 0; l < lists.length; l++) {
    var actions = lists[l];
    if (actions == null) continue;
    for (var i = 0; i < actions.length; i++) {
      var act = actions[i];
      var inputs = act.getRemoteInputs();
      if (inputs == null || inputs.length === 0) continue;

      var intent = new android.content.Intent();
      var bundle = new android.os.Bundle();
      for (var j = 0; j < inputs.length; j++) {
        bundle.putCharSequence(inputs[j].getResultKey(), text);
      }
      android.app.RemoteInput.addResultsToIntent(inputs, intent, bundle);
      act.actionIntent.send(getContext(), 0, intent);
      return true;
    }
  }
  return false;
}

// Returns "" when replied, otherwise the reason it was skipped or failed
// Time limit phrases such as "30분", "1시간", "한시간", "5분 안에".
// Single-digit "N분" alone is not treated as time, since "2분 구합니다" usually means 2 people.
var TIME_PATTERNS = [
  /\d+\s*시간/,
  /(한|두|세|네|반)\s*시간/,
  /\d{2,}\s*분/,
  /\d\s*분\s*(안|내|이내|거리|뒤|후)/,
  /(십|이십|삼십|사십|오십)\s*분/
];

function hasTimeLimit(msg) {
  var t = String(msg);
  for (var i = 0; i < TIME_PATTERNS.length; i++) {
    if (TIME_PATTERNS[i].test(t)) return true;
  }
  return false;
}

function tryAutoReply(sbn, msg, msgTime, isWide) {
  if (!state.autoReply) return "off";
  if (!sbn) return "no_notification";
  if (state.recruit.length && !findHits(msg, state.recruit).length) return "no_recruit";
  // Never answer old posts (e.g. unread messages found right after the bot starts)
  if (msgTime && Date.now() - msgTime > REPLY_MAX_AGE_MS) return "too_old";
  // Posts with a time limit (e.g. "30분 안에") are left to the user for both normal and wide jobs
  if (hasTimeLimit(msg)) return "time_limit";

  var now = Date.now();
  while (replyTimes.length && now - replyTimes[0] > 60 * 60 * 1000) replyTimes.shift();
  if (replyTimes.length >= REPLY_MAX_PER_HOUR) return "limit";

  try {
    if (!replyViaNotification(sbn, REPLY_TEXT)) return "no_action";
  } catch (e) {
    Log.e("Auto reply failed: " + e);
    return "error";
  }
  replyTimes.push(now);
  return "";
}

var SKIP_NOTE = {
  "no_recruit": "구인 표현 없음, 자동답장 안 함",
  "limit": "시간당 자동답장 한도(" + REPLY_MAX_PER_HOUR + "건) 초과",
  "too_old": "올라온 지 오래된 글이라 자동답장 안 함",
  "time_limit": "시간 조건이 있어 자동답장 안 함",
  "no_notification": "알림 정보 없음",
  "no_action": "카톡 알림에 답장 기능 없음",
  "error": "전송 오류"
};

// ---------- Cross-room duplicate detection ----------

// Returns { room, replied } for a matching post seen within DEDUPE_MS, else null
function findDuplicate(msg) {
  var now = Date.now();
  for (var k in recent) {
    if (now - recent[k].t > DEDUPE_MS) delete recent[k];
  }
  return recent[norm(msg)] || null;
}

function rememberPost(msg, roomName, replied) {
  recent[norm(msg)] = { t: Date.now(), room: roomName, replied: replied };
}

// ---------- Matching rules ----------

// Merge two keyword hit lists without duplicates
function mergeHits(a, b) {
  var out = a.slice();
  for (var i = 0; i < b.length; i++) {
    if (indexOfNorm(out, b[i]) === -1) out.push(b[i]);
  }
  return out;
}

// Normal jobs match base regions only.
// Wide jobs match base regions plus wide regions.
// Returns { matched, wide, jobs, regions }; wide is true when only the wide rule matched.
function matchPost(msg) {
  var jobs = findHits(msg, state.jobs);
  var regions = findHits(msg, state.regions);
  var wideJobs = findHits(msg, state.wideJobs);
  var wideRegions = findHits(msg, state.wideRegions);

  var normal = jobs.length > 0 && regions.length > 0;
  var wide = wideJobs.length > 0 && (regions.length > 0 || wideRegions.length > 0);

  if (normal) {
    return { matched: true, wide: false, jobs: mergeHits(jobs, wideJobs), regions: regions };
  }
  if (wide) {
    return { matched: true, wide: true, jobs: wideJobs, regions: mergeHits(regions, wideRegions) };
  }
  return {
    matched: false, wide: false,
    jobs: mergeHits(jobs, wideJobs),
    regions: mergeHits(regions, wideRegions)
  };
}

function handleRoom(key, label, msg, sender, sbn, msgTime) {
  rememberRoom(key, label, sender + ": " + shorten(msg, 25));

  var name = roomDisplay(key, label);
  var watched = indexOfNorm(state.rooms, key) !== -1 ||
    (label !== "" && indexOfNorm(state.rooms, label) !== -1);
  var mt = matchPost(msg);
  var jobs = mt.jobs;
  var regions = mt.regions;

  if (debugMode && !seenRecently(debugSeen, key + "|" + norm(msg), DEDUPE_MS)) {
    sendAdmin(
      "[디버그]\n방: " + name + (name !== key ? " (" + key + ")" : "") + "\n" +
      "감시 대상: " + (watched ? "예" : "아니오") + "\n" +
      "작업: " + (jobs.join(", ") || "-") + " / 지역: " + (regions.join(", ") || "-") + "\n" +
      "매칭: " + (mt.matched ? (mt.wide ? "예 (광역)" : "예") : "아니오") + "\n" +
      "보낸이: " + sender
    );
  }

  if (!state.monitoring) return;
  if (!watched || !mt.matched) return;
  if (mt.wide) name += " (광역)";

  // Same post in another room (or reposted) within DEDUPE_MS: never reply again.
  // Keyed by text only, because the same person often uses a different
  // nickname in each open chat room.
  var first = findDuplicate(msg);
  if (first) {
    sendAdmin(
      "[중복 글] " + name + "\n" +
      "(" + first.room + "에 먼저 올라온 같은 글, 답장 안 함" +
      (first.replied ? " / 먼저 올라온 방에는 답장함" : "") + ")\n" +
      "보낸이: " + sender + "\n" +
      "원문: " + msg,
      sbn, false
    );
    return;
  }

  var result = tryAutoReply(sbn, msg, msgTime, mt.wide);
  rememberPost(msg, name, result === "");
  var header;
  if (result === "") {
    header = "[자동답장 완료] " + name + "\n(" + (SOLO ? "내 계정으로" : "부계정이") +
      " \"" + REPLY_TEXT + "\" 전송)";
  } else if (result === "off") {
    header = "[매칭] " + name;
  } else if (result === "no_action" || result === "error" || result === "no_notification") {
    header = "[자동답장 실패] " + name + "\n(" + SKIP_NOTE[result] + ", 직접 답장해주세요)";
  } else {
    header = "[매칭] " + name + "\n(" + SKIP_NOTE[result] + ")";
  }

  sendAdmin(
    header + "\n" +
    "작업: " + jobs.join(", ") + " / 지역: " + regions.join(", ") + "\n" +
    "보낸이: " + sender + "\n" +
    "원문: " + msg,
    sbn, true
  );
}

// ---------- Notification parsing ----------

function extraText(extras, key) {
  var v = extras.getCharSequence(key);
  return v == null ? "" : String(v);
}

// Room key is always KakaoTalk's internal chat id, which is stable per room.
// The room name (if KakaoTalk provides one) is only used as a display label.
function resolveRoom(sbn, n, extras) {
  var id = "";
  try {
    var sid = n.getShortcutId();
    if (sid != null) id = String(sid);
  } catch (e) {}
  if (!id && sbn.getTag() != null) {
    // Tag format: <accountId>_<chatId>
    var tag = String(sbn.getTag());
    id = tag.indexOf("_") !== -1 ? tag.substring(tag.lastIndexOf("_") + 1) : tag;
  }
  if (!id) id = String(sbn.getId());

  var label = "";
  for (var i = 0; i < ROOM_NAME_KEYS.length; i++) {
    var v = extraText(extras, ROOM_NAME_KEYS[i]).trim();
    if (v && v !== "null") { label = v; break; }
  }
  return { key: "#" + id, label: label };
}

// Convert user input to a room key. Accepts "#123", "123", a full !최근방 line,
// or a name/alias shown in !최근방. Returns { key, known } or null.
function resolveRoomInput(input) {
  var t = String(input).replace("(이름 확인 불가)", "").replace("(등록됨)", "").trim();
  var idMatch = t.match(/#?(\d{6,})/);
  var key = idMatch ? "#" + idMatch[1] : "";

  for (var i = 0; i < recentRooms.length; i++) {
    var r = recentRooms[i];
    if (key && r.key === key) return { key: key, known: true };
    if (!key && (norm(r.label) === norm(t) || norm(state.roomNames[r.key] || "") === norm(t))) {
      return { key: r.key, known: true };
    }
  }
  if (key) return { key: key, known: false };
  return null;
}

// One-off dump of the full notification, used to locate the room name
function dumpNotification(sbn, n, extras) {
  var lines = ["[알림분석]"];
  lines.push("tag: " + sbn.getTag());
  lines.push("id: " + sbn.getId());
  lines.push("groupKey: " + sbn.getGroupKey());
  try { lines.push("shortcutId: " + n.getShortcutId()); } catch (e) {}
  try { lines.push("channelId: " + n.getChannelId()); } catch (e) {}
  lines.push("group: " + n.getGroup());

  var it = extras.keySet().iterator();
  while (it.hasNext()) {
    var k = String(it.next());
    var v;
    try { v = extras.get(k); } catch (e) { v = "?"; }
    lines.push(k + ": " + shorten(v, 80));
  }
  return lines.join("\n");
}

// Read every message held in a MessagingStyle notification.
// Busy rooms can bundle several new messages into one notification update,
// so reading only android.text would miss all but the last one.
// Returns [{ text, sender, time }]; self messages (no sender) are skipped.
function readMessages(extras, fallbackText, fallbackSender) {
  var out = [];
  var arr = null;
  try { arr = extras.getParcelableArray("android.messages"); } catch (e) {}
  if (arr != null) {
    for (var i = 0; i < arr.length; i++) {
      var b = arr[i];
      if (b == null) continue;
      var t = b.getCharSequence("text");
      if (t == null) continue;
      var s = "";
      var sv = b.getCharSequence("sender");
      if (sv != null) {
        s = String(sv);
      } else {
        try {
          var p = b.getParcelable("sender_person");
          if (p != null && p.getName() != null) s = String(p.getName());
        } catch (e) {}
      }
      if (!s) continue;   // message sent by this account (e.g. our own "네")
      out.push({ text: String(t), sender: s, time: Number(b.getLong("time")) || 0 });
    }
  }
  if (!out.length && fallbackText) {
    out.push({ text: fallbackText, sender: fallbackSender, time: 0 });
  }
  return out;
}

function handleNotification(sbn) {
  if (String(sbn.getPackageName()) !== "com.kakao.talk") return;

  var n = sbn.getNotification();
  // Summary and ongoing notifications carry no message; they caused the v1.2.0 flood
  if ((n.flags & FLAG_GROUP_SUMMARY) !== 0 || (n.flags & FLAG_ONGOING_EVENT) !== 0) return;

  var extras = n.extras;
  if (extras == null) return;

  var title = extraText(extras, "android.title").trim();
  var text = extraText(extras, "android.text");
  var bigText = extraText(extras, "android.bigText");
  if (bigText.length > text.length) text = bigText;   // full text for long posts
  if (!title || !text.trim()) return;                 // empty or system notification

  notifActive = true;

  // 1:1 chats (including admin commands) are handled by response()
  if (!extras.getBoolean("android.isGroupConversation", false)) return;

  if (analyzeOnce) {
    analyzeOnce = false;
    sendAdmin(dumpNotification(sbn, n, extras));
  }

  var room = resolveRoom(sbn, n, extras);
  var msgs = readMessages(extras, text, title);
  for (var i = 0; i < msgs.length; i++) {
    var m = msgs[i];
    // Skip messages older than the memory window; otherwise a quiet room's old
    // message could be alerted again after its seen record expires
    if (m.time && Date.now() - m.time > SEEN_MS) continue;
    // Each message is processed once, even though updates repeat earlier messages
    if (seenRecently(seenMsgs, room.key + "|" + m.time + "|" + norm(m.text), SEEN_MS)) continue;
    handleRoom(room.key, room.label, m.text, m.sender, sbn, m.time);
  }
}

// ---------- Admin commands ----------

function listText() {
  var rooms = [];
  for (var i = 0; i < state.rooms.length; i++) {
    var k = state.rooms[i];
    var alias = state.roomNames[k];
    rooms.push(alias ? alias + " (" + k + ")" : k);
  }
  return "[감시 방]\n" + (rooms.join("\n") || "(없음)") +
    "\n\n[작업]\n" + (state.jobs.join(", ") || "(없음)") +
    "\n\n[지역]\n" + (state.regions.join(", ") || "(없음)") +
    "\n\n[광역 작업] (기본 지역 + 광역 지역에서 매칭)\n" + (state.wideJobs.join(", ") || "(없음)") +
    "\n\n[광역 지역] (광역 작업에만 적용)\n" + (state.wideRegions.join(", ") || "(없음)") +
    "\n\n[구인 표현] (자동답장 조건)\n" + (state.recruit.join(", ") || "(없음: 작업+지역만 맞으면 답장)");
}

function recentRoomsText() {
  if (!recentRooms.length) return "최근 메시지가 들어온 단체방이 없습니다.";
  var lines = ["[최근 메시지가 들어온 단체방]"];
  for (var i = 0; i < recentRooms.length; i++) {
    var r = recentRooms[i];
    var mark = indexOfNorm(state.rooms, r.key) !== -1 ? " (등록됨)" : "";
    var name = state.roomNames[r.key] || r.label || "(이름 확인 불가)";
    lines.push((i + 1) + ". " + name + " " + r.key + mark);
    lines.push("   최근: " + r.sample);
  }
  lines.push("\n등록: !방추가 번호 (예: !방추가 1, 2)");
  lines.push("이름 지정: !방추가 번호 이름 (예: !방추가 1 김포배관방)");
  return lines.join("\n");
}

function helpText() {
  return "[명령어]\n" +
    "!작업추가 누수, 막힘\n" +
    "!작업삭제 누수\n" +
    "!지역추가 풍무동, 사우동\n" +
    "!지역삭제 풍무동\n" +
    "!최근방  최근 메시지가 들어온 단체방\n" +
    "!방추가 1, 2  최근방 번호로 등록\n" +
    "!방추가 1 이름  이름 지정 또는 변경\n" +
    "!방추가 #방ID  ID로 등록\n" +
    "!방삭제 별칭 또는 #방ID\n" +
    "!방전체삭제\n" +
    "!모니터링 켜기 / !모니터링 끄기\n" +
    "!자동답장 켜기 / !자동답장 끄기\n" +
    "!구인추가 구함, 하실분\n" +
    "!구인삭제 구함\n" +
    "!광역작업추가 보일러  넓은 지역까지 받을 작업\n" +
    "!광역작업삭제 보일러\n" +
    "!광역지역추가 인천, 서울  광역 작업에만 쓰는 지역\n" +
    "!광역지역삭제 인천\n" +
    "!디버그 켜기 / !디버그 끄기\n" +
    "!알림분석  다음 단체방 알림 원본 1회 보기\n" +
    "!목록  !상태  !업데이트  !도움말";
}

// Label KakaoTalk provided for a recently seen room ("" if none)
function recentLabel(key) {
  for (var i = 0; i < recentRooms.length; i++) {
    if (recentRooms[i].key === key) return recentRooms[i].label || "";
  }
  return "";
}

// Register a room and set its name.
// Name priority: custom name > existing name > KakaoTalk label > auto name from the chat id.
function registerRoom(key, label, customName) {
  var isNew = indexOfNorm(state.rooms, key) === -1;
  if (isNew) state.rooms.push(key);

  var oldName = state.roomNames[key] || "";
  var name = customName || oldName || label || ("단체방" + key.slice(-4));
  state.roomNames[key] = name;

  if (isNew) return "추가: " + name + " (" + key + ")";
  if (customName && customName !== oldName) return "이름 변경: " + oldName + " -> " + name;
  return "이미 등록됨: " + name;
}

// Register by the number shown in !최근방
function registerByNumber(num, customName) {
  var idx = num - 1;
  if (isNaN(idx) || idx < 0 || idx >= recentRooms.length) {
    return "실패: " + num + "번 없음 (!최근방으로 번호를 다시 확인하세요)";
  }
  var r = recentRooms[idx];
  return registerRoom(r.key, r.label, customName);
}

// Remove a room by key, alias, or resolved name
function removeRoom(nameOrKey) {
  var idx = indexOfNorm(state.rooms, nameOrKey);
  if (idx === -1) {
    var idMatch = String(nameOrKey).match(/#?(\d{6,})/);
    if (idMatch) idx = indexOfNorm(state.rooms, "#" + idMatch[1]);
  }
  if (idx === -1) {
    for (var k in state.roomNames) {
      if (norm(state.roomNames[k]) === norm(nameOrKey)) {
        idx = indexOfNorm(state.rooms, k);
        break;
      }
    }
  }
  if (idx === -1) return false;
  delete state.roomNames[state.rooms[idx]];
  state.rooms.splice(idx, 1);
  return true;
}

function handleCommand(msg, replier) {
  var text = msg.trim();

  // !방추가 accepts:
  //   "1" / "1, 2, 3"   -> numbers from !최근방 (name saved automatically)
  //   "1 김포배관방"      -> number with a custom name (also renames a registered room)
  //   "#487021986443063" -> chat id, one per line
  var ra = text.match(/^!방추가\s+([\s\S]+)$/);
  if (ra) {
    var arg = ra[1].trim();
    var out = [];

    if (/^[\d\s,]+$/.test(arg) && !/\d{3,}/.test(arg)) {
      var nums = arg.split(/[\s,]+/);
      for (var a = 0; a < nums.length; a++) {
        if (nums[a]) out.push(registerByNumber(parseInt(nums[a], 10), ""));
      }
    } else if (/^\d{1,2}\s+\S/.test(arg) && arg.indexOf("\n") === -1) {
      var na = arg.match(/^(\d{1,2})\s+([\s\S]+)$/);
      out.push(registerByNumber(parseInt(na[1], 10), na[2].trim()));
    } else {
      var lines = splitItems("방", arg);
      for (var b = 0; b < lines.length; b++) {
        var res = resolveRoomInput(lines[b]);
        if (!res) {
          out.push("실패: " + lines[b] + " (!최근방 번호나 #방ID로 입력하세요)");
        } else {
          out.push(registerRoom(res.key, recentLabel(res.key), "") +
            (res.known ? "" : " (최근 메시지 없음, ID 확인 필요)"));
        }
      }
    }
    saveData();
    replier.reply(out.join("\n") + "\n\n" + listText());
    return;
  }

  if (text === "!방전체삭제") {
    var cnt = state.rooms.length;
    state.rooms = [];
    state.roomNames = {};
    saveData();
    replier.reply("감시 방 " + cnt + "개 모두 삭제했습니다.\n작업/지역 키워드는 유지됩니다.");
    return;
  }

  // !<label>추가 / !<label>삭제 <items>
  var m = text.match(/^!(광역작업|광역지역|작업|지역|방|구인)(추가|삭제)\s+([\s\S]+)$/);
  if (m) {
    var key = LISTS[m[1]];
    var items = splitItems(m[1], m[3]);
    var done = [];
    for (var i = 0; i < items.length; i++) {
      if (m[2] === "추가") {
        if (indexOfNorm(state[key], items[i]) === -1) {
          state[key].push(items[i]);
          done.push(items[i]);
        }
      } else if (key === "rooms") {
        if (removeRoom(items[i])) done.push(items[i]);
      } else {
        var idx = indexOfNorm(state[key], items[i]);
        if (idx !== -1) {
          state[key].splice(idx, 1);
          done.push(items[i]);
        }
      }
    }
    saveData();
    if (key === "rooms") {
      replier.reply("방 " + m[2] + ": " + (done.join("\n") || "변경 없음") + "\n\n" + listText());
    } else {
      replier.reply(
        m[1] + " " + m[2] + ": " + (done.join(", ") || "변경 없음") + "\n" +
        "현재 " + m[1] + ": " + (state[key].join(", ") || "(없음)")
      );
    }
    return;
  }

  // !방선택 <number> [name]: kept for compatibility, same as !방추가 <number> [name]
  var s = text.match(/^!방선택\s+(\d+)(?:\s+([\s\S]+))?$/);
  if (s) {
    var msgOut = registerByNumber(parseInt(s[1], 10), s[2] ? s[2].trim() : "");
    saveData();
    replier.reply(msgOut + "\n\n" + listText());
    return;
  }

  if (text === "!목록") {
    replier.reply(listText());
  } else if (text === "!최근방") {
    replier.reply(recentRoomsText());
  } else if (text === "!디버그 켜기") {
    debugMode = true;
    replier.reply("디버그 켜짐: 단체방 메시지마다 1회씩 보고합니다. 테스트 후 꼭 끄세요.");
  } else if (text === "!디버그 끄기") {
    debugMode = false;
    replier.reply("디버그 꺼짐");
  } else if (text === "!모니터링 켜기" || text === "!모니터링 끄기") {
    state.monitoring = text === "!모니터링 켜기";
    saveData();
    replier.reply(state.monitoring
      ? "모니터링 켜짐: 매칭 알림을 보냅니다."
      : "모니터링 꺼짐: 매칭 알림과 자동답장을 모두 멈춥니다.");
  } else if (text === "!자동답장 켜기" || text === "!자동답장 끄기") {
    state.autoReply = text === "!자동답장 켜기";
    saveData();
    replier.reply(state.autoReply
      ? "자동답장 켜짐: 작업+지역+구인 표현이 맞으면 \"" + REPLY_TEXT + "\"라고 답장합니다. (시간당 최대 " +
        REPLY_MAX_PER_HOUR + "건)" + (state.monitoring ? "" : "\n※ 모니터링이 꺼져 있어 동작하지 않습니다.")
      : "자동답장 꺼짐: 매칭 알림만 보냅니다.");
  } else if (text === "!알림분석") {
    analyzeOnce = true;
    replier.reply("다음 단체방 메시지 1건의 알림 원본을 보고합니다.");
  } else if (text === "!상태") {
    replier.reply(
      "[정상 동작 중] v" + VERSION + "\n" +
      "방 " + state.rooms.length + " / 작업 " + state.jobs.length +
      " / 지역 " + state.regions.length + "\n" +
      "모니터링: " + (state.monitoring ? "켜짐" : "꺼짐") +
      " / 자동답장: " + (state.autoReply ? "켜짐" : "꺼짐") +
      " (최근 1시간 " + replyTimes.length + "/" + REPLY_MAX_PER_HOUR + "건)\n" +
      "알림 수신: " + (notifActive ? "정상" : "대기 중") + "\n" +
      "미전송 알림: " + pending.length + " / 디버그: " + (debugMode ? "켜짐" : "꺼짐")
    );
  } else if (text === "!도움말") {
    replier.reply(helpText());
  }
}

// ---------- Daily heartbeat ----------

// Only the newest loaded instance may run the heartbeat. A recompile can leave an old
// thread alive with stale data; without this check it could overwrite newer settings.
var GEN_KEY = "plumbingBot.generation";
var GEN = String(Date.now()) + "-" + Math.random();
java.lang.System.setProperty(GEN_KEY, GEN);

function isCurrentInstance() {
  return String(java.lang.System.getProperty(GEN_KEY)) === GEN;
}

function startHeartbeat() {
  hbThread = new java.lang.Thread(new java.lang.Runnable({
    run: function () {
      try {
        while (!java.lang.Thread.currentThread().isInterrupted() && isCurrentInstance()) {
          var d = today();
          if (new Date().getHours() >= HEARTBEAT_HOUR && state.lastHeartbeat !== d) {
            state.lastHeartbeat = d;
            saveData();
            sendAdmin("[정상 동작 중] v" + VERSION + " / 모니터링 " + (state.monitoring ? "켜짐" : "꺼짐") +
              " / 자동답장 " + (state.autoReply ? "켜짐" : "꺼짐") + "\n방 " + state.rooms.length +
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

  // isAdmin is passed by the loader in solo mode (debug room). Relay mode uses ADMIN_ROOM.
  onMessage: function (room, msg, sender, isGroupChat, replier, isAdmin) {
    if (SOLO ? isAdmin === true : room === ADMIN_ROOM) {
      flushPending(replier);
      handleCommand(msg, replier);
      return;
    }
    // Fallback only if the notification hook is not delivering messages
    if (!notifActive && isGroupChat) handleRoom(room, room, msg, sender);
  },

  onNotification: function (sbn) {
    handleNotification(sbn);
  },

  stop: function () {
    if (hbThread) hbThread.interrupt();
  }
};
