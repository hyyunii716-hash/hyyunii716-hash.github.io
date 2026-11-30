// frontend/mini-avatar.js  —— 放進 GitHub Pages repo，例如 /mini-avatar.js
// 用法：import { canvasToBase64, generateMiniAvatarFromFace, runMiniAvatarFlow } from './mini-avatar.js';

// ⚠️ 替換成你部署好的 Vercel 網址
export const MINI_AVATAR_ENDPOINT = "https://abandon-gemini-proxy.vercel.app/api/generate-avatar";

// ⚠️ 失敗時的備用圖片（放在 repo 裡，例如 assets/mini-fallback.png）；設成 null 就直接走諷刺揭曉、不顯示圖片
export const FALLBACK_IMAGE_URL = null; // 失敗時改用網頁內建的 3D 頭像，不需要備用圖

/**
 * 把 canvas（例如掃描拍下的正面畫面）縮小後轉成 base64。
 * 縮到最長邊 768px、JPEG 0.85，上傳又快又不會超過後端大小限制。
 * mirror=true 會左右翻轉回真實方向（預覽畫面是鏡像時用）。
 */
export function canvasToBase64(source, { maxSide = 768, quality = 0.85, mirror = false } = {}) {
  const w = source.videoWidth || source.width, h = source.videoHeight || source.height;
  const k = Math.min(1, maxSide / Math.max(w, h));
  const c = document.createElement("canvas");
  c.width = Math.round(w * k); c.height = Math.round(h * k);
  const x = c.getContext("2d");
  if (mirror) { x.translate(c.width, 0); x.scale(-1, 1); }
  x.drawImage(source, 0, 0, c.width, c.height);
  const dataUrl = c.toDataURL("image/jpeg", quality);
  return { imageBase64: dataUrl.split(",")[1], mimeType: "image/jpeg" };
}

/**
 * 呼叫後端生成迷你分身。永遠不會 throw，方便直接接備用流程。
 * 回傳：{ ok: true, dataUrl, text } 或 { ok: false, code, message }
 */
export async function generateMiniAvatarFromFace(imageBase64, mimeType = "image/jpeg", { timeoutMs = 45000, signal } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort("timeout"), timeoutMs);
  if (signal) signal.addEventListener("abort", () => ctrl.abort("cancelled"), { once: true });
  try {
    const res = await fetch(MINI_AVATAR_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ imageBase64, mimeType }),
      signal: ctrl.signal,
    });
    let data = null;
    try { data = await res.json(); } catch { /* 非 JSON */ }
    if (!res.ok || !data?.ok) {
      return { ok: false, code: data?.error?.code || `HTTP_${res.status}`, message: data?.error?.message || "生成失敗" };
    }
    return { ok: true, dataUrl: data.image.dataUrl, text: data.text || "" };
  } catch (err) {
    const reason = ctrl.signal.reason;
    if (reason === "timeout") return { ok: false, code: "CLIENT_TIMEOUT", message: "等太久了，改走備用流程" };
    if (reason === "cancelled") return { ok: false, code: "CANCELLED", message: "已取消" };
    return { ok: false, code: "NETWORK_ERROR", message: "連不到生成服務" };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 完整流程：Loading → Success / Fallback。
 * 三個狀態都會：①呼叫你傳進來的回呼 ②在 window 發出事件（二擇一接都可以）
 *   window 事件：'miniavatar:loading' / 'miniavatar:success' / 'miniavatar:fallback'，資料在 event.detail
 *
 * @param {object} o
 * @param {string} o.imageBase64
 * @param {string} [o.mimeType]
 * @param {(info)=>void} [o.onLoading]   開始生成：播掃描動畫、顯示提示
 * @param {(result)=>void|Promise} [o.onSuccess]  拿到圖：{ dataUrl, text } → 交給你的揭曉（黑剪影 → 噓聲 → 000）
 * @param {(result)=>void|Promise} [o.onFallback] 失敗/逾時：{ code, message, dataUrl|null }（dataUrl 是備用圖，可能為 null）
 * @param {number} [o.minLoadingMs]  Loading 最少顯示多久，避免太快閃過（預設 2500ms）
 * @param {number} [o.timeoutMs]     最多等多久（預設 45000ms）
 * @returns {Promise<{ok:boolean, dataUrl:string|null}>}
 */
export async function runMiniAvatarFlow({ imageBase64, mimeType = "image/jpeg", onLoading, onSuccess, onFallback, minLoadingMs = 2500, timeoutMs = 45000, signal } = {}) {
  const emit = (name, detail) => window.dispatchEvent(new CustomEvent(name, { detail }));
  const started = performance.now();
  const loadingInfo = { message: "AI 正在把你做成迷你分身…" };
  try { onLoading?.(loadingInfo); } catch (e) { console.error(e); }
  emit("miniavatar:loading", loadingInfo);

  const result = await generateMiniAvatarFromFace(imageBase64, mimeType, { timeoutMs, signal });
  const wait = minLoadingMs - (performance.now() - started);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));

  if (result.ok) {
    const ok = await preload(result.dataUrl);
    if (ok) {
      const detail = { dataUrl: result.dataUrl, text: result.text };
      emit("miniavatar:success", detail);
      try { await onSuccess?.(detail); } catch (e) { console.error(e); }
      return { ok: true, dataUrl: result.dataUrl };
    }
    result.ok = false; result.code = "IMAGE_DECODE_FAILED"; result.message = "圖片無法顯示";
  }

  console.warn("迷你分身改走備用流程：", result.code, result.message);
  const fallbackUrl = FALLBACK_IMAGE_URL && (await preload(FALLBACK_IMAGE_URL)) ? FALLBACK_IMAGE_URL : null;
  const detail = { code: result.code, message: result.message, dataUrl: fallbackUrl };
  emit("miniavatar:fallback", detail);
  try { await onFallback?.(detail); } catch (e) { console.error(e); }
  return { ok: false, dataUrl: fallbackUrl };
}

function preload(src) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(true);
    img.onerror = () => resolve(false);
    img.src = src;
  });
}
