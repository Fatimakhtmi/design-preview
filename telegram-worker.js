/**
 * دستیار در تلگرام — Cloudflare Worker
 * ------------------------------------------------------------
 * همین دستیارِ فارسی (با صدا، برنامه‌ریزی و حافظه) در تلگرام.
 * امکانات: پیام متنی، «ویس» فارسی (Gemini صدا را مستقیم می‌فهمد)،
 * ثبت/تیک/حذف کار، بازچینش روز، حافظه و پیگیری کارهای عقب‌افتاده.
 *
 * پیش‌نیازها (همه رایگان):
 *  1) Secret  : AVALAI_KEY  (پیشنهاد برای ایران: avalai.ir — کلید aa-…، بدون فیلترشکن)
 *               یا GEMINI_KEY  ← کلید رایگان از https://aistudio.google.com/app/apikey
 *               (اگر هر دو باشند، AvalAI انتخاب می‌شود؛ AI_MODEL هم اختیاری است)
 *  2) KV      : MEM               ← یک Namespace در Workers ▸ KV (نام متغیر: MEM)
 *  3) متغیر   : TG_SECRET         ← یک رشتهٔ دلخواه (امنیت وب‌هوک، اختیاری ولی توصیه‌شده)
 *  4) بعد از Deploy، آدرس زیر را یک بار باز کن:
 *     https://api.telegram.org/bot<TOKEN>/setWebhook?url=<WORKER_URL>/tg&secret_token=<TG_SECRET>
 */
const MODEL = "gemini-2.0-flash";
const TZ_OFFSET = 3.5 * 3600 * 1000; // Asia/Tehran

