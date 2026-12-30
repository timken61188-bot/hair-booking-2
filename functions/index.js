// 髮型工作室預約系統：後端
const { onRequest } = require("firebase-functions/v2/https");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { setGlobalOptions } = require("firebase-functions/v2");
const admin = require("firebase-admin");
const crypto = require("crypto");
const L = require("./lib");

// 新專案的儲存空間名稱是 <專案ID>.firebasestorage.app
const PROJECT_ID = process.env.GCLOUD_PROJECT || JSON.parse(process.env.FIREBASE_CONFIG || "{}").projectId;
admin.initializeApp({ storageBucket: (process.env.STORAGE_BUCKET || "").trim() || `${PROJECT_ID}.firebasestorage.app` });
const db = admin.firestore();
setGlobalOptions({ region: "asia-east1", maxInstances: 5 });

const env = (k) => (process.env[k] || "").trim();
const LIFF_ID = () => env("LIFF_ID");
const LIFF_URL = () => (LIFF_ID() ? `https://liff.line.me/${LIFF_ID()}` : "");
// 設計師的 LINE ID：優先用設計師在聊天室傳綁定碼綁定的，沒有才用部署設定
let adminCache = { id: null, at: 0 };
async function adminLine() {
  if (adminCache.id !== null && Date.now() - adminCache.at < 60e3) return adminCache.id;
  const d = (await db.doc("config/line").get()).data() || {};
  const id = (d.adminUserId || "").startsWith("U") ? d.adminUserId : (env("ADMIN_LINE_USER_ID").startsWith("U") ? env("ADMIN_LINE_USER_ID") : "");
  adminCache = { id, at: Date.now() };
  return id;
}

// 沒有 LIFF 時：客人在聊天室傳「預約」，系統回覆一個只屬於他的連結（簽章後 180 天有效）
const SITE_URL = () => `https://${PROJECT_ID}.web.app/`;
const linkKey = () => crypto.createHmac("sha256", env("LINE_CHANNEL_SECRET") || env("ADMIN_PASSWORD")).update("customer-link").digest();
function makeLink(userId) {
  const exp = Date.now() + 180 * 86400e3;
  const sig = crypto.createHmac("sha256", linkKey()).update(`${userId}.${exp}`).digest("hex").slice(0, 32);
  return `${userId}.${exp}.${sig}`;
}
function readLink(t) {
  const [userId, exp, sig] = String(t || "").split(".");
  if (!/^U[0-9a-f]{32}$/.test(userId || "") || !exp || !sig || Number(exp) < Date.now()) return null;
  const good = crypto.createHmac("sha256", linkKey()).update(`${userId}.${exp}`).digest("hex").slice(0, 32);
  return sameText(sig, good) ? userId : null;
}
function bookUrl(userId, page = "") {
  if (LIFF_ID()) return `https://liff.line.me/${LIFF_ID()}${page ? "?page=" + page : ""}`;
  if (!userId) return "";
  return `${SITE_URL()}?t=${makeLink(userId)}${page ? "&page=" + page : ""}`;
}

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const STATUS = { pending: "待確認", confirmed: "已確認", cancelled: "已取消", done: "已完成", noshow: "沒來" };
const str = (v, max = 200) => String(v ?? "").trim().slice(0, max);
const docs = (snap) => snap.docs.map((d) => ({ id: d.id, ...d.data() }));

// ---------- LINE ----------
// 官方帳號已經接了其他系統時，不重發長期 token（會讓那套系統失效），
// 改用 Channel ID + Channel secret 換「短期 token」（15 分鐘、可無限次發行、不影響其他 token）
let cachedToken = { value: "", exp: 0 };
async function lineToken() {
  if (env("LINE_CHANNEL_ACCESS_TOKEN")) return env("LINE_CHANNEL_ACCESS_TOKEN");
  const id = env("LINE_MESSAGING_CHANNEL_ID"), secret = env("LINE_CHANNEL_SECRET");
  if (!id || !secret) return "";
  if (cachedToken.value && Date.now() < cachedToken.exp) return cachedToken.value;
  const r = await fetch("https://api.line.me/oauth2/v3/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: id, client_secret: secret }),
  });
  if (!r.ok) { console.error("LINE token failed", r.status, await r.text()); return ""; }
  const j = await r.json();
  cachedToken = { value: j.access_token, exp: Date.now() + Math.max(60, (j.expires_in || 900) - 120) * 1000 };
  return cachedToken.value;
}

async function push(to, text) {
  const token = to ? await lineToken() : "";
  if (!token || !to) return;
  const r = await fetch("https://api.line.me/v2/bot/message/push", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ to, messages: [{ type: "text", text: text.slice(0, 4900) }] }),
  });
  if (!r.ok) console.error("LINE push failed", r.status, await r.text());
}

// 本月訊息用量（免費方案 200 則）
async function lineQuota() {
  const token = await lineToken();
  if (!token) return null;
  const h = { Authorization: `Bearer ${token}` };
  try {
    const [q, u] = await Promise.all([
      fetch("https://api.line.me/v2/bot/message/quota", { headers: h }).then((r) => r.json()),
      fetch("https://api.line.me/v2/bot/message/quota/consumption", { headers: h }).then((r) => r.json()),
    ]);
    const limit = q.type === "limited" ? q.value : null;
    return { limit, used: u.totalUsage ?? 0, remaining: limit == null ? null : Math.max(0, limit - (u.totalUsage ?? 0)) };
  } catch (e) { console.error("quota", e); return null; }
}

async function verifyLine(idToken) {
  if (!idToken) throw new HttpError(401, "請用 LINE 開啟");
  if (String(idToken).startsWith("lk.")) {
    const userId = readLink(String(idToken).slice(3));
    if (!userId) throw new HttpError(401, "LINK_EXPIRED");
    const c = (await db.doc(`customers/L_${userId}`).get()).data() || {};
    return { userId, name: c.lineName || "", picture: c.pictureUrl || "" };
  }
  const r = await fetch("https://api.line.me/oauth2/v2.1/verify", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ id_token: idToken, client_id: env("LINE_LOGIN_CHANNEL_ID") }),
  });
  if (!r.ok) throw new HttpError(401, "LINE_LOGIN_EXPIRED");
  const p = await r.json();
  return { userId: p.sub, name: p.name || "", picture: p.picture || "" };
}

