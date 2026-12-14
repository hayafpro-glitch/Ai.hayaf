const SYSTEM_PROMPT = require("../prompt.js");

const {
  VERIFY_TOKEN, WA_TOKEN, PHONE_NUMBER_ID, GEMINI_API_KEY,
  GEMINI_MODEL = "gemini-2.5-flash",
  GRAPH_VERSION = "v21.0",
  UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN,
} = process.env;

const MAX_TURNS = 10; // عدد الرسائل المحفوظة للذاكرة

async function redis(commands) {
  if (!UPSTASH_REDIS_REST_URL) return null;
  const r = await fetch(`${UPSTASH_REDIS_REST_URL}/pipeline`, {
    method: "POST",
    headers: { Authorization: `Bearer ${UPSTASH_REDIS_REST_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(commands),
  });
  return r.json();
}

async function isDuplicate(id) {
  const res = await redis([["SET", `seen:${id}`, "1", "NX", "EX", "3600"]]);
  return res ? res[0].result !== "OK" : false;
}

async function getHistory(from) {
  const res = await redis([["LRANGE", `chat:${from}`, "0", "-1"]]);
  if (!res) return [];
  return res[0].result.map((s) => JSON.parse(s));
}

async function saveTurn(from, userText, botText) {
  await redis([
    ["RPUSH", `chat:${from}`, JSON.stringify({ role: "user", parts: [{ text: userText }] }),
      JSON.stringify({ role: "model", parts: [{ text: botText }] })],
    ["LTRIM", `chat:${from}`, String(-MAX_TURNS * 2), "-1"],
    ["EXPIRE", `chat:${from}`, "604800"],
  ]);
}

async function askGemini(history, text) {
  const r = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": GEMINI_API_KEY },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
        contents: [...history, { role: "user", parts: [{ text }] }],
      }),
    }
  );
  const data = await r.json();
  const out = data?.candidates?.[0]?.content?.parts?.map((p) => p.text).join("");
  if (!out) console.error("Gemini error:", JSON.stringify(data));
  return out || null;
}

async function sendWhatsApp(to, body) {
  const r = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${PHONE_NUMBER_ID}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${WA_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", to, type: "text", text: { body } }),
  });
  if (!r.ok) console.error("WhatsApp send error:", await r.text());
}

module.exports = async (req, res) => {
  if (req.method === "GET") {
    const q = req.query;
    if (q["hub.mode"] === "subscribe" && q["hub.verify_token"] === VERIFY_TOKEN) {
      return res.status(200).send(q["hub.challenge"]);
    }
    return res.status(403).send("Forbidden");
  }

  if (req.method !== "POST") return res.status(405).end();

  try {
    const value = req.body?.entry?.[0]?.changes?.[0]?.value;
    const msg = value?.messages?.[0];
    if (!msg || value?.metadata?.phone_number_id !== PHONE_NUMBER_ID) return res.status(200).end();
    if (await isDuplicate(msg.id)) return res.status(200).end();

    const from = msg.from;
    if (msg.type !== "text") {
      await sendWhatsApp(from, "حياك الله، حالياً أقدر أرد على الرسائل النصية فقط. اكتب لي سؤالك 🌹");
      return res.status(200).end();
    }

    const text = msg.text.body;
    const history = await getHistory(from);
    const reply = (await askGemini(history, text)) || "عذراً، صار عندي خلل بسيط. جرّب ترسل رسالتك مرة ثانية.";
    await sendWhatsApp(from, reply);
    await saveTurn(from, text, reply);
  } catch (e) {
    console.error(e);
  }
  return res.status(200).end();
};