/* ---------- تاریخ شمسی و کمکی ---------- */
const fa = (n) => String(n).replace(/\d/g, (d) => "۰۱۲۳۴۵۶۷۸۹"[+d]);
function todayISO() { return new Date(Date.now() + TZ_OFFSET).toISOString().slice(0, 10); }
function addDays(iso, n) { const d = new Date(iso + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
function diffDays(a, b) { return Math.round((new Date(b + "T00:00:00Z") - new Date(a + "T00:00:00Z")) / 86400000); }
function j2g(jy, jm, jd) {
  const gd = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const jdm = [31, 31, 31, 31, 31, 31, 30, 30, 30, 30, 30, 29];
  let jy2 = jy - 979, jm2 = jm - 1, jd2 = jd - 1;
  let jdn = 365 * jy2 + Math.floor(jy2 / 33) * 8 + Math.floor(((jy2 % 33) + 3) / 4);
  for (let i = 0; i < jm2; i++) jdn += jdm[i];
  jdn += jd2;
  let gdn = jdn + 79;
  let gy = 1600 + 400 * Math.floor(gdn / 146097); gdn %= 146097;
  let leap = true;
  if (gdn >= 36525) { gdn--; gy += 100 * Math.floor(gdn / 36524); gdn %= 36524; if (gdn >= 365) gdn++; else leap = false; }
  gy += 4 * Math.floor(gdn / 1461); gdn %= 1461;
  if (gdn >= 366) { leap = false; gdn--; gy += Math.floor(gdn / 365); gdn %= 365; }
  let i = 0;
  for (; i < 12; i++) { const dd = gd[i] + (i === 1 && leap ? 1 : 0); if (gdn < dd) break; gdn -= dd; }
  const p2 = (n) => String(n).padStart(2, "0");
  return gy + "-" + p2(i + 1) + "-" + p2(gdn + 1);
}
function g2j(gy, gm, gd) {
  const s = gy + "-" + String(gm).padStart(2, "0") + "-" + String(gd).padStart(2, "0");
  let jy = gy - 621;
  while (j2g(jy, 1, 1) > s) jy--;
  while (j2g(jy + 1, 1, 1) <= s) jy++;
  let jm = 1;
  for (let m = 12; m >= 1; m--) { if (j2g(jy, m, 1) <= s) { jm = m; break; } }
  return { jy, jm, jd: diffDays(j2g(jy, jm, 1), s) + 1 };
}
const J_MONTHS = ["فروردین", "اردیبهشت", "خرداد", "تیر", "مرداد", "شهریور", "مهر", "آبان", "آذر", "دی", "بهمن", "اسفند"];
function fmtFa(iso) {
  if (!iso) return "";
  const [y, m, d] = iso.split("-").map(Number);
  const j = g2j(y, m, d);
  return fa(j.jd) + " " + J_MONTHS[j.jm - 1];
}
const toMin = (h) => { const m = String(h || "").match(/^(\d{1,2}):(\d{2})$/); return m ? +m[1] * 60 + +m[2] : null; };
const toHHMM = (m) => String(Math.floor(m / 60)).padStart(2, "0") + ":" + String(m % 60).padStart(2, "0");

/* ---------- حالت هر چت ---------- */
const KEY = (id) => "chat:" + id;
async function loadState(env, chatId) {
  const raw = env.MEM ? await env.MEM.get(KEY(chatId)) : null;
  const s = raw ? JSON.parse(raw) : {};
  return Object.assign({ name: "", tasks: [], mem: [], lastAsk: "", awaiting: "", msgs: [] }, s);
}
async function saveState(env, chatId, s) {
  if (env.MEM) await env.MEM.put(KEY(chatId), JSON.stringify(s), { expirationTtl: 60 * 60 * 24 * 365 });
  return s;
}
const newId = () => "t" + Date.now().toString(36);

/* ---------- برنامه‌ریزی ---------- */
function taskMins(t) {
  if (t.mins) return t.mins;
  const n = t.title || "";
  if (/جلسه|تماس|ملاقات|ویزیت|دکتر/.test(n)) return 45;
  if (/گزارش|نوشتن|مقاله|طرح|پروژه/.test(n)) return 60;
  if (/خرید|پرداخت|قسط|فاکتور/.test(n)) return 25;
  return 40;
}
function replan(state) {
  const t = todayISO();
  const now = new Date(Date.now() + TZ_OFFSET);
  const from = Math.max(8 * 60, now.getUTCHours() * 60 + now.getUTCMinutes() + 5);
  const END = 22 * 60;
  const pool = state.tasks.filter((x) => !x.done && x.due && x.due <= t);
  if (!pool.length) return { say: "کار بازی برای امروز نداری؛ چیزی برای جابه‌جایی نیست.", moved: 0, pushed: 0 };
  const fixed = [];
  const float = [];
  pool.forEach((x) => {
    const m = toMin(x.time);
    if (m !== null && x.due === t && m >= from) fixed.push({ s: m, e: m + taskMins(x) });
    else float.push(x);
  });
  float.sort((a, b) => (a.due < b.due ? -1 : a.due > b.due ? 1 : 0));
  let busy = fixed.slice();
  let moved = 0, pushed = 0;
  const lines = [];
  float.forEach((x) => {
    const dur = taskMins(x);
    const slots = [];
    let cur = from;
    busy.slice().sort((a, b) => a.s - b.s).forEach((b) => { if (b.s > cur) slots.push({ s: cur, e: b.s }); cur = Math.max(cur, b.e + 10); });
    if (END > cur) slots.push({ s: cur, e: END });
    const slot = slots.find((s) => s.e - s.s >= dur);
    if (!slot) { x.due = addDays(t, 1); x.time = ""; pushed++; lines.push("«" + x.title + "» به فردا رفت"); return; }
    x.due = t; x.time = toHHMM(slot.s); busy = busy.concat([{ s: slot.s, e: slot.s + dur }]);
    moved++; lines.push("«" + x.title + "» ساعت " + fa(x.time));
  });
  return {
    say: "برنامه را دوباره چیدم: " + lines.slice(0, 6).join("، ") + ".",
    moved, pushed
  };
}

/* ---------- حافظه ---------- */
function memSync(state) {
  const t = todayISO();
  state.tasks.forEach((x) => {
    if (x.done || !x.due || x.due >= t) return;
    if (state.mem.some((m) => m.taskId === x.id)) return;
    state.mem.push({ id: "m" + Date.now().toString(36), taskId: x.id, text: x.title, due: x.due, status: "open", askedAt: "" });
  });
  state.mem.forEach((m) => {
    const task = state.tasks.find((x) => x.id === m.taskId);
    if (task && task.done) m.status = "done";
  });
}
function pendingAsk(state) {
  const t = todayISO();
  return state.mem.filter((m) => m.status === "open" && m.due < t && (!m.askedAt || diffDays(m.askedAt, t) >= 3));
}

/* ---------- پرامپت ---------- */
function systemPrompt(state) {
  const open = state.tasks.filter((x) => !x.done);
  return [
    "تو «دستیار» هستی: دستیار شخصی فارسی‌زبان، گرم، مختصر و کارآمد.",
    "همیشه فارسی محاوره‌ای و کوتاه جواب بده (حداکثر ۳ جمله).",
    "اگر کاربر فقط حرف می‌زند یا احساسش را می‌گوید، همدلی کن و سؤال بپرس؛ از حرف احساسی کار نساز.",
    "فقط وقتی کاربر صریحاً کار خواست action بساز.",
    "امروز (میلادی): " + todayISO() + " — شمسی: " + fmtFa(todayISO()) + ".",
    "کاربر: " + (state.name || "بدون نام"),
    "کارهای باز: " + (open.slice(0, 10).map((x) => x.title + (x.due ? "|" + x.due : "") + (x.time ? "|" + x.time : "")).join("؛ ") || "هیچ"),
    "حافظه/پیگیری‌ها: " + (state.mem.filter((m) => m.status === "open").slice(0, 5).map((m) => m.text + "(" + m.due + ")").join("؛ ") || "ندارد"),
    "اگر گفت برنامه‌اش به هم خورد یا جلسه‌ای عقب افتاد: action نوع replan.",
    'پاسخ را فقط JSON بده: {"say":"...","actions":[{"type":"add_task","title":"...","due":"2026-12-22","time":"09:00"}]}',
    "action های مجاز: add_task(title,due,time)، complete_task(query)، delete_task(query)، replan.",
    "due میلادی ISO؛ اگر تاریخ نگفت null بگذار و در say از او بپرس."
  ].join("\n");
}

/* ---------- هوش مصنوعی: AvalAI (ایران) یا Gemini ---------- */
async function callAI(env, systemText, parts) {
  // اگر AVALAI_KEY بگذاری، از سرویس ایرانی استفاده می‌شود (بدون فیلترشکن، پرداخت ریالی)
  if (env.AVALAI_KEY) {
    const model = env.AI_MODEL || "gpt-4o-mini";
    const text = parts.map((p) => (p.text ? p.text : "[صوت]")).join("\n");
    const res = await fetch("https://api.avalai.ir/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + env.AVALAI_KEY },
      body: JSON.stringify({
        model,
        temperature: 0.7,
        max_tokens: 800,
        response_format: { type: "json_object" },
        messages: [{ role: "system", content: systemText }, { role: "user", content: text }]
      })
    });
    if (!res.ok) throw new Error("AvalAI HTTP " + res.status);
    const data = await res.json();
    return parseJSON((((data.choices || [])[0] || {}).message || {}).content || "");
  }
  const key = env.GEMINI_KEY;
  if (!key) throw new Error("AVALAI_KEY یا GEMINI_KEY تنظیم نشده است");
  const url = "https://generativelanguage.googleapis.com/v1beta/models/" + MODEL + ":generateContent?key=" + encodeURIComponent(key);
  const body = {
    systemInstruction: { parts: [{ text: systemText }] },
    contents: [{ role: "user", parts }],
    generationConfig: { temperature: 0.7, maxOutputTokens: 800, responseMimeType: "application/json" }
  };
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error("Gemini HTTP " + res.status);
  const data = await res.json();
  const out = (((data.candidates || [])[0] || {}).content || {}).parts?.map((p) => p.text).join("") || "";
  return parseJSON(out);
}
function parseJSON(raw) {
  let txt = String(raw || "").trim().replace(/^```(?:json)?/i, "").replace(/```$/, "");
  try { return JSON.parse(txt); } catch (e) {
    const s = txt.indexOf("{"), en = txt.lastIndexOf("}");
    if (s >= 0 && en > s) { try { return JSON.parse(txt.slice(s, en + 1)); } catch (e2) {} }
  }
  return { say: txt, actions: [] };
}

/* ---------- اجرای اکشن ---------- */
function applyActions(state, actions) {
  const notes = [];
  (actions || []).forEach((a) => {
    if (!a || !a.type) return;
    if (a.type === "add_task" && a.title) {
      const due = /^\d{4}-\d{2}-\d{2}$/.test(a.due || "") ? a.due : todayISO();
      state.tasks.unshift({ id: newId(), title: String(a.title).trim(), due, time: a.time || "", done: false });
      notes.push("ثبت شد: «" + a.title + "» برای " + fmtFa(due) + (a.time ? " ساعت " + fa(a.time) : ""));
    } else if (a.type === "complete_task") {
      const q = String(a.query || "").trim();
      const t = state.tasks.find((x) => !x.done && (!q || x.title.includes(q))) || state.tasks.find((x) => !x.done);
      if (t) { t.done = true; notes.push("«" + t.title + "» انجام‌شده ثبت شد."); }
    } else if (a.type === "delete_task") {
      const q = String(a.query || "").trim();
      const n = state.tasks.length;
      state.tasks = state.tasks.filter((x) => !q || !x.title.includes(q));
      if (state.tasks.length !== n) notes.push("حذف شد.");
    } else if (a.type === "replan") {
      const r = replan(state);
      notes.push(r.say);
    }
  });
  return notes;
}

/* ---------- تلگرام ---------- */
async function tg(env, method, payload) {
  const res = await fetch("https://api.telegram.org/bot" + env.TG_TOKEN + "/" + method, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload)
  });
  return res.json().catch(() => ({}));
}
async function send(env, chatId, text, rows) {
  return tg(env, "sendMessage", {
    chat_id: chatId,
    text: String(text || "…").slice(0, 4000),
    parse_mode: "HTML",
    reply_markup: rows ? { inline_keyboard: rows } : undefined
  });
}
const KB = {
  inline_keyboard: [
    [{ text: "📋 کارهای امروز", callback_data: "list" }, { text: "🧭 برنامهٔ روز", callback_data: "plan" }],
    [{ text: "🧠 حافظه", callback_data: "mem" }, { text: "🔁 بازچینش", callback_data: "replan" }]
  ]
};
function listText(state) {
  const t = todayISO();
  const open = state.tasks.filter((x) => !x.done);
  if (!open.length) return "کاری برای امروز نداری. هر کاری گفتی ثبت می‌کنم.";
  return "کارهای باز تو:\n" + open.slice(0, 12).map((x) => (x.due < t ? "🔴 " : "• ") + x.title + (x.time ? " — ساعت " + fa(x.time) : "") + " — " + fmtFa(x.due)).join("\n");
}
function planText(state) {
  const t = todayISO();
  const rows = state.tasks.filter((x) => !x.done && x.due && x.time).sort((a, b) => (toMin(a.time) || 0) - (toMin(b.time) || 0));
  if (!rows.length) return "برنامهٔ ساعت‌دار نداری. بگو «بازچینش» تا برای امروز بچینم.";
  return "برنامهٔ " + fmtFa(t) + ":\n" + rows.map((x) => "🕐 " + fa(x.time) + " — " + x.title).join("\n");
}
function memText(state) {
  const open = state.mem.filter((m) => m.status === "open");
  if (!open.length) return "حافظه‌ام خالی است. کارهای عقب‌افتاده را نگه می‌دارم و پیگیری می‌کنم.";
  return "این‌ها را پیگیری می‌کنم:\n" + open.slice(0, 10).map((m) => "• " + m.text + " — " + fmtFa(m.due)).join("\n");
}