async function getCustomer(idToken) {
  const line = await verifyLine(idToken);
  const ref = db.doc(`customers/L_${line.userId}`);
  const snap = await ref.get();
  if (snap.exists) {
    const c = snap.data();
    if (line.name && (c.lineName !== line.name || c.pictureUrl !== line.picture)) {
      await ref.update({ lineName: line.name, pictureUrl: line.picture });
    }
    return { id: ref.id, ...c, lineName: line.name };
  }
  const c = { lineUserId: line.userId, lineName: line.name, pictureUrl: line.picture, name: line.name, phone: "", note: "", createdAt: Date.now() };
  await ref.set(c);
  return { id: ref.id, ...c };
}

// ---------- 後台登入（密碼 → 30 天有效的簽章） ----------
const sign = (exp) => crypto.createHmac("sha256", env("ADMIN_PASSWORD")).update(`admin:${exp}`).digest("hex");
function sameText(a, b) {
  const x = crypto.createHash("sha256").update(String(a)).digest();
  const y = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}
function requireAdmin(req) {
  if (!env("ADMIN_PASSWORD")) throw new HttpError(500, "尚未設定後台密碼");
  const [exp, sig] = String(req.get("x-admin-token") || "").split(".");
  if (!exp || !sig || Number(exp) < Date.now() || !sameText(sig, sign(exp))) throw new HttpError(401, "ADMIN_LOGIN_REQUIRED");
}

// ---------- 資料 ----------
async function getSettings() {
  const s = await db.doc("config/settings").get();
  return { ...L.DEFAULT_SETTINGS, ...(s.exists ? s.data() : {}) };
}
async function getService(id, mustBeActive = true) {
  const s = await db.doc(`services/${str(id, 100)}`).get();
  if (!s.exists || (mustBeActive && s.data().active === false)) throw new HttpError(400, "找不到這個服務項目");
  return { id: s.id, ...s.data() };
}
async function dayBookings(date, tx) {
  const q = db.collection("bookings").where("date", "==", date);
  return docs(tx ? await tx.get(q) : await q.get());
}
// 一次預約多個項目：名稱用「＋」連起來，時間加總
async function getServices(ids, mustBeActive = true) {
  const list = [...new Set((Array.isArray(ids) ? ids : [ids]).filter(Boolean).map((x) => str(x, 100)))].slice(0, 5);
  if (!list.length) throw new HttpError(400, "請選擇服務項目");
  const svcs = [];
  for (const id of list) svcs.push(await getService(id, mustBeActive));
  return {
    id: svcs[0].id, ids: svcs.map((x) => x.id), name: svcs.map((x) => x.name).join("＋"),
    durationMin: svcs.reduce((n, x) => n + (Number(x.durationMin) || 0), 0),
  };
}
const pickIds = (body) => body.serviceIds || body.serviceId;

// 某天的單次封鎖時段（當作已被佔用）
async function dayBlocks(date, tx) {
  const q = db.collection("blocks").where("date", "==", date);
  return docs(tx ? await tx.get(q) : await q.get()).map((b) => ({ ...b, status: "confirmed" }));
}
async function isClosed(date) {
  return (await db.doc(`closedDates/${date}`).get()).exists;
}

// 用「每天一把鎖」確保同一時段不會被兩個人同時約走
async function createBooking({ customer, service, date, time, durationMin, note, status, createdBy, checkSlots, allowOverlap }) {
  const settings = await getSettings();
  const closed = await isClosed(date);
  const start = L.toMs(date, time);
  const end = start + durationMin * 60e3;
  if (!Number.isFinite(start)) throw new HttpError(400, "日期時間格式錯誤");

  return db.runTransaction(async (tx) => {
    const lockRef = db.doc(`locks/${date}`);
    await tx.get(lockRef);
    const busy = await dayBookings(date, tx);
    if (checkSlots) {
      const blocks = await dayBlocks(date, tx);
      const slots = L.availableSlots({ date, durationMin, settings, closed, busy: [...busy, ...blocks] });
      if (!slots.includes(time)) throw new HttpError(409, "這個時段已經無法預約，請選其他時間");
    }
    const clash = L.overlaps(start, end, busy);
    if (!checkSlots && clash && !allowOverlap) throw new HttpError(409, "OVERLAP");
    const ref = db.collection("bookings").doc();
    const b = {
      customerId: customer.id, customerName: customer.name || "", customerPhone: customer.phone || "",
      serviceId: service.id, serviceIds: service.ids || [service.id], serviceName: service.name, date, start, end,
      status, note: str(note, 500), createdBy, remindedAt: null, createdAt: Date.now(), overlap: !!(clash && allowOverlap),
    };
    tx.set(ref, b);
    tx.set(lockRef, { updatedAt: Date.now() });
    return { id: ref.id, ...b };
  });
}

// 改期：檢查新時段時不算自己原本那筆
async function moveBooking({ bookingId, customerId, date, time, status }) {
  const settings = await getSettings();
  const closed = await isClosed(date);
  const ref = db.doc(`bookings/${bookingId}`);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const old = snap.data();
    if (!snap.exists || (customerId && old.customerId !== customerId) || !L.ACTIVE.includes(old.status)) {
      throw new HttpError(400, "這筆預約無法改期");
    }
    const durationMin = Math.round((old.end - old.start) / 60e3);
    const lockRef = db.doc(`locks/${date}`);
    await tx.get(lockRef);
    const busy = (await dayBookings(date, tx)).filter((b) => b.id !== bookingId);
    const blocks = await dayBlocks(date, tx);
    const slots = L.availableSlots({ date, durationMin, settings, closed, busy: [...busy, ...blocks] });
    if (!slots.includes(time)) throw new HttpError(409, "這個時段已經無法預約，請選其他時間");
    const start = L.toMs(date, time);
    const upd = { date, start, end: start + durationMin * 60e3, status: status || old.status, remindedAt: null };
    tx.update(ref, upd);
    tx.set(lockRef, { updatedAt: Date.now() });
    return { old: { id: snap.id, ...old }, now: { id: snap.id, ...old, ...upd } };
  });
}

