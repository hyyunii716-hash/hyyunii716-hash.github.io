// gemini-proxy/api/generate-avatar.js
// Vercel Serverless Function（Node.js 18+，內建 fetch）
// POST /api/generate-avatar   body: { imageBase64: string, mimeType?: "image/jpeg" | "image/png" | "image/webp" }
// 成功 200: { ok: true, image: { mimeType, base64, dataUrl }, text }
// 失敗  4xx/5xx: { ok: false, error: { code, message } }

export const config = { maxDuration: 60 }; // 生圖通常 10～30 秒，給函式最多 60 秒

// ───── 可用環境變數調整（在 Vercel 專案 Settings → Environment Variables 設定） ─────
const MODEL = process.env.GEMINI_MODEL || "gemini-3.1-flash-image";
const API_BASE = process.env.GEMINI_API_BASE || "https://generativelanguage.googleapis.com/v1";
const UPSTREAM_TIMEOUT_MS = Number(process.env.UPSTREAM_TIMEOUT_MS || 50000);
// 允許呼叫的網域（逗號分隔）。⚠️ 替換成你的網域；本機測試可加 http://127.0.0.1:5501
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS ||
  "https://hyyunii716-hash.github.io,http://127.0.0.1:5501,http://localhost:5501")
  .split(",").map((s) => s.trim()).filter(Boolean);

const ALLOWED_MIME = new Set(["image/jpeg", "image/png", "image/webp"]);
const MAX_BASE64_CHARS = 4_000_000; // 約 3MB 圖片；Vercel 請求上限約 4.5MB

const PROMPT = [
  "Use the person in the reference photo as the subject. Preserve their identity, facial features, hairstyle, clothing and real skin texture.",
  "Create a miniature 3D cartoon version of this same person: a hyper-realistic, cinematic, high-end 3D animated character (like a feature-film character), NOT a toy, doll or figurine.",
  "The mini character wears the same outfit, has an exaggerated, funny facial expression, an enlarged cartoon head, and naturally extended arms and legs in a lively full-body pose, as if it were alive.",
  "Realistic hands with correct anatomy and believable proportions for a stylized character.",
  "Dark, clean, solid background. Cinematic lighting with soft rim light and gentle shadows.",
  "No text, no captions, no watermark, no logo. Single character, centered, full body visible.",
].join(" ");

// 很簡單的每 IP 限流（同一個函式實例內有效，冷啟動會重置；正式上線建議改用 Vercel KV / Upstash）
const RATE = { windowMs: 60_000, max: Number(process.env.RATE_LIMIT_PER_MIN || 5) };
const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter((t) => now - t < RATE.windowMs);
  arr.push(now);
  hits.set(ip, arr);
  return arr.length > RATE.max;
}

function cors(req, res) {
  const origin = req.headers.origin || "";
  if (ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Max-Age", "86400");
  return ALLOWED_ORIGINS.includes(origin);
}

function fail(res, status, code, message) {
  return res.status(status).json({ ok: false, error: { code, message } });
}

// 從 Gemini 回應中挑出最後一張「非思考過程」的圖片
function pickImage(data) {
  const parts = data?.candidates?.[0]?.content?.parts || [];
  let image = null;
  let text = "";
  for (const p of parts) {
    const inline = p.inlineData || p.inline_data;
    if (inline?.data && !p.thought) {
      image = { mimeType: inline.mimeType || inline.mime_type || "image/png", base64: inline.data };
    } else if (typeof p.text === "string" && !p.thought) {
      text += p.text;
    }
  }
  return { image, text: text.trim() };
}

export default async function handler(req, res) {
  const originOk = cors(req, res);
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") return fail(res, 405, "METHOD_NOT_ALLOWED", "只接受 POST。");
  if (!originOk) return fail(res, 403, "ORIGIN_NOT_ALLOWED", "這個網域不能呼叫此端點。");

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return fail(res, 500, "SERVER_MISCONFIGURED", "伺服器沒有設定 GEMINI_API_KEY。");

  const ip = (req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "unknown";
  if (rateLimited(ip)) return fail(res, 429, "RATE_LIMITED", "太頻繁了，請一分鐘後再試。");

  // ── 檢查輸入 ──
  let { imageBase64, mimeType } = req.body || {};
  if (typeof imageBase64 !== "string" || !imageBase64) {
    return fail(res, 400, "BAD_REQUEST", "缺少 imageBase64。");
  }
  const m = imageBase64.match(/^data:([^;]+);base64,(.*)$/s); // 也接受 data URL
  if (m) { mimeType = mimeType || m[1]; imageBase64 = m[2]; }
  mimeType = mimeType || "image/jpeg";
  if (!ALLOWED_MIME.has(mimeType)) return fail(res, 415, "UNSUPPORTED_MEDIA_TYPE", "只支援 JPEG、PNG、WebP。");
  if (imageBase64.length > MAX_BASE64_CHARS) return fail(res, 413, "PAYLOAD_TOO_LARGE", "圖片太大，請先縮小到 1024px 以內。");
  if (!/^[A-Za-z0-9+/=\s]+$/.test(imageBase64)) return fail(res, 400, "BAD_REQUEST", "imageBase64 格式不正確。");

  // ── 呼叫 Gemini ──
  const body = {
    contents: [{
      role: "user",
      parts: [
        { text: PROMPT },
        { inline_data: { mime_type: mimeType, data: imageBase64.replace(/\s/g, "") } },
      ],
    }],
    generationConfig: {
      responseModalities: ["IMAGE", "TEXT"],
      imageConfig: { aspectRatio: "3:4", imageSize: "1K" },
    },
  };

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), UPSTREAM_TIMEOUT_MS);
  let upstream;
  try {
    upstream = await fetch(`${API_BASE}/models/${MODEL}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    if (err.name === "AbortError") return fail(res, 504, "UPSTREAM_TIMEOUT", "生圖逾時，請稍後再試。");
    return fail(res, 502, "UPSTREAM_UNREACHABLE", "連不到 Gemini API。");
  }
  clearTimeout(timer);

  let data = null;
  try { data = await upstream.json(); } catch { /* 不是 JSON */ }

  if (!upstream.ok) {
    const msg = data?.error?.message || `Gemini 回傳 ${upstream.status}`;
    console.error("Gemini error", upstream.status, msg);
    if (upstream.status === 429) return fail(res, 429, "UPSTREAM_QUOTA", "Gemini 額度用完或請求太多，請稍後再試。");
    if (upstream.status === 400) return fail(res, 502, "UPSTREAM_BAD_REQUEST", "Gemini 拒絕了這個請求。");
    if (upstream.status === 401 || upstream.status === 403) return fail(res, 500, "UPSTREAM_AUTH", "API Key 無效或沒有權限。");
    return fail(res, 502, "UPSTREAM_ERROR", "Gemini 暫時無法使用。");
  }

  const blocked = data?.promptFeedback?.blockReason || (["SAFETY", "PROHIBITED_CONTENT", "IMAGE_SAFETY"].includes(data?.candidates?.[0]?.finishReason) && data.candidates[0].finishReason);
  const { image, text } = pickImage(data);
  if (!image) {
    if (blocked) return fail(res, 422, "CONTENT_BLOCKED", "這張照片沒辦法生成分身（被安全機制擋下）。");
    return fail(res, 502, "NO_IMAGE", "Gemini 沒有回傳圖片。");
  }

  res.setHeader("Cache-Control", "no-store");
  return res.status(200).json({
    ok: true,
    image: { mimeType: image.mimeType, base64: image.base64, dataUrl: `data:${image.mimeType};base64,${image.base64}` },
    text,
  });
}
