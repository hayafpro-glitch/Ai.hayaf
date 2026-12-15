const crypto = require("crypto");
const BASE_PROMPT = require("../prompt.js");

const {
  VERIFY_TOKEN, WA_TOKEN, PHONE_NUMBER_ID, GEMINI_API_KEY,
  UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN, APP_SECRET,
} = process.env;
const RATE_PER_MIN = +(process.env.RATE_PER_MIN || 8);
const RATE_PER_DAY = +(process.env.RATE_PER_DAY || 150);
const UTC_OFFSET = process.env.UTC_OFFSET !== undefined ? +process.env.UTC_OFFSET : 3; // اليمن
const DEFAULT_AWAY_TEXT = "غير متاح حالياً. رسالتك وصلت وسأنقلها لهياف، وسيتواصل معك لاحقاً.";
const HUMAN_TTL = 7200; // ثانيتان: مدة إيقاف البوت بعد ردّك اليدوي
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";
const GRAPH = `https://graph.facebook.com/${process.env.GRAPH_VERSION || "v21.0"}`;
const digits = (s) => String(s || "").replace(/\D/g, "");
const OWNERS = (process.env.OWNER_NUMBERS || "").split(",").map(digits).filter(Boolean);
const MAX_TURNS = 10;
const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

/* ---------- Redis (Upstash REST) ---------- */
async function redis(commands) {
  if (!UPSTASH_REDIS_REST_URL) return null;
  const r = await fetch(`${UPSTASH_REDIS_REST_URL}/pipeline`, {
    method: "POST",
    headers: { Authorization: `Bearer ${UPSTASH_REDIS_REST_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(commands),
  });
  return r.json();
}
async function r1(cmd) {
  const res = await redis([cmd]);
  return res ? res[0].result : null;
}

/* ---------- WhatsApp ---------- */
async function wa(payload) {
  const r = await fetch(`${GRAPH}/${PHONE_NUMBER_ID}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${WA_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", ...payload }),
  });
  let data = null;
  try { data = await r.json(); } catch (e) {}
  if (!r.ok) { console.error("WhatsApp error:", JSON.stringify(data)); return { ok: false, error: data?.error }; }
  return { ok: true, id: data?.messages?.[0]?.id };
}
const sendText = (to, body) => wa({ to, type: "text", text: { body: clip(body, 4000) } });
const sendButtons = (to, body, buttons) =>
  wa({
    to, type: "interactive",
    interactive: {
      type: "button", body: { text: clip(body, 1000) },
      action: { buttons: buttons.slice(0, 3).map((b) => ({ type: "reply", reply: { id: b.id, title: clip(b.title, 20) } })) },
    },
  });
const sendList = (to, body, btn, rows) =>
  wa({
    to, type: "interactive",
    interactive: {
      type: "list", body: { text: clip(body, 1000) },
      action: {
        button: clip(btn, 20),
        sections: [{ title: "الخيارات", rows: rows.slice(0, 10).map((r) => ({ id: r.id, title: clip(r.title, 24), description: r.desc ? clip(r.desc, 72) : undefined })) }],
      },
    },
  });
const markReadTyping = (id) => wa({ status: "read", message_id: id, typing_indicator: { type: "text" } });

function waFormat(t) {
  return t
    .replace(/\*\*(.+?)\*\*/gs, "*$1*")
    .replace(/^#{1,6}\s*(.+)$/gm, "*$1*")
    .replace(/^\s*\*\s+/gm, "- ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

async function fetchMedia(id) {
  const h = { Authorization: `Bearer ${WA_TOKEN}` };
  const meta = await (await fetch(`${GRAPH}/${id}`, { headers: h })).json();
  if (!meta.url) return null;
  if (meta.file_size && meta.file_size > 15 * 1024 * 1024) return { tooBig: true };
  const r = await fetch(meta.url, { headers: h });
  const buf = Buffer.from(await r.arrayBuffer());
  return { data: buf.toString("base64"), mime: String(meta.mime_type || "").split(";")[0] };
}

/* ---------- Gemini ---------- */
async function askGemini(system, history, parts) {
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": GEMINI_API_KEY },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: [...history, { role: "user", parts }],
    }),
  });
  const data = await r.json();
  const out = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("");
  if (!out) console.error("Gemini error:", JSON.stringify(data));
  return out || null;
}

async function buildSystem(isFirst, from) {
  const [persona, kb, note] = await Promise.all([r1(["GET", "persona"]), r1(["LRANGE", "kb", "0", "-1"]), r1(["HGET", "notes", from])]);
  let p = BASE_PROMPT;
  if (persona) p += `\nتعليمات إضافية من هياف عن شخصيتك وأسلوبك (لها الأولوية):\n${persona}\n`;
  if (kb && kb.length) p += `\nمعلومات علّمك إياها هياف:\n${kb.map((x) => "- " + x).join("\n")}\n`;
  if (note) p += `\nملاحظة سرية من هياف عن هذا الشخص تحديداً (التزم بها في أسلوبك معه، ولا تذكرها له أبداً):\n${note}\n`;
  p += isFirst
    ? "\nهذه أول رسالة من هذا الشخص: رحّب به ترحيباً موجزاً جداً.\n"
    : "\nالمحادثة مستمرة مع هذا الشخص: لا تعد التحية ولا الترحيب، وكمّل مباشرة.\n";
  return p;
}

/* ---------- ذاكرة المحادثة ---------- */
async function isDuplicate(id) {
  const res = await r1(["SET", `seen:${id}`, "1", "NX", "EX", "3600"]);
  return res !== null && res !== "OK";
}
async function getHistory(from) {
  const res = await r1(["LRANGE", `chat:${from}`, "0", "-1"]);
  return res ? res.map((s) => JSON.parse(s)) : [];
}
async function saveTurn(from, userText, botText) {
  await redis([
    ["RPUSH", `chat:${from}`, JSON.stringify({ role: "user", parts: [{ text: userText }] }), JSON.stringify({ role: "model", parts: [{ text: botText }] })],
    ["LTRIM", `chat:${from}`, String(-MAX_TURNS * 2), "-1"],
    ["EXPIRE", `chat:${from}`, "604800"],
  ]);
}

/* ---------- لوحة التحكم (للمالك فقط) ---------- */
const HELP = `*أوامر التحكم*

- *قائمة* ← لوحة الأزرار
- *تعلّم: ...* ← يحفظ معلومة
- *المعلومات* ← المحفوظ
- *احذف 3* ← يحذف رقم 3
- *الشخصية: ...* ← يغيّر أسلوبه
- *مسح الشخصية* ← يرجعها للأصل
- *اوقف 967...* ← يتجاهل رقماً
- *شغّل 967...* ← يرجّعه
- *الموقوفين* ← القائمة
- *ملاحظة 967...: نص* ← ملاحظة عن شخص
- *ملاحظة 967...* ← تعرضها
- *احذف ملاحظة 967...* ← تحذفها
- *الملاحظات* ← كل الملاحظات
- *غياب 23:00-07:00* ← يحدد فترة الغياب
- *غياب رسالة: ...* ← رسالة الغياب
- *غياب صمت* ← لا يرد وقت الغياب
- *غياب ايقاف* ← يلغي الغياب
- *غياب* ← الحالة
- *رد 967...: نص* ← ترد على شخص بنفسك
- *انهاء 967...* ← ترجّعه للبوت
- *ايقاف* / *تشغيل* ← للجميع
- *اشعارات تشغيل* / *اشعارات ايقاف*

_وأسهل طريقة للرد: اسحب أي إشعار وردّ عليه._`;

function normNum(x) {
  let d = digits(x);
  if (d.startsWith("00")) d = d.slice(2);
  if (d.length === 9 && d.startsWith("7")) d = "967" + d;
  else if (d.length === 10 && d.startsWith("0")) d = "967" + d.slice(1);
  return d;
}

async function showMenu(to) {
  const [paused, notifyOff] = await Promise.all([r1(["GET", "paused"]), r1(["GET", "notify_off"])]);
  await sendList(to, "*لوحة التحكم*\nاختر ما تريد.", "فتح القائمة", [
    { id: "m_kb", title: "المعلومات المحفوظة", desc: "عرض أو حذف" },
    { id: "m_learn", title: "تعليمه معلومة", desc: "كيف تضيف شيئاً جديداً" },
    { id: "m_persona", title: "الشخصية والأسلوب", desc: "عرض أو مسح" },
    { id: "m_muted", title: "الأرقام الموقوفة", desc: "اضغط رقماً لإعادته" },
    { id: "m_notes", title: "ملاحظات الأشخاص", desc: "أسلوب خاص مع كل شخص" },
    { id: "m_away", title: "وضع الغياب", desc: "ساعات عدم التوفر" },
    paused ? { id: "m_resume", title: "تشغيل البوت", desc: "البوت متوقف عن الجميع الآن" } : { id: "m_pause", title: "إيقاف البوت للجميع", desc: "يتجاهل كل الناس" },
    { id: "m_notify", title: notifyOff ? "تفعيل الإشعارات" : "إيقاف الإشعارات", desc: notifyOff ? "الإشعارات متوقفة الآن" : "إشعار عند كل محادثة جديدة" },
    { id: "m_help", title: "الأوامر النصية", desc: "قائمة كل الأوامر" },
  ]);
}

async function showKb(to) {
  const kb = await r1(["LRANGE", "kb", "0", "-1"]);
  if (!kb || !kb.length) return sendText(to, "ما علّمتني شيئاً بعد.\nاكتب: *تعلّم:* ثم المعلومة.");
  const extra = kb.length > 10 ? `\nيوجد ${kb.length - 10} أخرى، احذفها برقمها: *احذف 11*` : "";
  return sendList(to, `*المعلومات المحفوظة* (${kb.length})\nاختر واحدة لعرضها أو حذفها.${extra}`, "عرض", kb.map((x, i) => ({ id: `kb_${i}`, title: `${i + 1}. ${x}`, desc: x })));
}

async function showMuted(to) {
  const list = await r1(["SMEMBERS", "muted"]);
  if (!list || !list.length) return sendText(to, "ما فيه أحد موقوف.");
  return sendList(to, "*الأرقام الموقوفة*\nاضغط رقماً لإعادة تشغيل البوت معه.", "عرض", list.map((n) => ({ id: `unmute_${n}`, title: `+${n}`, desc: "إعادة التشغيل" })));
}

async function removeKb(i) {
  const kb = (await r1(["LRANGE", "kb", "0", "-1"])) || [];
  if (i < 0 || i >= kb.length) return false;
  kb.splice(i, 1);
  const cmds = [["DEL", "kb"]];
  if (kb.length) cmds.push(["RPUSH", "kb", ...kb]);
  await redis(cmds);
  return true;
}

/* ---------- الغياب والملاحظات ---------- */
const fmtT = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
function localMinutes() {
  const d = new Date(Date.now());
  return (((d.getUTCHours() * 60 + d.getUTCMinutes() + UTC_OFFSET * 60) % 1440) + 1440) % 1440;
}
function inWindow(a) {
  const t = localMinutes();
  return a.s < a.e ? t >= a.s && t < a.e : t >= a.s || t < a.e;
}
async function getAway() {
  const v = await r1(["GET", "away"]);
  try { return v ? JSON.parse(v) : null; } catch (e) { return null; }
}
const setAway = (o) => r1(["SET", "away", JSON.stringify(o)]);

async function awayStatus(to) {
  const a = await getAway();
  if (!a) return sendText(to, "وضع الغياب غير مفعّل.\nلتفعيله اكتب: *غياب 23:00-07:00*");
  return sendButtons(to, `*وضع الغياب*\nالفترة: ${fmtT(a.s)} ← ${fmtT(a.e)} (UTC${UTC_OFFSET >= 0 ? "+" : ""}${UTC_OFFSET})\nالنمط: ${a.mode === "silent" ? "صمت (لا يرد)" : "رسالة ثابتة"}\n${a.mode === "silent" ? "" : `الرسالة: ${a.text || DEFAULT_AWAY_TEXT}`}`, [
    { id: "m_away_off", title: "إيقاف الغياب" }, { id: "m_menu", title: "رجوع" },
  ]);
}

async function showNotes(to) {
  const flat = (await r1(["HGETALL", "notes"])) || [];
  if (!flat.length) return sendText(to, "ما فيه ملاحظات.\nاكتب: *ملاحظة 967...: نص*");
  const rows = [];
  for (let i = 0; i < flat.length; i += 2) rows.push({ id: `note_${flat[i]}`, title: `+${flat[i]}`, desc: flat[i + 1] });
  return sendList(to, `*ملاحظات الأشخاص* (${rows.length})\nاختر رقماً لعرضها أو حذفها.`, "عرض", rows);
}

async function ownerAction(to, id) {
  let m;
  switch (true) {
    case id === "m_menu": return showMenu(to);
    case id === "m_kb": return showKb(to);
    case id === "m_learn": return sendText(to, "اكتب:\n*تعلّم:* ثم المعلومة\n\nمثال:\n_تعلّم: أرد على الرسائل بعد الساعة 5 مساءً_");
    case id === "m_persona": {
      const p = await r1(["GET", "persona"]);
      return sendButtons(to, p ? `*الشخصية الحالية*\n${p}\n\nلتغييرها اكتب: *الشخصية: ...*` : "الشخصية الأصلية (هادئ، قليل الكلام، ذو هيبة).\n\nلتعديلها اكتب: *الشخصية: ...*", [
        { id: "m_persona_clear", title: "مسح الشخصية" }, { id: "m_menu", title: "رجوع" },
      ]);
    }
    case id === "m_persona_clear": await r1(["DEL", "persona"]); return sendText(to, "رجعت للأصل ✅");
    case id === "m_muted": return showMuted(to);
    case id === "m_pause": await r1(["SET", "paused", "1"]); return sendText(to, "البوت متوقف عن الجميع ⛔\nأرسل *تشغيل* لإعادته.");
    case id === "m_resume": await r1(["DEL", "paused"]); return sendText(to, "البوت يعمل ✅");
    case id === "m_notify": {
      const off = await r1(["GET", "notify_off"]);
      if (off) await r1(["DEL", "notify_off"]); else await r1(["SET", "notify_off", "1"]);
      return sendText(to, off ? "الإشعارات مفعّلة ✅" : "الإشعارات متوقفة ⛔");
    }
    case id === "m_help": return sendText(to, HELP);
    case id === "m_notes": return showNotes(to);
    case id === "m_away": return awayStatus(to);
    case id === "m_away_off": await r1(["DEL", "away"]); return sendText(to, "أُوقف وضع الغياب ✅");
    case !!(m = id.match(/^note_(\d+)$/)): {
      const n = await r1(["HGET", "notes", m[1]]);
      if (!n) return sendText(to, "غير موجودة.");
      return sendButtons(to, `*+${m[1]}*\n${n}`, [{ id: `notedel_${m[1]}`, title: "حذف" }, { id: "m_notes", title: "رجوع" }]);
    }
    case !!(m = id.match(/^notedel_(\d+)$/)): await r1(["HDEL", "notes", m[1]]); return sendText(to, "انحذفت 🗑️");
    case !!(m = id.match(/^kb_(\d+)$/)): {
      const kb = (await r1(["LRANGE", "kb", "0", "-1"])) || [];
      const i = +m[1];
      if (!kb[i]) return sendText(to, "غير موجودة.");
      return sendButtons(to, `*${i + 1}.* ${kb[i]}`, [{ id: `delok_${i}`, title: "حذف" }, { id: "m_kb", title: "رجوع" }]);
    }
    case !!(m = id.match(/^delok_(\d+)$/)): return sendText(to, (await removeKb(+m[1])) ? "انحذفت 🗑️" : "غير موجودة.");
    case !!(m = id.match(/^release_(\d+)$/)): await r1(["DEL", `human:${m[1]}`]); return sendText(to, `رجّعت البوت مع +${m[1]} ✅`);
    case !!(m = id.match(/^mute_(\d+)$/)): await r1(["SADD", "muted", m[1]]); return sendText(to, `أوقفت البوت عن +${m[1]} ⛔`);
    case !!(m = id.match(/^unmute_(\d+)$/)): await r1(["SREM", "muted", m[1]]); return sendText(to, `رجّعت البوت مع +${m[1]} ✅`);
  }
}

const NEEDS_REDIS = /^(تعلّم|تعلم|المعلومات|احذف|حذف|الشخصية|الأسلوب|الاسلوب|مسح الشخصية|اوقف|أوقف|شغل|شغّل|الموقوفين|رد\s+\+?\d|انهاء|إنهاء|ملاحظة|الملاحظات|غياب|ايقاف|إيقاف|تشغيل|اشعارات|إشعارات|قائمة)/;

// يرجع true إذا كانت الرسالة أمراً وتمت معالجتها
async function ownerText(to, text) {
  const t = text.trim();
  const tn = t.replace(/[٠-٩]/g, (d) => "٠١٢٣٤٥٦٧٨٩".indexOf(d));
  let m;
  if (/^(مساعدة|الاوامر|الأوامر)$/.test(t)) { await sendText(to, HELP); return true; }
  if (!NEEDS_REDIS.test(t)) return false;
  if (!UPSTASH_REDIS_REST_URL) { await sendText(to, "Upstash غير مربوط. أضف UPSTASH_REDIS_REST_URL و UPSTASH_REDIS_REST_TOKEN في Vercel."); return true; }

  if (/^(قائمة|القائمة|menu)$/i.test(t)) { await showMenu(to); return true; }
  if ((m = t.match(/^(?:تعلّم|تعلم)\s*[:：]?\s*([\s\S]+)/))) { await r1(["RPUSH", "kb", m[1].trim()]); await sendText(to, "حُفظت ✅"); return true; }
  if (/^(المعلومات|قائمة المعلومات)$/.test(t)) { await showKb(to); return true; }
  if ((m = tn.match(/^(?:احذف|حذف)\s+(\d+)$/))) { await sendText(to, (await removeKb(+m[1] - 1)) ? "انحذفت 🗑️" : "الرقم غير موجود."); return true; }
  if ((m = t.match(/^(?:الشخصية|الأسلوب|الاسلوب)\s*[:：]\s*([\s\S]+)/))) { await r1(["SET", "persona", m[1].trim()]); await sendText(to, "تم تغيير الشخصية ✅"); return true; }
  if (t === "مسح الشخصية") { await r1(["DEL", "persona"]); await sendText(to, "رجعت للأصل ✅"); return true; }
  if ((m = tn.match(/^(?:اوقف|أوقف)\s+(\+?[\d\s-]{7,})$/))) { const n = normNum(m[1]); await r1(["SADD", "muted", n]); await sendText(to, `أوقفت البوت عن +${n} ⛔`); return true; }
  if ((m = tn.match(/^(?:شغل|شغّل)\s+(\+?[\d\s-]{7,})$/))) { const n = normNum(m[1]); await r1(["SREM", "muted", n]); await sendText(to, `رجّعت البوت مع +${n} ✅`); return true; }
  if (t === "الموقوفين") { await showMuted(to); return true; }
  if ((m = tn.match(/^رد\s+(\+?[\d\s-]{7,})\s*[:：]\s*([\s\S]+)/))) { await ownerReplyTo(to, normNum(m[1]), m[2].trim()); return true; }
  if ((m = tn.match(/^(?:انهاء|إنهاء)\s+(\+?[\d\s-]{7,})$/))) { const n = normNum(m[1]); await r1(["DEL", `human:${n}`]); await sendText(to, `رجّعت البوت مع +${n} ✅`); return true; }
  // ملاحظات الأشخاص
  if ((m = tn.match(/^ملاحظة\s+(\+?[\d\s-]{7,})\s*[:：]\s*([\s\S]+)/))) { const n = normNum(m[1]); await r1(["HSET", "notes", n, m[2].trim()]); await sendText(to, `حُفظت ملاحظة +${n} ✅`); return true; }
  if ((m = tn.match(/^ملاحظة\s+(\+?[\d\s-]{7,})$/))) { const n = normNum(m[1]); const v = await r1(["HGET", "notes", n]); await sendText(to, v ? `*+${n}*\n${v}` : "ما فيه ملاحظة لهذا الرقم."); return true; }
  if ((m = tn.match(/^(?:احذف|حذف)\s+ملاحظة\s+(\+?[\d\s-]{7,})$/))) { const n = normNum(m[1]); await r1(["HDEL", "notes", n]); await sendText(to, "انحذفت 🗑️"); return true; }
  if (t === "الملاحظات") { await showNotes(to); return true; }
  // وضع الغياب
  if (t === "غياب") { await awayStatus(to); return true; }
  if ((m = tn.match(/^غياب\s+(\d{1,2})(?::(\d{2}))?\s*-\s*(\d{1,2})(?::(\d{2}))?$/))) {
    const h1 = +m[1], mi1 = +(m[2] || 0), h2 = +m[3], mi2 = +(m[4] || 0);
    if (h1 > 23 || h2 > 23 || mi1 > 59 || mi2 > 59 || h1 * 60 + mi1 === h2 * 60 + mi2) { await sendText(to, "صيغة غير صحيحة. مثال: *غياب 23:00-07:00*"); return true; }
    const cur = (await getAway()) || { mode: "msg", text: DEFAULT_AWAY_TEXT };
    await setAway({ ...cur, s: h1 * 60 + mi1, e: h2 * 60 + mi2 });
    await awayStatus(to); return true;
  }
  if ((m = t.match(/^غياب\s+رسالة\s*[:：]\s*([\s\S]+)/))) {
    const cur = await getAway();
    if (!cur) { await sendText(to, "حدد الفترة أولاً: *غياب 23:00-07:00*"); return true; }
    await setAway({ ...cur, mode: "msg", text: m[1].trim() }); await awayStatus(to); return true;
  }
  if (t === "غياب صمت") {
    const cur = await getAway();
    if (!cur) { await sendText(to, "حدد الفترة أولاً: *غياب 23:00-07:00*"); return true; }
    await setAway({ ...cur, mode: "silent" }); await awayStatus(to); return true;
  }
  if (/^غياب\s+(ايقاف|إيقاف|الغاء|إلغاء)$/.test(t)) { await r1(["DEL", "away"]); await sendText(to, "أُوقف وضع الغياب ✅"); return true; }
  if (/^(ايقاف|إيقاف)$/.test(t)) { await ownerAction(to, "m_pause"); return true; }
  if (t === "تشغيل") { await ownerAction(to, "m_resume"); return true; }
  if ((m = t.match(/^(?:اشعارات|إشعارات)\s+(تشغيل|ايقاف|إيقاف)$/))) {
    if (m[1] === "تشغيل") await r1(["DEL", "notify_off"]); else await r1(["SET", "notify_off", "1"]);
    await sendText(to, m[1] === "تشغيل" ? "الإشعارات مفعّلة ✅" : "الإشعارات متوقفة ⛔");
    return true;
  }
  return false;
}

/* ---------- إشعار المالك ---------- */
const REPLY_HINT = "\n\n_للرد عليه: اسحب هذه الرسالة وردّ عليها._";

// يرسل لكل المالكين ويربط الرسالة بالعميل ليتمكن المالك من الرد بالسحب
async function sendToOwners(customer, body, buttons) {
  for (const o of OWNERS) {
    const r = await sendButtons(o, body + REPLY_HINT, buttons);
    if (r.ok && r.id) await r1(["SET", `relay:${r.id}`, customer, "EX", "604800"]);
  }
}

async function notifyOwners(from, name, inText, reply) {
  if (!OWNERS.length || !UPSTASH_REDIS_REST_URL) return;
  if (await r1(["GET", "notify_off"])) return;
  if ((await r1(["SET", `notified:${from}`, "1", "NX", "EX", "1800"])) !== "OK") return;
  const body = `*محادثة جديدة*\n${name ? name + " — " : ""}+${from}\n\n"${clip(inText, 200)}"\n\n*رد البوت:*\n${clip(reply, 250)}`;
  await sendToOwners(from, body, [{ id: `mute_${from}`, title: "إيقاف البوت عنه" }]);
}

// نقل فوري لرسالة تحتاج هياف (يعمل حتى لو الإشعارات متوقفة)
async function relayToOwners(from, name, inText) {
  if (!OWNERS.length) return;
  await r1(["SET", `notified:${from}`, "1", "EX", "1800"]);
  const body = `*رسالة تحتاج انتباهك*\n${name ? name + " — " : ""}+${from}\n\n"${clip(inText, 600)}"`;
  await sendToOwners(from, body, [{ id: `mute_${from}`, title: "إيقاف البوت عنه" }]);
}

// رسالة عميل أثناء تدخّلك اليدوي: تصلك مباشرة بدون رد من البوت
async function forwardHuman(from, name, inText) {
  const body = `*${name ? name + " — " : ""}+${from}*\n\n"${clip(inText, 600)}"`;
  await sendToOwners(from, body, [{ id: `release_${from}`, title: "إرجاع للبوت" }]);
}

// المالك يرد بنفسه على عميل
async function ownerReplyTo(owner, target, text) {
  const r = await sendText(target, text);
  if (!r.ok) {
    return sendText(owner, r.error?.code === 131047 ? "تعذّر الإرسال: مرّت 24 ساعة على آخر رسالة منه." : "تعذّر الإرسال، تأكد من الرقم.");
  }
  await r1(["SET", `human:${target}`, "1", "EX", String(HUMAN_TTL)]);
  return sendButtons(owner, `أُرسلت إلى +${target} ✅\nالبوت متوقف معه ساعتين.`, [{ id: `release_${target}`, title: "إرجاع للبوت" }]);
}

// حد الرسائل لكل رقم
async function rateLimited(from) {
  const res = await redis([
    ["INCR", `rl:${from}`], ["EXPIRE", `rl:${from}`, "60", "NX"],
    ["INCR", `rd:${from}`], ["EXPIRE", `rd:${from}`, "86400", "NX"],
  ]);
  if (!res) return false;
  const perMin = res[0].result, perDay = res[2].result;
  if (perMin > RATE_PER_MIN || perDay > RATE_PER_DAY) {
    if (perMin === RATE_PER_MIN + 1) await sendText(from, "تمهّل قليلاً.");
    return true;
  }
  return false;
}

/* ---------- المحادثة ---------- */
const labelOf = (msg) =>
  (msg.type === "text" ? msg.text.body : msg.type === "audio" ? "[رسالة صوتية]" : msg.type === "image" ? `[صورة] ${msg.image?.caption || ""}` : `[${msg.type}]`).trim();

async function handleAway(from, name, msg, away) {
  const label = labelOf(msg);
  const text = away.text || DEFAULT_AWAY_TEXT;
  if (away.mode !== "silent" && (await r1(["SET", `awaysent:${from}`, "1", "NX", "EX", "21600"])) === "OK") await sendText(from, text);
  await notifyOwners(from, name, label, away.mode === "silent" ? "(وضع الغياب: لم يُرد)" : text);
}

async function chat(from, msg, name, isOwner) {
  if (!isOwner) {
    if (await r1(["GET", "paused"])) return;
    if ((await r1(["SISMEMBER", "muted", from])) === 1) return;
    if (await rateLimited(from)) return;
    if (await r1(["GET", `human:${from}`])) {
      return forwardHuman(from, name, labelOf(msg));
    }
    const away = await getAway();
    if (away && away.s !== undefined && inWindow(away)) return handleAway(from, name, msg, away);
  }
  await markReadTyping(msg.id);

  let parts, saved, inText;
  if (msg.type === "text") {
    inText = msg.text.body.slice(0, 2000); parts = [{ text: inText }]; saved = inText;
  } else if (msg.type === "audio" || msg.type === "image") {
    const media = await fetchMedia(msg[msg.type].id);
    if (!media || media.tooBig) return sendText(from, "ما استطعت فتحها. أرسلها نصاً.");
    const cap = msg.image?.caption || "";
    parts = [
      { inline_data: { mime_type: media.mime || msg[msg.type].mime_type, data: media.data } },
      { text: msg.type === "audio" ? "(رسالة صوتية من الشخص، افهمها وردّ على محتواها)" : cap || "(صورة من الشخص، افهمها وردّ عليها)" },
    ];
    inText = msg.type === "audio" ? "[رسالة صوتية]" : `[صورة] ${cap}`.trim();
    saved = inText;
  } else {
    return sendText(from, "أستقبل النص والصوت والصور فقط.");
  }

  const history = await getHistory(from);
  const system = await buildSystem(history.length === 0, from);
  const raw = await askGemini(system, history, parts);
  const relay = !!raw && /\[\[نقل\]\]/.test(raw);
  const reply = waFormat((raw || "تعذّر الرد الآن. أعد المحاولة بعد قليل.").replace(/\[\[نقل\]\]/g, ""));
  await sendText(from, reply);
  if (raw) await saveTurn(from, saved, reply);
  if (!isOwner) {
    if (relay) await relayToOwners(from, name, inText);
    else await notifyOwners(from, name, inText, reply);
  }
}

/* ---------- المدخل ---------- */
function readRaw(req) {
  return new Promise((resolve, reject) => {
    const c = [];
    req.on("data", (d) => c.push(d));
    req.on("end", () => resolve(Buffer.concat(c)));
    req.on("error", reject);
  });
}

// بديل عند عدم توفر النص الخام: يعيد التسلسل بنفس طريقة Meta (يونيكود مهرّب و \/)
function metaStringify(obj) {
  return JSON.stringify(obj)
    .replace(/[\u0080-\uffff]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"))
    .replace(/\//g, "\\/");
}

function verifySignature(req, raw, body) {
  const sig = String(req.headers["x-hub-signature-256"] || "");
  const payload = raw || Buffer.from(metaStringify(body));
  const expected = "sha256=" + crypto.createHmac("sha256", APP_SECRET).update(payload).digest("hex");
  const a = Buffer.from(sig), b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function handler(req, res) {
  if (req.method === "GET") {
    const q = req.query || Object.fromEntries(new URL(req.url, "http://x").searchParams);
    if (q["hub.mode"] === "subscribe" && q["hub.verify_token"] === VERIFY_TOKEN) return res.status(200).send(q["hub.challenge"]);
    return res.status(403).send("Forbidden");
  }
  if (req.method !== "POST") return res.status(405).end();

  try {
    let raw = null, body = req.body;
    if (body === undefined) raw = await readRaw(req);
    else if (Buffer.isBuffer(body) || typeof body === "string") raw = Buffer.from(body);
    if (raw) {
      try { body = JSON.parse(raw.toString("utf8")); } catch (e) { return res.status(400).end(); }
    }
    if (APP_SECRET && !verifySignature(req, raw, body)) {
      console.error("Signature check failed", raw ? "(raw body)" : "(re-serialized body)");
      return res.status(401).end();
    }

    const value = body?.entry?.[0]?.changes?.[0]?.value;
    const msg = value?.messages?.[0];
    if (!msg || value?.metadata?.phone_number_id !== PHONE_NUMBER_ID) return res.status(200).end();
    if (await isDuplicate(msg.id)) return res.status(200).end();

    const from = digits(msg.from);
    const isOwner = OWNERS.includes(from);
    const name = value?.contacts?.[0]?.profile?.name || "";

    if (msg.type === "interactive") {
      if (isOwner) {
        const id = msg.interactive?.button_reply?.id || msg.interactive?.list_reply?.id;
        if (id) await ownerAction(from, id);
      }
      return res.status(200).end();
    }

    if (isOwner && msg.type === "text") {
      if (msg.context?.id) {
        const target = await r1(["GET", `relay:${msg.context.id}`]);
        if (target) { await ownerReplyTo(from, target, msg.text.body); return res.status(200).end(); }
      }
      if (await ownerText(from, msg.text.body)) return res.status(200).end();
    }

    await chat(from, msg, name, isOwner);
  } catch (e) {
    console.error(e);
  }
  return res.status(200).end();
}

module.exports = handler;
module.exports.config = { api: { bodyParser: false } };