// 照片：存到 Storage，產生帶權杖的網址
async function savePhoto(folder, dataUrl) {
  const m = /^data:image\/(jpeg|png|webp);base64,(.+)$/.exec(String(dataUrl || ""));
  if (!m) throw new HttpError(400, "照片格式錯誤");
  const buf = Buffer.from(m[2], "base64");
  if (buf.length > 8 * 1024 * 1024) throw new HttpError(400, "照片太大");
  const bucket = admin.storage().bucket();
  const token = crypto.randomUUID();
  const path = `${folder}/${Date.now()}-${crypto.randomBytes(4).toString("hex")}.${m[1] === "jpeg" ? "jpg" : m[1]}`;
  await bucket.file(path).save(buf, {
    resumable: false,
    metadata: { contentType: `image/${m[1]}`, cacheControl: "public, max-age=31536000", metadata: { firebaseStorageDownloadTokens: token } },
  });
  const url = `https://firebasestorage.googleapis.com/v0/b/${bucket.name}/o/${encodeURIComponent(path)}?alt=media&token=${token}`;
  return { path, url };
}
async function deletePhotos(paths) {
  const bucket = admin.storage().bucket();
  await Promise.all(paths.filter(Boolean).map((p) => bucket.file(p).delete().catch(() => {})));
}

const bookingView = (b) => ({ id: b.id, serviceName: b.serviceName, serviceIds: b.serviceIds || [b.serviceId], start: b.start, end: b.end, status: b.status, note: b.note });