async function handleUpdate(env, update) {
  if (update.callback_query) {
    const cq = update.callback_query;
    const chatId = cq.message.chat.id;
    const state = await loadState(env, chatId);
    memSync(state);
    let out = "…";
    if (cq.data === "list") out = listText(state);
    else if (cq.data === "plan") out = planText(state);
    else if (cq.data === "mem") out = memText(state);
    else if (cq.data === "replan") out = replan(state).say;
    await tg(env, "answerCallbackQuery", { callback_query_id: cq.id });
    await send(env, chatId, out, KB.inline_keyboard);
    await saveState(env, chatId, state);
    return;
  }

  const msg = update.message || update.edited_message;
  if (!msg || !msg.chat) return;
  const chatId = msg.chat.id;
  const state = await loadState(env, chatId);
  if (!state.name) state.name = msg.from?.first_name || "";
  memSync(state);
  const incoming = (msg.text || msg.caption || "").trim();

  if (incoming === "/start") {
    await send(env, chatId,
      "سلام " + (state.name || "") + "! 👋\nمن دستیار تو هستم — همین دستیاری که در سایت داری، این‌جا در تلگرام.\n\n" +
      "با من حرف بزن یا <b>ویس</b> بفرست؛ کار ثبت می‌کنم، برنامه می‌چینم، اگر جلسه‌ای عقب افتاد بقیه را جابه‌جا می‌کنم و کارهای عقب‌افتاده را خودم پیگیری می‌کنم.\n\n" +
      "مثلاً: «یادم بذار فردا ساعت ۹ گزارش فروش را بفرستم»", KB.inline_keyboard);
    await saveState(env, chatId, state);
    return;
  }
  if (incoming === "/help") {
    await send(env, chatId, "کافی است فارسی بنویسی یا ویس بفرستی.\n• «برنامهٔ امروز»\n• «انجام دادم»\n• «جلسه عقب افتاد، بقیه را جابه‌جا کن»\n• «حافظه‌ات چی یادشه؟»", KB.inline_keyboard);
    return;
  }

  const awaiting = state.awaiting ? state.mem.find((m) => m.id === state.awaiting) : null;
  const p = awaiting || pendingAsk(state)[0];
  let audioPart = null;
  let userText = incoming;

  if (msg.voice || msg.audio) {
    const fileId = (msg.voice || msg.audio).file_id;
    const f = await tg(env, "getFile", { file_id: fileId });
    if (!f.ok) { await send(env, chatId, "فایل صوتی را نتوانستم بگیرم؛ یک بار دیگر بفرست."); return; }
    const audioRes = await fetch("https://api.telegram.org/file/bot" + env.TG_TOKEN + "/" + f.result.file_path);
    const buf = await audioRes.arrayBuffer();
    const b64 = btoa(String.fromCharCode(...new Uint8Array(buf)));
    audioPart = { inlineData: { mimeType: (msg.voice || msg.audio).mime_type || "audio/ogg", data: b64 } };
    userText = "[پیام صوتی]";
  } else if (!incoming) {
    await send(env, chatId, "فعلاً فقط متن و ویس را می‌فهمم.", KB.inline_keyboard);
    return;
  }

  const sys = systemPrompt(state) + (p ? "\nپیام قبلی تو این بود: «" + p.text + "» (" + p.due + ") و منتظر جواب «انجام دادم/نشد» هستی." : "");
  let result;
  try {
    result = await callAI(env, sys, audioPart ? [audioPart] : [{ text: "پیام کاربر: " + incoming }]);
  } catch (e) {
    result = { say: "الان نتوانستم به هوش مصنوعی وصل شوم (" + String(e.message || e).slice(0, 60) + "). با مغز داخلی جواب می‌دهم.", actions: [] };
    if (/یادم بذار|یادآوری|ثبت کن|اضافه کن/.test(userText)) {
      state.tasks.unshift({ id: newId(), title: userText.replace(/^(یادم بذار|یادآوری کن|ثبت کن|اضافه کن)\s*/, ""), due: todayISO(), time: "", done: false });
      result.say = "هوش مصنوعی وصل نبود، ولی کار را برای امروز ثبت کردم.";
    }
  }

  const notes = applyActions(state, result.actions);
  let out = (result.say || "").trim();
  if (notes.length) out += "\n\n" + notes.join("\n");
  if (p && /(آره|بله|انجام دادم|کردم|نشد|نه|خیر)/.test(userText)) {
    const task = state.tasks.find((x) => x.id === p.taskId);
    if (/(آره|بله|انجام دادم|کردم)/.test(userText)) { if (task) task.done = true; p.status = "done"; }
    else { if (task) { task.due = addDays(todayISO(), 1); task.time = ""; } p.due = addDays(todayISO(), 1); }
    p.askedAt = todayISO();
    state.awaiting = "";
  }
  const q = pendingAsk(state)[0];
  if (q) {
    q.askedAt = todayISO();
    state.awaiting = q.id;
    out += "\n\n" + q.text + " را " + fmtFa(q.due) + " قرار بود انجام بدهی؛ انجامش دادی؟";
  }
  await send(env, chatId, out || "…", KB.inline_keyboard);
  await saveState(env, chatId, state);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/health") return new Response("ok");
    if (request.method !== "POST") return new Response("دستیار تلگرام فعال است. آدرس وب‌هوک: /tg", { status: 200 });
    if (env.TG_SECRET) {
      const got = request.headers.get("x-telegram-bot-api-secret-token");
      if (got !== env.TG_SECRET) return new Response("forbidden", { status: 403 });
    }
    let update;
    try { update = await request.json(); } catch (e) { return new Response("bad json", { status: 400 }); }
    try { await handleUpdate(env, update); } catch (e) { console.error("update failed", e); }
    return new Response("ok");
  }
};