// ---------- 動作 ----------
const actions = {
  // ===== 公開 =====
  async public() {
    const today = L.twDate(Date.now());
    const [settings, services, closed, works] = await Promise.all([
      getSettings(),
      db.collection("services").get().then(docs),
      db.collection("closedDates").where(admin.firestore.FieldPath.documentId(), ">=", today).get().then(docs),
      db.collection("portfolio").get().then(docs),
    ]);
    return {
      liffId: LIFF_ID(),
      settings,
      services: services.filter((s) => s.active !== false).sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0)),
      closedDates: closed.map((c) => c.id),
      portfolio: works.sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0) || b.createdAt - a.createdAt).map((w) => ({ url: w.url, title: w.title })),
    };
  },

  // ===== 客人 =====
  async me({ idToken }) {
    const c = await getCustomer(idToken);
    const list = docs(await db.collection("bookings").where("customerId", "==", c.id).get())
      .sort((a, b) => b.start - a.start);
    return { customer: { name: c.name, phone: c.phone, lineName: c.lineName, lineUserId: c.lineUserId }, bookings: list.map(bookingView) };
  },

  async save_profile({ idToken, name, phone }) {
    const c = await getCustomer(idToken);
    await db.doc(`customers/${c.id}`).update({ name: str(name, 50), phone: str(phone, 30) });
    return { ok: true };
  },

  // 整個月每天的狀態：open（可預約）、full（已約滿）、closed（公休）、out（不在開放範圍）
  async month(body) {
    const { idToken, month } = body;
    const serviceIds = pickIds(body);
    await verifyLine(idToken);
    if (!/^\d{4}-\d{2}$/.test(month)) throw new HttpError(400, "月份格式錯誤");
    let durationMin;
    if (body.durationMin) durationMin = Math.max(5, Number(body.durationMin) || 60);
    else if (serviceIds && serviceIds.length) durationMin = (await getServices(serviceIds)).durationMin;
    else {
      const all = docs(await db.collection("services").get()).filter((x) => x.active !== false);
      durationMin = all.length ? Math.min(...all.map((x) => x.durationMin || 60)) : 60;
    }
    const first = `${month}-01`;
    const last = L.addDays(L.addDays(first, 32).slice(0, 8) + "01", -1);
    const [settings, closedSnap, booked, blocked] = await Promise.all([
      getSettings(),
      db.collection("closedDates").where(admin.firestore.FieldPath.documentId(), ">=", first)
        .where(admin.firestore.FieldPath.documentId(), "<=", last).get(),
      db.collection("bookings").where("date", ">=", first).where("date", "<=", last).get().then(docs),
      db.collection("blocks").where("date", ">=", first).where("date", "<=", last).get()
        .then((sn) => docs(sn).map((b) => ({ ...b, status: "confirmed" }))),
    ]);
    const closed = new Set(closedSnap.docs.map((d) => d.id));
    const today = L.twDate(Date.now());
    const days = {};
    for (let d = first; d <= last; d = L.addDays(d, 1)) {
      if (d < today || d > L.addDays(today, settings.daysAhead)) { days[d] = "out"; continue; }
      if (closed.has(d) || !settings.openWeekdays.includes(L.weekdayOf(d))) { days[d] = "closed"; continue; }
      const n = L.availableSlots({ date: d, durationMin, settings, busy: [...booked, ...blocked].filter((b) => b.date === d) }).length;
      days[d] = n ? "open" : "full";
    }
    return { days };
  },

  async slots(body) {
    const { idToken, date } = body;
    await verifyLine(idToken);
    // 改期時用原本那筆的時長，並且不把自己算進去
    let svc, exclude = null;
    if (body.bookingId) {
      const b = (await db.doc(`bookings/${str(body.bookingId, 100)}`).get()).data();
      if (!b) throw new HttpError(404, "找不到預約");
      svc = { durationMin: Math.round((b.end - b.start) / 60e3) };
      exclude = str(body.bookingId, 100);
    } else svc = await getServices(pickIds(body));
    const [settings, closed, busy, blocks] = await Promise.all([getSettings(), isClosed(date), dayBookings(date), dayBlocks(date)]);
    const others = busy.filter((b) => b.id !== exclude);
    return { slots: L.availableSlots({ date, durationMin: svc.durationMin, settings, closed, busy: [...others, ...blocks] }) };
  },

  async book(body) {
    let { idToken, date, time, name, phone, note } = body;
    const c = await getCustomer(idToken);
    name = str(name, 50); phone = str(phone, 30);
    if (!name || !phone) throw new HttpError(400, "請填寫姓名和電話");
    await db.doc(`customers/${c.id}`).update({ name, phone });
    const svc = await getServices(pickIds(body));
    const settings = await getSettings();
    const b = await createBooking({
      customer: { ...c, name, phone }, service: svc, date: str(date, 10), time: str(time, 5),
      durationMin: svc.durationMin, note, status: settings.autoConfirm ? "confirmed" : "pending",
      createdBy: "customer", checkSlots: true,
    });
    const when = L.twLabel(b.start);
    await push(c.lineUserId, settings.autoConfirm
      ? `✅ 預約成功！\n${when}\n${svc.name}\n\n${settings.shopName}${settings.address ? "\n📍 " + settings.address : ""}\n\n如需取消請在預約前 ${settings.cancelHours} 小時到「我的預約」操作${bookUrl(c.lineUserId, "mine") ? "\n" + bookUrl(c.lineUserId, "mine") : ""}`
      : `📩 已收到你的預約，設計師確認後會再通知你\n${when}\n${svc.name}`);
    await push(await adminLine(), `🔔 新預約${settings.autoConfirm ? "" : "（待確認）"}\n${when}\n${svc.name}\n${name}　${phone}${b.note ? "\n備註：" + b.note : ""}`);
    return { booking: bookingView(b) };
  },

  async reschedule({ idToken, bookingId, date, time }) {
    const c = await getCustomer(idToken);
    const st = await getSettings();
    const cur = (await db.doc(`bookings/${str(bookingId, 100)}`).get()).data();
    if (!cur || cur.customerId !== c.id) throw new HttpError(400, "這筆預約無法改期");
    if (st.cancelHours > 0 && cur.start - Date.now() < st.cancelHours * 3600e3) {
      throw new HttpError(400, `預約前 ${st.cancelHours} 小時內無法線上改期，請直接傳訊息給設計師`);
    }
    const { old, now } = await moveBooking({
      bookingId: str(bookingId, 100), customerId: c.id, date: str(date, 10), time: str(time, 5),
      status: st.autoConfirm ? "confirmed" : "pending",
    });
    await push(c.lineUserId, st.autoConfirm
      ? `🔁 改期成功！\n${L.twLabel(now.start)}\n${now.serviceName}`
      : `🔁 已收到你的改期申請，設計師確認後會再通知你\n新時間：${L.twLabel(now.start)}\n${now.serviceName}`);
    await push(await adminLine(), `🔁 客人改期${st.autoConfirm ? "" : "（待確認）"}\n${L.twLabel(old.start)} → ${L.twLabel(now.start)}\n${now.serviceName}\n${c.name}　${c.phone}`);
    return { booking: bookingView(now) };
  },

  async cancel({ idToken, bookingId }) {
    const c = await getCustomer(idToken);
    const ref = db.doc(`bookings/${str(bookingId, 100)}`);
    const snap = await ref.get();
    const b = snap.data();
    if (!snap.exists || b.customerId !== c.id || !L.ACTIVE.includes(b.status)) throw new HttpError(400, "這筆預約無法取消");
    if (b.start < Date.now()) throw new HttpError(400, "預約時間已過，無法取消");
    const st = await getSettings();
    if (st.cancelHours > 0 && b.start - Date.now() < st.cancelHours * 3600e3) {
      throw new HttpError(400, `預約前 ${st.cancelHours} 小時內無法線上取消，請直接傳訊息給設計師`);
    }
    await ref.update({ status: "cancelled" });
    await push(await adminLine(), `❌ 客人取消預約\n${L.twLabel(b.start)}\n${b.serviceName}\n${c.name}　${c.phone}`);
    return { ok: true };
  },

  // ===== 後台 =====
  async admin_login({ password }) {
    if (!env("ADMIN_PASSWORD")) throw new HttpError(500, "尚未設定後台密碼");
    await new Promise((r) => setTimeout(r, 400));
    if (!sameText(password || "", env("ADMIN_PASSWORD"))) throw new HttpError(401, "密碼錯誤");
    const exp = Date.now() + 30 * 86400e3;
    return { token: `${exp}.${sign(exp)}` };
  },

  async admin_init() {
    // 第一次登入時放入預設價目
    if ((await db.collection("services").limit(1).get()).empty) {
      const batch = db.batch();
      [["剪髮", 60, 800, ""], ["染髮", 150, 2500, "起"], ["燙髮", 180, 3000, "起"], ["護髮", 60, 1200, "起"]]
        .forEach(([name, durationMin, price, priceNote], i) => batch.set(db.collection("services").doc(), {
          name, durationMin, price, priceNote, description: "", sort: i + 1, active: true,
        }));
      await batch.commit();
    }
    const [settings, services] = await Promise.all([getSettings(), db.collection("services").get().then(docs)]);
    return { settings, services: services.sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0)), liffId: LIFF_ID() };
  },

  async admin_bookings({ filter }) {
    const now = Date.now(), today = L.twDate(now);
    let list;
    if (filter === "past") {
      list = docs(await db.collection("bookings").where("date", ">=", L.addDays(today, -60)).get())
        .filter((b) => b.date < today).sort((a, b) => b.start - a.start);
    } else {
      list = docs(await db.collection("bookings").where("date", ">=", today).get())
        .filter((b) => (filter === "pending" ? b.status === "pending" && b.start > now : b.status !== "cancelled"))
        .sort((a, b) => a.start - b.start);
    }
    const ids = [...new Set(list.map((b) => b.customerId))];
    const custs = {};
    for (let i = 0; i < ids.length; i += 100) {
      const refs = ids.slice(i, i + 100).map((id) => db.doc(`customers/${id}`));
      (await db.getAll(...refs)).forEach((s) => { if (s.exists) custs[s.id] = s.data(); });
    }
    const noShow = {};
    docs(await db.collection("bookings").where("status", "==", "noshow").get())
      .forEach((b) => { noShow[b.customerId] = (noShow[b.customerId] || 0) + 1; });
    let blocks = [];
    if (filter !== "past") {
      blocks = docs(await db.collection("blocks").where("date", ">=", today).get()).sort((a, b) => a.start - b.start);
    }
    return {
      blocks,
      bookings: list.map((b) => {
        const c = custs[b.customerId] || {};
        return { ...b, customerName: c.name ?? b.customerName, customerPhone: c.phone ?? b.customerPhone, hasLine: !!c.lineUserId, noShow: noShow[b.customerId] || 0 };
      }),
    };
  },

  // 打開後台時的彈跳視窗：今天的客人
  async admin_today() {
    const today = L.twDate(Date.now());
    const list = (await dayBookings(today)).filter((b) => b.status !== "cancelled").sort((a, b) => a.start - b.start);
    const custs = {};
    const ids = [...new Set(list.map((b) => b.customerId))];
    if (ids.length) (await db.getAll(...ids.map((id) => db.doc(`customers/${id}`)))).forEach((x) => { if (x.exists) custs[x.id] = x.data(); });
    return {
      date: today,
      bookings: list.map((b) => ({
        id: b.id, start: b.start, end: b.end, status: b.status, serviceName: b.serviceName, overlap: !!b.overlap,
        customerName: custs[b.customerId]?.name ?? b.customerName,
      })),
    };
  },

  // 營收：指定期間做了幾位客人、收了多少錢（金額以「服務紀錄」為準）
  async admin_stats({ from, to }) {
    const ok = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d);
    if (!ok(from) || !ok(to) || from > to) throw new HttpError(400, "日期範圍錯誤");
    if (L.addDays(from, 400) < to) throw new HttpError(400, "一次最多查一年多");
    const [bks, recs] = await Promise.all([
      db.collection("bookings").where("date", ">=", from).where("date", "<=", to).get().then(docs),
      db.collection("records").where("date", ">=", from).where("date", "<=", to).get().then(docs),
    ]);
    const done = bks.filter((b) => b.status === "done");
    const recByBooking = new Set(recs.map((r) => r.bookingId).filter(Boolean));
    // 一次來店 = 已完成的預約，加上沒有對應預約的服務紀錄（現場直接寫的）
    const visits = [
      ...done.map((b) => ({ date: b.date, customerId: b.customerId, service: b.serviceName })),
      ...recs.filter((r) => !r.bookingId || !done.some((b) => b.id === r.bookingId)).map((r) => ({ date: r.date, customerId: r.customerId, service: r.service })),
    ];
    const revenue = recs.reduce((n, r) => n + (Number(r.price) || 0), 0);
    const days = {};
    visits.forEach((v) => { (days[v.date] ??= { date: v.date, visits: 0, revenue: 0 }).visits++; });
    recs.forEach((r) => { (days[r.date] ??= { date: r.date, visits: 0, revenue: 0 }).revenue += Number(r.price) || 0; });
    const svc = {};
    recs.forEach((r) => {
      const k = String(r.service || "").trim() || "其他";
      const x = (svc[k] ??= { name: k, count: 0, revenue: 0 });
      x.count++; x.revenue += Number(r.price) || 0;
    });
    return {
      from, to,
      visits: visits.length,
      customers: new Set(visits.map((v) => v.customerId)).size,
      revenue,
      average: recs.filter((r) => Number(r.price) > 0).length ? Math.round(revenue / recs.filter((r) => Number(r.price) > 0).length) : 0,
      noShow: bks.filter((b) => b.status === "noshow").length,
      missingPrice: done.filter((b) => !recs.some((r) => r.bookingId === b.id && Number(r.price) > 0)).length,
      days: Object.values(days).sort((a, b) => b.date.localeCompare(a.date)),
      services: Object.values(svc).sort((a, b) => b.revenue - a.revenue || b.count - a.count),
    };
  },

  async admin_set_status({ bookingId, status, reason }) {
    if (!STATUS[status]) throw new HttpError(400, "狀態錯誤");
    const ref = db.doc(`bookings/${str(bookingId, 100)}`);
    const snap = await ref.get();
    if (!snap.exists) throw new HttpError(404, "找不到預約");
    const b = snap.data();
    await ref.update({ status });
    const c = (await db.doc(`customers/${b.customerId}`).get()).data() || {};
    if (status === "confirmed") {
      const s = await getSettings();
      await push(c.lineUserId, `✅ 設計師已確認你的預約\n${L.twLabel(b.start)}\n${b.serviceName}\n\n${s.shopName}${s.address ? "\n📍 " + s.address : ""}${s.cancelHours > 0 ? `\n\n如需取消請在預約前 ${s.cancelHours} 小時操作，之後請直接傳訊息給我` : ""}`);
    } else if (status === "cancelled" && b.start > Date.now()) {
      await push(c.lineUserId, `很抱歉，你 ${L.twLabel(b.start)} 的預約（${b.serviceName}）已取消${reason ? "\n原因：" + str(reason, 300) : ""}\n\n歡迎重新預約其他時間 🙏${bookUrl(c.lineUserId) ? "\n" + bookUrl(c.lineUserId) : ""}`);
    }
    return { ok: true };
  },

  async admin_create_booking(body) {
    const { customerId, newName, newPhone, date, time, durationMin, note } = body;
    let customer;
    if (customerId) {
      const s = await db.doc(`customers/${str(customerId, 100)}`).get();
      if (!s.exists) throw new HttpError(404, "找不到客人");
      customer = { id: s.id, ...s.data() };
    } else {
      if (!str(newName)) throw new HttpError(400, "請填客人姓名");
      const ref = db.collection("customers").doc();
      const data = { lineUserId: null, name: str(newName, 50), phone: str(newPhone, 30), note: "", createdAt: Date.now() };
      await ref.set(data);
      customer = { id: ref.id, ...data };
    }
    const svc = await getServices(pickIds(body), false);
    const b = await createBooking({
      customer, service: svc, date: str(date, 10), time: str(time, 5),
      durationMin: Number(durationMin) || svc.durationMin, note, status: "confirmed", createdBy: "admin", checkSlots: false,
      allowOverlap: body.allowOverlap === true,
    });
    return { booking: b };
  },

  async admin_move_booking({ bookingId, date, time, notify, allowOverlap }) {
    const ref = db.doc(`bookings/${str(bookingId, 100)}`);
    const cur = (await ref.get()).data();
    if (!cur) throw new HttpError(404, "找不到預約");
    const start = L.toMs(str(date, 10), str(time, 5));
    if (!Number.isFinite(start)) throw new HttpError(400, "日期時間格式錯誤");
    const end = start + (cur.end - cur.start);
    await db.runTransaction(async (tx) => {
      const lockRef = db.doc(`locks/${date}`);
      await tx.get(lockRef);
      const busy = (await dayBookings(date, tx)).filter((b) => b.id !== ref.id);
      const clash = L.overlaps(start, end, busy);
      if (clash && allowOverlap !== true) throw new HttpError(409, "OVERLAP");
      tx.update(ref, { date, start, end, remindedAt: null, overlap: clash });
      tx.set(lockRef, { updatedAt: Date.now() });
    });
    if (notify) {
      const c = (await db.doc(`customers/${cur.customerId}`).get()).data() || {};
      await push(c.lineUserId, `🔁 你的預約時間已調整\n${L.twLabel(cur.start)} → ${L.twLabel(start)}\n${cur.serviceName}\n\n如果時間不方便，請直接回覆訊息 🙏`);
    }
    return { ok: true };
  },

  async admin_customers() {
    const list = docs(await db.collection("customers").get()).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return { customers: list.map((c) => ({ id: c.id, name: c.name, phone: c.phone, lineName: c.lineName, pictureUrl: c.pictureUrl, hasLine: !!c.lineUserId })) };
  },

  async admin_customer({ id }) {
    const s = await db.doc(`customers/${str(id, 100)}`).get();
    if (!s.exists) throw new HttpError(404, "找不到客人");
    const [records, bookings] = await Promise.all([
      db.collection("records").where("customerId", "==", s.id).get().then(docs),
      db.collection("bookings").where("customerId", "==", s.id).get().then(docs),
    ]);
    const c = s.data();
    return {
      customer: { id: s.id, name: c.name, phone: c.phone, note: c.note, lineName: c.lineName, hasLine: !!c.lineUserId },
      records: records.sort((a, b) => b.date.localeCompare(a.date) || b.createdAt - a.createdAt),
      bookings: bookings.sort((a, b) => b.start - a.start),
      stats: {
        visits: bookings.filter((b) => b.status === "done").length,
        total: records.reduce((n, r) => n + (Number(r.price) || 0), 0),
        lastVisit: [...bookings.filter((b) => b.status === "done").map((b) => b.date), ...records.map((r) => r.date)].sort().pop() || null,
        cancelled: bookings.filter((b) => b.status === "cancelled").length,
        noShow: bookings.filter((b) => b.status === "noshow").length,
      },
    };
  },

  async admin_save_customer({ id, name, phone, note }) {
    const data = { name: str(name, 50), phone: str(phone, 30), note: str(note, 2000) };
    if (id) { await db.doc(`customers/${str(id, 100)}`).update(data); return { id }; }
    const ref = await db.collection("customers").add({ ...data, lineUserId: null, createdAt: Date.now() });
    return { id: ref.id };
  },

  async admin_delete_customer({ id }) {
    id = str(id, 100);
    const [records, bookings] = await Promise.all([
      db.collection("records").where("customerId", "==", id).get(),
      db.collection("bookings").where("customerId", "==", id).get(),
    ]);
    await deletePhotos(records.docs.flatMap((d) => (d.data().photos || []).map((p) => p.path)));
    const batch = db.batch();
    [...records.docs, ...bookings.docs].forEach((d) => batch.delete(d.ref));
    batch.delete(db.doc(`customers/${id}`));
    await batch.commit();
    return { ok: true };
  },

  async admin_upload({ folder, dataUrl }) {
    if (!["records", "portfolio"].includes(folder)) throw new HttpError(400, "資料夾錯誤");
    return await savePhoto(folder, dataUrl);
  },

  async admin_save_record({ id, customerId, bookingId, date, service, formula, price, note, photos, removed }) {
    const data = {
      customerId: str(customerId, 100), bookingId: bookingId || null,
      date: /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : L.twDate(Date.now()),
      service: str(service), formula: str(formula, 3000), note: str(note, 3000),
      price: price === "" || price == null ? null : Number(price),
      photos: (photos || []).filter((p) => p && p.path && p.url).map((p) => ({ path: str(p.path, 300), url: str(p.url, 1000) })),
    };
    if (Array.isArray(removed)) await deletePhotos(removed.map((p) => str(p, 300)));
    if (id) await db.doc(`records/${str(id, 100)}`).update(data);
    else await db.collection("records").add({ ...data, createdAt: Date.now() });
    return { ok: true };
  },

  async admin_delete_record({ id }) {
    const ref = db.doc(`records/${str(id, 100)}`);
    const s = await ref.get();
    if (s.exists) { await deletePhotos((s.data().photos || []).map((p) => p.path)); await ref.delete(); }
    return { ok: true };
  },

  async admin_message({ customerId, text }) {
    const c = (await db.doc(`customers/${str(customerId, 100)}`).get()).data();
    if (!c?.lineUserId) throw new HttpError(400, "這位客人沒有綁定 LINE");
    if (!(await lineToken())) throw new HttpError(500, "尚未設定 LINE");
    await push(c.lineUserId, str(text, 2000));
    return { ok: true };
  },

  async admin_portfolio() {
    const list = docs(await db.collection("portfolio").get());
    return { works: list.sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0) || b.createdAt - a.createdAt) };
  },
  async admin_add_work({ path, url, title }) {
    await db.collection("portfolio").add({ path: str(path, 300), url: str(url, 1000), title: str(title, 60), sort: 0, createdAt: Date.now() });
    return { ok: true };
  },
  async admin_delete_work({ id }) {
    const ref = db.doc(`portfolio/${str(id, 100)}`);
    const s = await ref.get();
    if (s.exists) { await deletePhotos([s.data().path]); await ref.delete(); }
    return { ok: true };
  },

  async admin_save_service({ id, name, description, durationMin, price, priceNote, sort, active, revisitDays }) {
    if (!str(name)) throw new HttpError(400, "請填名稱");
    const data = {
      name: str(name, 50), description: str(description, 300), durationMin: Math.max(5, Number(durationMin) || 60),
      price: price === "" || price == null ? null : Number(price), priceNote: str(priceNote, 20),
      sort: Number(sort) || 0, active: active !== false,
      revisitDays: Number(revisitDays) > 0 ? Math.round(Number(revisitDays)) : null,
    };
    if (id) await db.doc(`services/${str(id, 100)}`).set(data, { merge: true });
    else await db.collection("services").add(data);
    return { ok: true };
  },
  async admin_delete_service({ id }) {
    await db.doc(`services/${str(id, 100)}`).delete();
    return { ok: true };
  },

  async admin_save_settings({ settings: s }) {
    const time = (v, d) => (/^\d{2}:\d{2}$/.test(v) ? v : d);
    await db.doc("config/settings").set({
      shopName: str(s.shopName, 50) || L.DEFAULT_SETTINGS.shopName, designerName: str(s.designerName, 50),
      address: str(s.address), phone: str(s.phone, 30), notice: str(s.notice, 1000),
      openTime: time(s.openTime, "10:00"), closeTime: time(s.closeTime, "20:00"),
      openWeekdays: (s.openWeekdays || []).map(Number).filter((n) => n >= 0 && n <= 6),
      slotMinutes: Math.max(5, Number(s.slotMinutes) || 30), daysAhead: Math.max(1, Number(s.daysAhead) || 30),
      minNoticeHours: Math.max(0, Number(s.minNoticeHours) || 0), autoConfirm: !!s.autoConfirm,
      breaks: (s.breaks || []).filter((b) => /^\d{2}:\d{2}$/.test(b.start) && /^\d{2}:\d{2}$/.test(b.end) && b.end > b.start)
        .slice(0, 5).map((b) => ({ start: b.start, end: b.end })),
      cancelHours: Number.isFinite(Number(s.cancelHours)) ? Math.max(0, Number(s.cancelHours)) : 24,
      revisitEnabled: !!s.revisitEnabled,
      revisitReserve: Number.isFinite(Number(s.revisitReserve)) ? Math.max(0, Number(s.revisitReserve)) : 30,
      dailySummary: s.dailySummary !== false,
    });
    return { ok: true };
  },
  async admin_block_add({ date, startTime, endTime, note }) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(startTime) || !/^\d{2}:\d{2}$/.test(endTime) || endTime <= startTime) {
      throw new HttpError(400, "請確認日期和時間（結束要晚於開始）");
    }
    const start = L.toMs(date, startTime), end = L.toMs(date, endTime);
    const clash = (await dayBookings(date)).filter((b) => L.ACTIVE.includes(b.status) && start < b.end && end > b.start);
    await db.collection("blocks").add({ date, start, end, note: str(note, 50), createdAt: Date.now() });
    return { ok: true, clash: clash.length };
  },
  async admin_block_delete({ id }) {
    await db.doc(`blocks/${str(id, 100)}`).delete();
    return { ok: true };
  },
  // LINE 連線狀態（設定頁用）
  async admin_line_status() {
    const d = (await db.doc("config/line").get()).data() || {};
    const tokenOk = !!(await lineToken());
    return {
      mode: LIFF_ID() ? "liff" : "link",
      hasSecret: !!env("LINE_CHANNEL_SECRET"), tokenOk,
      adminBound: !!(await adminLine()), adminBoundAt: d.adminBoundAt || null,
      webhookUrl: `${SITE_URL()}webhook`, lastWebhookAt: d.lastWebhookAt || null,
    };
  },
  // 設計師綁定 LINE：後台產生 6 位數，設計師在官方帳號聊天室傳「綁定 123456」
  async admin_line_bind_code() {
    const code = String(crypto.randomInt(100000, 1000000));
    await db.doc("config/line").set({ bindCode: code, bindExp: Date.now() + 15 * 60e3 }, { merge: true });
    return { code };
  },

  async admin_quota() {
    return { quota: await lineQuota() };
  },
  async admin_closed_dates() {
    const today = L.twDate(Date.now());
    const list = docs(await db.collection("closedDates").where(admin.firestore.FieldPath.documentId(), ">=", today).get());
    return { dates: list.map((d) => ({ date: d.id, note: d.note || "" })).sort((a, b) => a.date.localeCompare(b.date)) };
  },
  async admin_closed_add({ date, note }) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new HttpError(400, "日期格式錯誤");
    await db.doc(`closedDates/${date}`).set({ note: str(note, 50) });
    return { ok: true };
  },
  async admin_closed_delete({ date }) {
    await db.doc(`closedDates/${str(date, 10)}`).delete();
    return { ok: true };
  },
};

exports.api = onRequest({ cors: true, memory: "512MiB" }, async (req, res) => {
  if (req.method !== "POST") { res.status(405).json({ error: "POST only" }); return; }
  try {
    const body = req.body || {};
    const fn = actions[body.action];
    if (!fn) throw new HttpError(400, "未知的動作");
    if (body.action.startsWith("admin_") && body.action !== "admin_login") requireAdmin(req);
    res.json(await fn(body));
  } catch (e) {
    if (!(e instanceof HttpError)) console.error(e);
    res.status(e instanceof HttpError ? e.status : 500).json({ error: e.message || String(e) });
  }
});

// ---------- LINE Webhook：客人在聊天室傳關鍵字，回覆專屬連結 ----------
const KEYWORDS = [
  [["預約", "線上預約", "我要預約", "預約服務"], "", "線上預約", "選服務、日期和時段，馬上預約 💇"],
  [["我的預約", "查詢預約", "改期", "取消預約", "預約查詢"], "mine", "我的預約", "查看、改期或取消你的預約"],
  [["作品集", "作品"], "works", "作品集", "看看最近的作品"],
  [["價目表", "價格", "價錢", "價目", "價位"], "price", "價目表", "服務項目與價格"],
];
async function reply(replyToken, messages) {
  const token = await lineToken();
  if (!token || !replyToken) return;
  const r = await fetch("https://api.line.me/v2/bot/message/reply", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ replyToken, messages }),
  });
  if (!r.ok) console.error("LINE reply failed", r.status, await r.text());
}
function linkBubble(title, desc, url, shop) {
  return {
    type: "flex", altText: `${title}：${url}`,
    contents: {
      type: "bubble", size: "kilo",
      body: { type: "box", layout: "vertical", spacing: "sm", contents: [
        { type: "text", text: shop || "預約", size: "xs", color: "#8a7f78" },
        { type: "text", text: title, weight: "bold", size: "lg" },
        { type: "text", text: desc, size: "sm", color: "#666666", wrap: true },
      ] },
      footer: { type: "box", layout: "vertical", contents: [
        { type: "button", style: "primary", color: "#b5805e", action: { type: "uri", label: `打開${title}`, uri: url } },
      ] },
    },
  };
}
// 第一次互動時，把客人的 LINE 名稱、頭像存起來
async function rememberCustomer(userId) {
  const ref = db.doc(`customers/L_${userId}`);
  const snap = await ref.get();
  let prof = {};
  const token = await lineToken();
  if (token) {
    const r = await fetch(`https://api.line.me/v2/bot/profile/${userId}`, { headers: { Authorization: `Bearer ${token}` } });
    if (r.ok) prof = await r.json();
  }
  const lineName = prof.displayName || "", pictureUrl = prof.pictureUrl || "";
  if (!snap.exists) {
    await ref.set({ lineUserId: userId, lineName, pictureUrl, name: lineName, phone: "", note: "", createdAt: Date.now() });
  } else if (lineName && (snap.data().lineName !== lineName || snap.data().pictureUrl !== pictureUrl)) {
    await ref.update({ lineName, pictureUrl });
  }
}
async function handleEvent(ev) {
  const userId = ev.source?.userId;
  if (ev.type !== "message" || ev.message?.type !== "text" || ev.source?.type !== "user" || !userId) return;
  const text = String(ev.message.text || "").trim().replace(/\s+/g, " ");

  const bind = /^綁定\s?(\d{6})$/.exec(text);
  if (bind) {
    const ref = db.doc("config/line");
    const d = (await ref.get()).data() || {};
    if (d.bindCode && d.bindCode === bind[1] && Date.now() < d.bindExp) {
      await ref.set({ adminUserId: userId, adminBoundAt: Date.now(), bindCode: null, bindExp: 0 }, { merge: true });
      adminCache = { id: null, at: 0 };
      await reply(ev.replyToken, [{ type: "text", text: "✅ 綁定完成！\n之後有新預約、客人改期或取消，都會傳到這裡；每晚 8 點也會收到隔天行程。" }]);
    } else {
      await reply(ev.replyToken, [{ type: "text", text: "綁定碼不正確或已過期，請到後台「設定 → LINE 連線」重新產生。" }]);
    }
    return;
  }

  const hit = KEYWORDS.find(([words]) => words.includes(text));
  if (!hit) return; // 其他訊息交給設計師自己回（聊天、自動回應不受影響）
  await rememberCustomer(userId);
  const settings = await getSettings();
  await reply(ev.replyToken, [linkBubble(hit[2], hit[3], bookUrl(userId, hit[1]), settings.shopName)]);
}

exports.webhook = onRequest({ memory: "256MiB" }, async (req, res) => {
  if (req.method !== "POST") { res.status(200).send("ok"); return; }
  const secret = env("LINE_CHANNEL_SECRET");
  const sig = req.get("x-line-signature") || "";
  const good = secret && req.rawBody ? crypto.createHmac("sha256", secret).update(req.rawBody).digest("base64") : "";
  if (!good || !sameText(sig, good)) { res.status(401).send("bad signature"); return; }
  const events = (req.body && req.body.events) || [];
  try {
    await db.doc("config/line").set({ lastWebhookAt: Date.now() }, { merge: true });
    for (const ev of events) await handleEvent(ev).catch((e) => console.error("webhook event", e));
  } catch (e) { console.error("webhook", e); }
  res.status(200).send("ok");
});

// 每天晚上 8 點：提醒明天的客人，並把明天行程傳給設計師
exports.dailyReminder = onSchedule({ schedule: "0 20 * * *", timeZone: "Asia/Taipei" }, async () => {
  const tomorrow = L.addDays(L.twDate(Date.now()), 1);
  const [settings, list] = await Promise.all([getSettings(), dayBookings(tomorrow)]);
  const active = list.filter((b) => L.ACTIVE.includes(b.status)).sort((a, b) => a.start - b.start);
  const names = {};
  for (const b of active) {
    const c = (await db.doc(`customers/${b.customerId}`).get()).data() || {};
    names[b.id] = c.name || b.customerName;
    if (b.remindedAt || !c.lineUserId) continue;
    await push(c.lineUserId, `⏰ 預約提醒\n明天 ${L.twLabel(b.start)}\n${b.serviceName}\n\n${settings.shopName}${settings.address ? "\n📍 " + settings.address : ""}\n\n期待見到你！如需更改請直接回覆訊息 🙏`);
    await db.doc(`bookings/${b.id}`).update({ remindedAt: Date.now() });
  }
  const adminId = await adminLine();
  if (active.length && adminId && settings.dailySummary !== false) {
    const lines = active.map((b) => `${L.twTime(b.start)} ${names[b.id]}｜${b.serviceName}${b.status === "pending" ? "（待確認）" : ""}`);
    await push(adminId, `📅 明天（${tomorrow.slice(5).replace("-", "/")}）共 ${lines.length} 位\n\n${lines.join("\n")}`);
  }
});

// 每天早上 11 點：回訪提醒（例如染髮後 6 週）
exports.revisitReminder = onSchedule({ schedule: "0 11 * * *", timeZone: "Asia/Taipei" }, async () => {
  const settings = await getSettings();
  if (!settings.revisitEnabled) return;
  const services = docs(await db.collection("services").get());
  const revisitDays = Object.fromEntries(services.filter((x) => x.revisitDays > 0).map((x) => [x.id, x.revisitDays]));
  const max = Math.max(0, ...Object.values(revisitDays));
  if (!max) return;
  const today = L.twDate(Date.now());
  const bookings = docs(await db.collection("bookings").where("date", ">=", L.addDays(today, -max - 1)).get());
  const due = L.revisitDue({ bookings, revisitDays, today });
  if (!due.length) return;

  const quota = await lineQuota();
  let remaining = quota?.remaining ?? Infinity;
  for (const { booking: b, days } of due) {
    if (remaining <= settings.revisitReserve) { console.log("訊息額度不足，暫停回訪提醒"); break; }
    const c = (await db.doc(`customers/${b.customerId}`).get()).data() || {};
    if (!c.lineUserId) continue;
    const weeks = Math.round(days / 7);
    await push(c.lineUserId, `嗨 ${c.name || ""}～距離上次${b.serviceName}已經 ${weeks} 週囉 💇\n\n想整理一下的話，可以直接預約喔！${bookUrl(c.lineUserId) ? "\n" + bookUrl(c.lineUserId) : ""}`);
    await db.doc(`bookings/${b.id}`).update({ revisitSentAt: Date.now() });
    remaining--;
  }
});
