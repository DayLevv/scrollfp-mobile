"use strict";

importScripts("parsers.js");

const DEFAULT_SETTINGS = {
  port: 47821,
  token: "",
  sendCookies: true,
  autoSyncDomains: [],
  preferredMode: "auto",
  telegramToken: "",
  telegramChatId: "",
  telegramAutoOnLike: false,
};

const EXT_NAME = "ScrollFp Bridge";
const EXT_VERSION = "3.2";
const MEDIA_URL_RE = /\.(?:m3u8|mp4|webm|m4v|mpd)(?:[?#]|$)/i;
const IGNORE_SEG_RE = /\.(?:ts|m4s|vtt|srt|jpg|jpeg|png|webp|gif|svg|woff2?|css|js)(?:[?#]|$)/i;
function replaceIdDeep(val, postId) {
  if (val === null || val === undefined) return val;
  if (typeof val === "number") {
    return String(val) === postId ? "{id}" : val;
  }
  if (typeof val === "string") {
    return replaceIdWithPlaceholder(val, postId);
  }
  if (Array.isArray(val)) {
    return val.map((v) => replaceIdDeep(v, postId));
  }
  if (typeof val === "object") {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = replaceIdDeep(v, postId);
    }
    return out;
  }
  return val;
}

const LIKE_ACTION_RE = /(?:like|fav(?!icon)|fave|favorite|favourite|heart|bookmark|upvote|reaction|addfav|postfav|togglefav|love)/i;
const LIKE_IGNORE_RE = /(?:favicon|dislike|downvote|report|comment|share|delete|login|logout|register|signup|analytics|gtag|doubleclick|clarity|hotjar|cloudflare|ads?\/|metrics|track|\.(?:js|css|png|jpg|jpeg|webp|gif|svg|ico|woff2?|mp4|m3u8|webm|ts|m4s)(?:[?#]|$))/i;
const LIKE_TEMPLATES_KEY = "learnedLikeTemplates";

const tabMediaMap = new Map();
const tabUrlMap = new Map();
const pendingLikeRequests = new Map();
let pollLoopActive = false;
let pollRetryMs = 1500;

function extractPostIdFromUrl(urlStr) {
  if (!urlStr || typeof urlStr !== "string") return "";
  const m = urlStr.match(/\/(?:post|posts|video|videos|gallery|galleries|photo|p)\/(\d{3,})/i);
  if (m) return m[1];
  try {
    const u = new URL(urlStr);
    for (const k of ["id", "post_id", "postId", "video_id", "item_id"]) {
      const v = u.searchParams.get(k);
      if (v && /^\d{3,}$/.test(v)) return v;
    }
  } catch {
    // ignore
  }
  return "";
}

function replaceIdWithPlaceholder(str, postId) {
  if (!str || !postId || postId.length < 3) return str;
  const escaped = postId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return String(str).replace(new RegExp(`(^|[^0-9])${escaped}([^0-9]|$)`, "g"), "$1{id}$2");
}

function decodeRequestBodyRaw(rawList) {
  if (!Array.isArray(rawList) || rawList.length === 0) return "";
  try {
    const chunks = rawList.map((part) => (part && part.bytes ? new Uint8Array(part.bytes) : new Uint8Array()));
    const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
    if (total === 0 || total > 16384) return "";
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.byteLength;
    }
    return new TextDecoder("utf-8").decode(merged);
  } catch {
    return "";
  }
}

async function getLearnedLikeTemplates() {
  const stored = await chrome.storage.local.get({ [LIKE_TEMPLATES_KEY]: {} });
  const map = stored[LIKE_TEMPLATES_KEY];
  return map && typeof map === "object" ? map : {};
}

async function saveLearnedLikeTemplate(hostname, template) {
  if (!hostname || !template) return;
  const map = await getLearnedLikeTemplates();
  map[hostname] = template;
  await chrome.storage.local.set({ [LIKE_TEMPLATES_KEY]: map });
}

async function clearLearnedLikeTemplate(hostname) {
  if (!hostname) return;
  const map = await getLearnedLikeTemplates();
  delete map[hostname];
  await chrome.storage.local.set({ [LIKE_TEMPLATES_KEY]: map });
}

function prunePendingLikeRequests() {
  const now = Date.now();
  for (const [k, v] of pendingLikeRequests.entries()) {
    if (now - v.at > 15000) pendingLikeRequests.delete(k);
  }
}

chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (details.tabId < 0) return;
    if (details.method !== "GET" && details.method !== "POST" && details.method !== "PUT" && details.method !== "PATCH") {
      return;
    }
    const url = details.url || "";
    if (!/^https?:\/\//i.test(url) || LIKE_IGNORE_RE.test(url)) return;

    const sourceUrl = details.documentUrl || tabUrlMap.get(details.tabId) || details.initiator || "";
    let urlHost = "";
    let srcHost = "";
    try {
      urlHost = new URL(url).hostname;
      if (sourceUrl) srcHost = new URL(sourceUrl).hostname;
    } catch {
      return;
    }
    // Wajib same-origin agar tidak salah tangkap request pihak ketiga / tracker.
    if (srcHost && urlHost !== srcHost) return;

    let bodyType = "none";
    let bodyPayload = null;
    let bodySearchText = "";
    if (details.requestBody) {
      if (details.requestBody.formData) {
        bodyType = "form";
        const obj = {};
        for (const [k, arr] of Object.entries(details.requestBody.formData)) {
          obj[k] = Array.isArray(arr) ? arr[0] ?? "" : String(arr ?? "");
        }
        bodyPayload = obj;
        bodySearchText = JSON.stringify(obj);
      } else if (details.requestBody.raw) {
        const rawStr = decodeRequestBodyRaw(details.requestBody.raw);
        if (rawStr) {
          bodySearchText = rawStr;
          try {
            bodyPayload = JSON.parse(rawStr);
            bodyType = "json";
          } catch {
            bodyPayload = rawStr;
            bodyType = "raw";
          }
        }
      }
    }

    const haystack = `${url} ${bodySearchText}`;
    if (!LIKE_ACTION_RE.test(haystack)) return;

    const postId = extractPostIdFromUrl(sourceUrl) || extractPostIdFromUrl(url) || extractPostIdFromUrl(bodySearchText);
    const hasPostIdInRequest = Boolean(postId && haystack.includes(postId));
    // Untuk GET, wajib mengandung postId agar halaman daftar "/favorites/" tidak disangka tombol like.
    if (details.method === "GET" && !hasPostIdInRequest) return;

    prunePendingLikeRequests();
    pendingLikeRequests.set(details.requestId, {
      at: Date.now(),
      hostname: urlHost,
      url,
      method: details.method,
      bodyType,
      bodyPayload,
      postId,
      headers: {},
      csrfHeaderName: null,
      contentType: "",
    });
  },
  { urls: ["<all_urls>"], types: ["xmlhttprequest", "other"] },
  ["requestBody"],
);

chrome.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    const entry = pendingLikeRequests.get(details.requestId);
    if (!entry) return;
    const reqHeaders = details.requestHeaders || [];
    for (const h of reqHeaders) {
      if (!h || !h.name) continue;
      const lower = h.name.toLowerCase();
      if (lower === "content-type" && h.value) {
        entry.contentType = h.value;
      } else if (lower === "x-requested-with" && h.value) {
        entry.headers["X-Requested-With"] = h.value;
      } else if (lower === "x-csrf-token" || lower === "x-xsrf-token" || lower === "x-csrftoken") {
        entry.csrfHeaderName = h.name;
      } else if (lower === "referer" && h.value && !entry.postId) {
        const refId = extractPostIdFromUrl(h.value);
        if (refId) entry.postId = refId;
      }
    }
  },
  { urls: ["<all_urls>"], types: ["xmlhttprequest", "other"] },
  ["requestHeaders"],
);

chrome.webRequest.onCompleted.addListener(
  (details) => {
    const entry = pendingLikeRequests.get(details.requestId);
    if (!entry) return;
    pendingLikeRequests.delete(details.requestId);
    if (details.statusCode < 200 || details.statusCode >= 400) return;

    const postId = entry.postId;
    const urlTemplate = postId ? replaceIdWithPlaceholder(entry.url, postId) : entry.url;
    let bodyTemplate = entry.bodyPayload;
    if (entry.bodyType === "form" && entry.bodyPayload && typeof entry.bodyPayload === "object") {
      const cloned = {};
      for (const [k, v] of Object.entries(entry.bodyPayload)) {
        const replaced = postId ? replaceIdWithPlaceholder(String(v), postId) : String(v);
        cloned[k] = k.toLowerCase() === "action" && replaced.toLowerCase() === "unlike" ? "like" : replaced;
      }
      bodyTemplate = cloned;
    } else if (entry.bodyType === "json" && entry.bodyPayload !== null) {
      bodyTemplate = postId ? replaceIdDeep(entry.bodyPayload, postId) : entry.bodyPayload;
    } else if (entry.bodyType === "raw" && typeof entry.bodyPayload === "string") {
      bodyTemplate = postId ? replaceIdWithPlaceholder(entry.bodyPayload, postId) : entry.bodyPayload;
    }

    const hasPlaceholder =
      urlTemplate.includes("{id}") ||
      (bodyTemplate && JSON.stringify(bodyTemplate).includes("{id}"));
    // Hanya simpan jika endpoint jelas dinamis per-post (mengandung {id}).
    if (!hasPlaceholder) return;

    const template = {
      urlTemplate,
      method: entry.method,
      bodyType: entry.bodyType,
      bodyTemplate,
      contentType: entry.contentType || "",
      headers: entry.headers || {},
      csrfHeaderName: entry.csrfHeaderName || null,
      samplePostId: postId || "",
      sampleUrl: entry.url,
      learnedAt: Date.now(),
    };
    void saveLearnedLikeTemplate(entry.hostname, template);
    console.log("[ScrollFp] learned like template:", entry.hostname, template);
  },
  { urls: ["<all_urls>"], types: ["xmlhttprequest", "other"] },
);

chrome.webRequest.onErrorOccurred.addListener(
  (details) => {
    pendingLikeRequests.delete(details.requestId);
  },
  { urls: ["<all_urls>"], types: ["xmlhttprequest", "other"] },
);

async function getSettings() {
  const stored = await chrome.storage.local.get(DEFAULT_SETTINGS);
  return {
    ...DEFAULT_SETTINGS,
    ...stored,
    port: Number(stored.port) > 0 ? Number(stored.port) : DEFAULT_SETTINGS.port,
    token: String(stored.token || "").trim(),
    sendCookies: stored.sendCookies !== false,
    autoSyncDomains: Array.isArray(stored.autoSyncDomains) ? stored.autoSyncDomains : [],
    telegramToken: String(stored.telegramToken || "").trim(),
    telegramChatId: String(stored.telegramChatId || "").trim(),
    telegramAutoOnLike: Boolean(stored.telegramAutoOnLike),
  };
}

function escapeTgHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function buildTelegramText(item, reason = "save", extraNote = "") {
  const title = escapeTgHtml((item && item.title) || (item && item.id) || "Post");
  const kind =
    item && item.media_kind === "gallery"
      ? `GALERI (${item.media_count || (Array.isArray(item.image_urls) ? item.image_urls.length : 1)} foto)`
      : "VIDEO";
  const badge =
    reason === "like_remote"
      ? "♥ Disukai di Web · Laptop"
      : reason === "like_local"
        ? "♥ Disimpan Lokal · Laptop"
        : "Disimpan dari Laptop";
  const link = (item && (item.detail_url || item.source_url)) || "";
  let host = "";
  try {
    if (link) host = new URL(link).hostname;
  } catch {
    // ignore
  }
  const lines = [
    `<b>${title}</b>`,
    `${badge} · ${escapeTgHtml(kind)}${host ? ` · ${escapeTgHtml(host)}` : ""}`,
  ];
  if (item && item.id) lines.push(`ID: <code>${escapeTgHtml(item.id)}</code>`);
  if (item && Array.isArray(item.tags) && item.tags.length > 0) {
    const tagLine = item.tags
      .slice(0, 12)
      .map((t) => escapeTgHtml(typeof t === "string" ? t : t && t.label ? t.label : ""))
      .filter(Boolean)
      .join(", ");
    if (tagLine) lines.push(`Tags: ${tagLine}`);
  }
  if (extraNote) lines.push(`<i>${escapeTgHtml(extraNote)}</i>`);
  if (link) lines.push(`<a href="${escapeTgHtml(link)}">Buka halaman asli</a>`);
  if (item && item.video_url && /^https?:\/\//i.test(item.video_url) && extraNote) {
    lines.push(`<a href="${escapeTgHtml(item.video_url)}">Link video langsung</a>`);
  }
  return lines.join("\n");
}

function guessMediaExt(urlStr, contentType, fallback) {
  const ct = String(contentType || "").toLowerCase();
  if (ct.includes("video/webm")) return "webm";
  if (ct.includes("video/mp4")) return "mp4";
  if (ct.includes("image/png")) return "png";
  if (ct.includes("image/webp")) return "webp";
  if (ct.includes("image/gif")) return "gif";
  if (ct.includes("image/jpeg") || ct.includes("image/jpg")) return "jpg";
  const m = String(urlStr || "").match(/\.(mp4|webm|m4v|png|webp|gif|jpe?g)(?:[?#]|$)/i);
  return m ? m[1].toLowerCase().replace("jpeg", "jpg") : fallback;
}

async function fetchMediaBlob(url, maxBytes) {
  const resp = await fetch(url, { credentials: "include" });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const cl = Number(resp.headers.get("content-length") || 0);
  if (cl > 0 && maxBytes && cl > maxBytes) {
    const err = new Error("FILE_TOO_LARGE");
    err.code = "FILE_TOO_LARGE";
    throw err;
  }
  const blob = await resp.blob();
  if (blob.size === 0 || (maxBytes && blob.size > maxBytes)) {
    const err = new Error(blob.size === 0 ? "EMPTY_FILE" : "FILE_TOO_LARGE");
    err.code = err.message;
    throw err;
  }
  return { blob, contentType: resp.headers.get("content-type") || blob.type || "" };
}

async function tgPostJson(baseApi, method, bodyObj) {
  const resp = await fetch(`${baseApi}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(bodyObj),
  });
  const data = await resp.json().catch(() => ({}));
  return { ok: resp.ok && data.ok, status: resp.status, data };
}

async function tgPostForm(baseApi, method, formData) {
  const resp = await fetch(`${baseApi}/${method}`, {
    method: "POST",
    body: formData,
  });
  const data = await resp.json().catch(() => ({}));
  return { ok: resp.ok && data.ok, status: resp.status, data };
}

function cleanTelegramToken(raw) {
  let t = String(raw || "").trim().replace(/\s+/g, "");
  t = t.replace(/^https?:\/\/api\.telegram\.org\/bot/i, "");
  t = t.replace(/^bot(?=\d+:)/i, "");
  return t;
}

function humanizeTelegramError(status, description) {
  const desc = String(description || "");
  if (status === 404 || /^not found$/i.test(desc.trim())) {
    return "Bot Token Telegram tidak valid / sudah di-revoke — perbarui di Pengaturan Telegram";
  }
  if (status === 401 || /unauthorized/i.test(desc)) {
    return "Bot Token Telegram ditolak (cek token terbaru dari @BotFather)";
  }
  if (/chat not found/i.test(desc)) {
    return "Chat ID tidak ditemukan — pastikan bot sudah di-/start atau jadi admin channel";
  }
  return desc || `Telegram HTTP ${status}`;
}

async function sendToTelegram(settings, payload) {
  const token = cleanTelegramToken(settings.telegramToken);
  const chatId = String(settings.telegramChatId || "").trim().replace(/\s+/g, "");
  if (!token || !chatId) {
    throw new Error("Bot Token & Chat ID Telegram belum diatur di popup ScrollFp.");
  }
  const baseApi = `https://api.telegram.org/bot${token}`;

  if (payload && payload.test) {
    const r = await tgPostJson(baseApi, "sendMessage", {
      chat_id: chatId,
      text: "<b>ScrollFp Bridge (dari Laptop)</b> terhubung ✅\nPostingan (video, foto, album) dari laptop akan muncul di sini.",
      parse_mode: "HTML",
      disable_web_page_preview: true,
    });
    if (!r.ok) throw new Error(humanizeTelegramError(r.status, r.data.description));
    return { ok: true, mode: "message" };
  }

  const item = (payload && payload.item) || {};
  const reason = (payload && payload.reason) || "save";
  const caption = buildTelegramText(item, reason).slice(0, 1024);
  const videoUrl = String(item.video_url || "").trim();
  const imageUrls = Array.isArray(item.image_urls)
    ? item.image_urls.filter((u) => /^https?:\/\//i.test(u))
    : [];
  const thumb = /^https?:\/\//i.test(item.thumbnail_url || "") ? item.thumbnail_url : "";

  // 1. VIDEO (bisa langsung diputar di Telegram!)
  if (item.media_kind !== "gallery" && /^https?:\/\//i.test(videoUrl)) {
    const isHls = /\.m3u8(?:[?#]|$)/i.test(videoUrl);
    if (!isHls) {
      // Coba kirim langsung via URL dulu (cepat & hemat kuota).
      try {
        const direct = await tgPostJson(baseApi, "sendVideo", {
          chat_id: chatId,
          video: videoUrl,
          caption,
          parse_mode: "HTML",
          supports_streaming: true,
        });
        if (direct.ok) return { ok: true, mode: "video" };
      } catch {
        // lanjut upload binary fallback
      }

      // Fallback: download video pakai cookie sesi browser lalu upload ke Telegram (batas Bot API 50 MB).
      try {
        const { blob, contentType } = await fetchMediaBlob(videoUrl, 49 * 1024 * 1024);
        const ext = guessMediaExt(videoUrl, contentType, "mp4");
        const fd = new FormData();
        fd.append("chat_id", chatId);
        fd.append("caption", caption);
        fd.append("parse_mode", "HTML");
        fd.append("supports_streaming", "true");
        fd.append("video", blob, `${item.id || "video"}.${ext}`);
        const uploaded = await tgPostForm(baseApi, "sendVideo", fd);
        if (uploaded.ok) return { ok: true, mode: "video" };
      } catch (err) {
        if (err && err.code === "FILE_TOO_LARGE") {
          const note = "Video >50MB (batas Bot API) — tonton via link langsung";
          const bigCaption = buildTelegramText(item, reason, note).slice(0, 1024);
          if (thumb) {
            const p = await tgPostJson(baseApi, "sendPhoto", {
              chat_id: chatId,
              photo: thumb,
              caption: bigCaption,
              parse_mode: "HTML",
            });
            if (p.ok) return { ok: true, mode: "message", note };
          }
          const m = await tgPostJson(baseApi, "sendMessage", {
            chat_id: chatId,
            text: buildTelegramText(item, reason, note),
            parse_mode: "HTML",
          });
          if (m.ok) return { ok: true, mode: "message", note };
        }
      }
    } else {
      const note = "Format HLS (.m3u8) tidak bisa dikirim sebagai file video";
      const hlsCaption = buildTelegramText(item, reason, note).slice(0, 1024);
      if (thumb) {
        const p = await tgPostJson(baseApi, "sendPhoto", {
          chat_id: chatId,
          photo: thumb,
          caption: hlsCaption,
          parse_mode: "HTML",
        });
        if (p.ok) return { ok: true, mode: "message", note };
      }
      const m = await tgPostJson(baseApi, "sendMessage", {
        chat_id: chatId,
        text: buildTelegramText(item, reason, note),
        parse_mode: "HTML",
      });
      if (m.ok) return { ok: true, mode: "message", note };
    }
  }

  // 2. GALERI / CAROUSEL (kirim SEMUA foto sebagai album media group, per 10 foto!)
  if (imageUrls.length >= 2) {
    let sentTotal = 0;
    for (let i = 0; i < imageUrls.length; i += 10) {
      const chunk = imageUrls.slice(i, i + 10);
      const mediaUrlItems = chunk.map((u, idx) => {
        const entry = { type: "photo", media: u };
        if (i === 0 && idx === 0) {
          entry.caption = caption;
          entry.parse_mode = "HTML";
        }
        return entry;
      });

      if (chunk.length >= 2) {
        const directGroup = await tgPostJson(baseApi, "sendMediaGroup", {
          chat_id: chatId,
          media: mediaUrlItems,
        });
        if (directGroup.ok) {
          sentTotal += chunk.length;
          continue;
        }

        // Fallback upload binary (atasi hotlink protection situs!).
        const fd = new FormData();
        fd.append("chat_id", chatId);
        const attachMedia = [];
        let fileIdx = 0;
        for (const u of chunk) {
          try {
            const { blob, contentType } = await fetchMediaBlob(u, 9.5 * 1024 * 1024);
            const ext = guessMediaExt(u, contentType, "jpg");
            const key = `file${fileIdx++}`;
            fd.append(key, blob, `${item.id || "img"}_${i + fileIdx}.${ext}`);
            const entry = { type: "photo", media: `attach://${key}` };
            if (i === 0 && attachMedia.length === 0) {
              entry.caption = caption;
              entry.parse_mode = "HTML";
            }
            attachMedia.push(entry);
          } catch {
            // skip foto yang gagal diambil
          }
        }
        if (attachMedia.length >= 2) {
          fd.append("media", JSON.stringify(attachMedia));
          const upGroup = await tgPostForm(baseApi, "sendMediaGroup", fd);
          if (upGroup.ok) {
            sentTotal += attachMedia.length;
            continue;
          }
        } else if (attachMedia.length === 1) {
          const singleFd = new FormData();
          singleFd.append("chat_id", chatId);
          singleFd.append("photo", fd.get("file0"), "photo.jpg");
          if (i === 0) {
            singleFd.append("caption", caption);
            singleFd.append("parse_mode", "HTML");
          }
          const singleUp = await tgPostForm(baseApi, "sendPhoto", singleFd);
          if (singleUp.ok) {
            sentTotal += 1;
            continue;
          }
        }
      } else if (chunk.length === 1) {
        const u = chunk[0];
        const single = await tgPostJson(baseApi, "sendPhoto", {
          chat_id: chatId,
          photo: u,
          caption: i === 0 ? caption : undefined,
          parse_mode: i === 0 ? "HTML" : undefined,
        });
        if (single.ok) {
          sentTotal += 1;
          continue;
        }
        try {
          const { blob, contentType } = await fetchMediaBlob(u, 9.5 * 1024 * 1024);
          const ext = guessMediaExt(u, contentType, "jpg");
          const sfd = new FormData();
          sfd.append("chat_id", chatId);
          sfd.append("photo", blob, `${item.id || "img"}_last.${ext}`);
          if (i === 0) {
            sfd.append("caption", caption);
            sfd.append("parse_mode", "HTML");
          }
          const up = await tgPostForm(baseApi, "sendPhoto", sfd);
          if (up.ok) sentTotal += 1;
        } catch {
          // ignore
        }
      }
    }
    if (sentTotal > 0) return { ok: true, mode: "album", sentCount: sentTotal };
  }

  // 3. FOTO TUNGGAL (pakai image_urls[0] resolusi penuh bila ada, fallback thumbnail).
  const singlePhotoUrl = imageUrls[0] || thumb;
  if (singlePhotoUrl) {
    const directPhoto = await tgPostJson(baseApi, "sendPhoto", {
      chat_id: chatId,
      photo: singlePhotoUrl,
      caption,
      parse_mode: "HTML",
    });
    if (directPhoto.ok) return { ok: true, mode: "photo" };
    try {
      const { blob, contentType } = await fetchMediaBlob(singlePhotoUrl, 9.5 * 1024 * 1024);
      const ext = guessMediaExt(singlePhotoUrl, contentType, "jpg");
      const fd = new FormData();
      fd.append("chat_id", chatId);
      fd.append("photo", blob, `${item.id || "photo"}.${ext}`);
      fd.append("caption", caption);
      fd.append("parse_mode", "HTML");
      const up = await tgPostForm(baseApi, "sendPhoto", fd);
      if (up.ok) return { ok: true, mode: "photo" };
    } catch {
      // fallback ke sendMessage di bawah
    }
  }

  // 4. Fallback terakhir: pesan teks + link.
  const msg = await tgPostJson(baseApi, "sendMessage", {
    chat_id: chatId,
    text: buildTelegramText(item, reason),
    parse_mode: "HTML",
    disable_web_page_preview: false,
  });
  if (!msg.ok) {
    throw new Error(humanizeTelegramError(msg.status, msg.data.description));
  }
  return { ok: true, mode: "message" };
}

function bridgeBase(settings) {
  return `http://127.0.0.1:${settings.port}`;
}

function bridgeHeaders(settings, withJson = false) {
  const h = {
    "X-ScrollFp-Bridge": "1",
  };
  if (withJson) h["Content-Type"] = "application/json";
  if (settings.token) h["X-ScrollFp-Token"] = settings.token;
  return h;
}

function recordSniffedMedia(tabId, url) {
  if (tabId < 0 || !url || !/^https?:\/\//i.test(url)) return;
  if (IGNORE_SEG_RE.test(url)) return;
  let list = tabMediaMap.get(tabId);
  if (!list) {
    list = [];
    tabMediaMap.set(tabId, list);
  }
  if (list.some((e) => e.url === url)) return;
  list.unshift({ url, at: Date.now() });
  if (list.length > 50) list.length = 50;
}

function getSniffedUrls(tabId) {
  return (tabMediaMap.get(tabId) || []).map((e) => e.url);
}

chrome.webRequest.onCompleted.addListener(
  (details) => {
    if (details.tabId < 0) return;
    if (details.statusCode < 200 || details.statusCode >= 400) return;
    const url = details.url || "";
    if (MEDIA_URL_RE.test(url)) {
      recordSniffedMedia(details.tabId, url);
      return;
    }
    const headers = details.responseHeaders || [];
    const ctHeader = headers.find((h) => h.name && h.name.toLowerCase() === "content-type");
    const ct = ctHeader && ctHeader.value ? ctHeader.value.toLowerCase() : "";
    if (
      ct.startsWith("video/") ||
      ct.includes("application/vnd.apple.mpegurl") ||
      ct.includes("application/x-mpegurl") ||
      ct.includes("application/dash+xml")
    ) {
      recordSniffedMedia(details.tabId, url);
    }
  },
  { urls: ["<all_urls>"], types: ["media", "xmlhttprequest", "other"] },
  ["responseHeaders"],
);

chrome.tabs.onRemoved.addListener((tabId) => {
  tabMediaMap.delete(tabId);
  tabUrlMap.delete(tabId);
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (changeInfo.url) {
    // Reset media sniffer saat tab berpindah ke URL halaman baru.
    tabMediaMap.delete(tabId);
    tabUrlMap.set(tabId, changeInfo.url);
  } else if (tab && tab.url) {
    tabUrlMap.set(tabId, tab.url);
  }
  if (changeInfo.status === "complete" && tab && tab.url && /^https?:\/\//i.test(tab.url)) {
    const settings = await getSettings();
    let hostname = "";
    try {
      hostname = new URL(tab.url).hostname;
    } catch {
      return;
    }
    if (hostname && settings.autoSyncDomains.includes(hostname)) {
      try {
        await captureAndSendTab(tabId, {
          mode: settings.preferredMode || "auto",
          pushMode: "replace",
          includeCookies: settings.sendCookies,
        });
      } catch (err) {
        console.warn("[ScrollFp] auto-sync gagal:", err);
      }
    }
  }
});

async function buildSessionHeaders(url, includeCookies) {
  const headers = {
    Referer: url,
    "User-Agent": navigator.userAgent,
  };
  if (includeCookies && /^https?:\/\//i.test(url)) {
    try {
      const cookies = await chrome.cookies.getAll({ url });
      if (cookies && cookies.length > 0) {
        headers.Cookie = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
      }
    } catch (err) {
      console.warn("[ScrollFp] gagal membaca cookie:", err);
    }
  }
  return headers;
}

async function checkBridgeStatus() {
  const settings = await getSettings();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2500);
  try {
    const resp = await fetch(`${bridgeBase(settings)}/api/status`, {
      method: "GET",
      headers: bridgeHeaders(settings, false),
      signal: controller.signal,
    });
    const data = await resp.json();
    return { reachable: resp.ok, ...data, port: settings.port };
  } catch (err) {
    return { reachable: false, error: String(err), port: settings.port };
  } finally {
    clearTimeout(timer);
  }
}

async function captureAndSendTab(tabId, opts) {
  const settings = await getSettings();
  const mode = (opts && opts.mode) || settings.preferredMode || "auto";
  const pushMode = (opts && opts.pushMode) || "replace";
  const includeCookies =
    opts && typeof opts.includeCookies === "boolean" ? opts.includeCookies : settings.sendCookies;

  const tab = await chrome.tabs.get(tabId);
  if (!tab || !tab.url || !/^https?:\/\//i.test(tab.url)) {
    throw new Error("Tab aktif bukan halaman http/https yang valid.");
  }

  const sniffedUrls = getSniffedUrls(tabId);
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ["extractor.js"],
  });
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId },
    func: (options) => window.__scrollFpExtract(options),
    args: [{ mode, sniffedUrls }],
  });

  if (!result || !Array.isArray(result.items) || result.items.length === 0) {
    throw new Error("Tidak ada video atau galeri ditemukan di halaman ini.");
  }

  const session_headers = await buildSessionHeaders(result.source_url, includeCookies);
  const payload = {
    mode: pushMode,
    source_url: result.source_url,
    page_title: result.page_title,
    page: result.current_page || 1,
    next_page_url: result.next_page_url || null,
    page_path_template: result.page_path_template || null,
    adapter: result.adapter,
    session_headers,
    items: result.items,
  };

  const resp = await fetch(`${bridgeBase(settings)}/api/feed`, {
    method: "POST",
    headers: bridgeHeaders(settings, true),
    body: JSON.stringify(payload),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data.ok) {
    throw new Error(data.error || `Bridge menolak payload (HTTP ${resp.status})`);
  }

  ensurePollLoop();
  return {
    ...data,
    adapter: result.adapter,
    source_url: result.source_url,
    page: result.current_page || 1,
    has_next: Boolean(result.next_page_url || result.page_path_template),
    stats: result.stats || null,
  };
}

async function sendSniffedOnly(tabId, pushMode = "append", includeCookies = true) {
  const settings = await getSettings();
  const tab = await chrome.tabs.get(tabId);
  if (!tab || !tab.url || !/^https?:\/\//i.test(tab.url)) {
    throw new Error("Tab aktif tidak valid.");
  }
  const urls = getSniffedUrls(tabId);
  if (urls.length === 0) {
    throw new Error("Belum ada stream .mp4/.m3u8/.webm tertangkap di tab ini.");
  }
  const slug = new URL(tab.url).hostname.replace(/^www\./i, "").replace(/[^a-z0-9]+/gi, "-");
  const items = urls.map((u, idx) => ({
    id: `${slug}-sniff-${idx}-${Math.abs(hashStr(u)).toString(36)}`,
    title: `${tab.title || slug} (Stream ${idx + 1})`,
    media_kind: "video",
    thumbnail_url: tab.favIconUrl && /^https?:\/\//i.test(tab.favIconUrl) ? tab.favIconUrl : "",
    video_url: u,
    image_urls: [],
    media_count: 1,
    source_url: tab.url,
    adapter: "stream-sniffer",
  }));

  const session_headers = await buildSessionHeaders(tab.url, includeCookies);
  const resp = await fetch(`${bridgeBase(settings)}/api/feed`, {
    method: "POST",
    headers: bridgeHeaders(settings, true),
    body: JSON.stringify({
      mode: pushMode,
      source_url: tab.url,
      page_title: tab.title || slug,
      page: 1,
      adapter: "stream-sniffer",
      session_headers,
      items,
    }),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data.ok) {
    throw new Error(data.error || `HTTP ${resp.status}`);
  }
  ensurePollLoop();
  return { ...data, adapter: "stream-sniffer" };
}

function hashStr(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h | 0;
}

async function postCommandResult(settings, resultPayload) {
  await fetch(`${bridgeBase(settings)}/api/commands/result`, {
    method: "POST",
    headers: bridgeHeaders(settings, true),
    body: JSON.stringify(resultPayload),
  });
}

async function executeBridgeCommand(settings, cmd) {
  const { request_id, kind } = cmd;
  try {
    if (kind === "resolve_item") {
      const item = cmd.item || {};
      const targetUrl = item.detail_url || "";
      if (!targetUrl) {
        await postCommandResult(settings, {
          request_id,
          ok: false,
          error: "detail_url kosong",
        });
        return;
      }
      const resp = await fetch(targetUrl, {
        credentials: "include",
        headers: {
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        },
      });
      if (!resp.ok) {
        await postCommandResult(settings, {
          request_id,
          ok: false,
          error: `HTTP ${resp.status} saat resolve ${targetUrl}`,
        });
        return;
      }
      const html = await resp.text();
      const updated = { ...item };
      // Deteksi otomatis video vs galeri agar card dengan icon class tak biasa tetap ter-resolve dengan benar.
      const tryGallery = () => {
        const imgs = self.ScrollFpParsers.resolveGalleryFromHtml(html, targetUrl);
        if (imgs.length > 0) {
          updated.media_kind = "gallery";
          updated.image_urls = imgs;
          updated.media_count = imgs.length;
          return true;
        }
        return false;
      };
      const tryVideo = () => {
        const videoUrl = self.ScrollFpParsers.resolveVideoFromHtml(html, targetUrl);
        if (videoUrl) {
          updated.media_kind = "video";
          updated.video_url = videoUrl;
          updated.media_count = 1;
          return true;
        }
        return false;
      };

      const ok = item.media_kind === "gallery" ? tryGallery() || tryVideo() : tryVideo() || tryGallery();
      if (!ok) {
        await postCommandResult(settings, {
          request_id,
          ok: false,
          error: "Tidak ada URL video maupun galeri ditemukan",
        });
        return;
      }
      updated.headers = await buildSessionHeaders(targetUrl, settings.sendCookies);
      await postCommandResult(settings, {
        request_id,
        ok: true,
        item: updated,
      });
      return;
    }

    if (kind === "fetch_page") {
      let targetUrl = cmd.page_url || "";
      if (!targetUrl && cmd.source_url && cmd.page_path_template) {
        const path = cmd.page_path_template.replace("{page}", String(cmd.page || 1));
        targetUrl = self.ScrollFpParsers.absolutizeUrl(path, cmd.source_url);
      }
      if (!targetUrl) {
        await postCommandResult(settings, {
          request_id,
          ok: false,
          error: "URL halaman berikutnya tidak diketahui",
        });
        return;
      }
      const resp = await fetch(targetUrl, {
        credentials: "include",
        headers: {
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        },
      });
      if (!resp.ok) {
        await postCommandResult(settings, {
          request_id,
          ok: false,
          error: `HTTP ${resp.status} saat mengambil ${targetUrl}`,
        });
        return;
      }
      const html = await resp.text();
      const parsed = self.ScrollFpParsers.parseFeedCardsFromHtml(html, targetUrl);
      const headers = await buildSessionHeaders(targetUrl, settings.sendCookies);
      const items = parsed.items.map((it) => ({ ...it, headers }));
      await postCommandResult(settings, {
        request_id,
        ok: true,
        items,
        next_page_url: parsed.next_page_url || null,
      });
      return;
    }

    if (kind === "fetch_image") {
      const targetUrl = cmd.url || "";
      if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) {
        await postCommandResult(settings, {
          request_id,
          ok: false,
          error: "URL gambar tidak valid",
        });
        return;
      }
      const resp = await fetch(targetUrl, {
        credentials: "include",
        headers: {
          Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
        },
      });
      if (!resp.ok) {
        await postCommandResult(settings, {
          request_id,
          ok: false,
          error: `HTTP ${resp.status} saat mengambil gambar`,
        });
        return;
      }
      const contentType = resp.headers.get("content-type") || "image/jpeg";
      if (!contentType.toLowerCase().startsWith("image/")) {
        await postCommandResult(settings, {
          request_id,
          ok: false,
          error: `Respons bukan gambar (${contentType})`,
        });
        return;
      }
      const buf = new Uint8Array(await resp.arrayBuffer());
      if (buf.byteLength === 0 || buf.byteLength > 12 * 1024 * 1024) {
        await postCommandResult(settings, {
          request_id,
          ok: false,
          error: "Ukuran gambar di luar batas",
        });
        return;
      }
      let binary = "";
      const chunkSize = 8192;
      for (let i = 0; i < buf.length; i += chunkSize) {
        binary += String.fromCharCode.apply(null, buf.subarray(i, i + chunkSize));
      }
      await postCommandResult(settings, {
        request_id,
        ok: true,
        content_type: contentType,
        body_base64: btoa(binary),
      });
      return;
    }

    await postCommandResult(settings, {
      request_id,
      ok: false,
      error: `Command tidak dikenal: ${kind}`,
    });
  } catch (err) {
    await postCommandResult(settings, {
      request_id,
      ok: false,
      error: String(err),
    }).catch(() => {});
  }
}

async function runPollLoop() {
  if (pollLoopActive) return;
  pollLoopActive = true;
  try {
    while (pollLoopActive) {
      const settings = await getSettings();
      const qs = new URLSearchParams({
        wait: "15",
        ext: EXT_NAME,
        ver: EXT_VERSION,
      });
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 22000);
      try {
        const resp = await fetch(`${bridgeBase(settings)}/api/commands/next?${qs}`, {
          method: "GET",
          headers: bridgeHeaders(settings, false),
          signal: controller.signal,
        });
        clearTimeout(timer);
        if (!resp.ok) {
          await sleep(pollRetryMs);
          pollRetryMs = Math.min(10000, pollRetryMs + 1500);
          continue;
        }
        pollRetryMs = 1500;
        const data = await resp.json();
        if (data && data.command) {
          await executeBridgeCommand(settings, data.command);
        }
      } catch {
        clearTimeout(timer);
        await sleep(pollRetryMs);
        pollRetryMs = Math.min(10000, pollRetryMs + 1500);
      }
    }
  } finally {
    pollLoopActive = false;
  }
}

function ensurePollLoop() {
  if (!pollLoopActive) {
    void runPollLoop();
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create("scrollfp-keepalive", { periodInMinutes: 0.5 });
  ensurePollLoop();
});

chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create("scrollfp-keepalive", { periodInMinutes: 0.5 });
  ensurePollLoop();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "scrollfp-keepalive") {
    ensurePollLoop();
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    try {
      if (msg.type === "get_state") {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        const settings = await getSettings();
        const status = await checkBridgeStatus();
        const sniffedCount = tab && tab.id >= 0 ? getSniffedUrls(tab.id).length : 0;
        ensurePollLoop();
        sendResponse({
          ok: true,
          tab: tab ? { id: tab.id, url: tab.url || "", title: tab.title || "" } : null,
          settings,
          status,
          sniffedCount,
        });
        return;
      }

      if (msg.type === "open_intab_feed") {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (!tab || tab.id < 0 || !tab.url || !/^https?:\/\//i.test(tab.url)) {
          throw new Error("Tab aktif bukan halaman http/https yang valid.");
        }
        const settings = await getSettings();
        const mode = (msg.options && msg.options.mode) || settings.preferredMode || "auto";
        const sniffedUrls = getSniffedUrls(tab.id);
        await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          files: ["extractor.js", "feed-viewer.js"],
        });
        const [{ result: extracted }] = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: (options) => window.__scrollFpExtract(options),
          args: [{ mode, sniffedUrls }],
        });
        if (!extracted || !Array.isArray(extracted.items) || extracted.items.length === 0) {
          throw new Error("Tidak ada video atau galeri ditemukan di halaman ini.");
        }
        const [{ result: opened }] = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: (data) => window.__scrollFpOpenViewer(data),
          args: [extracted],
        });
        if (!opened || !opened.ok) {
          throw new Error((opened && opened.error) || "Gagal membuka Mode Feed di tab ini.");
        }
        sendResponse({ ok: true, result: opened });
        return;
      }

      if (msg.type === "capture_and_send") {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (!tab || tab.id < 0) throw new Error("Tidak ada tab aktif.");
        const res = await captureAndSendTab(tab.id, msg.options || {});
        sendResponse({ ok: true, result: res });
        return;
      }

      if (msg.type === "send_sniffed_only") {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (!tab || tab.id < 0) throw new Error("Tidak ada tab aktif.");
        const res = await sendSniffedOnly(tab.id, msg.pushMode || "append", msg.includeCookies !== false);
        sendResponse({ ok: true, result: res });
        return;
      }

      if (msg.type === "save_settings") {
        const next = msg.settings || {};
        await chrome.storage.local.set({
          port: Number(next.port) > 0 ? Number(next.port) : DEFAULT_SETTINGS.port,
          token: String(next.token || "").trim(),
          sendCookies: Boolean(next.sendCookies),
          preferredMode: next.preferredMode || "auto",
          autoSyncDomains: Array.isArray(next.autoSyncDomains) ? next.autoSyncDomains : [],
          telegramToken: String(next.telegramToken || "").trim(),
          telegramChatId: String(next.telegramChatId || "").trim(),
          telegramAutoOnLike: Boolean(next.telegramAutoOnLike),
        });
        ensurePollLoop();
        sendResponse({ ok: true, settings: await getSettings() });
        return;
      }

      if (msg.type === "get_telegram_state") {
        const settings = await getSettings();
        sendResponse({
          ok: true,
          configured: Boolean(settings.telegramToken && settings.telegramChatId),
          autoOnLike: Boolean(settings.telegramAutoOnLike),
        });
        return;
      }

      if (msg.type === "test_telegram") {
        const settings = await getSettings();
        const override = msg.settings || {};
        const merged = {
          ...settings,
          telegramToken:
            override.telegramToken !== undefined
              ? String(override.telegramToken || "").trim()
              : settings.telegramToken,
          telegramChatId:
            override.telegramChatId !== undefined
              ? String(override.telegramChatId || "").trim()
              : settings.telegramChatId,
        };
        const res = await sendToTelegram(merged, { test: true });
        sendResponse(res);
        return;
      }

      if (msg.type === "send_telegram") {
        const settings = await getSettings();
        const res = await sendToTelegram(settings, {
          item: msg.item || {},
          reason: msg.reason || "save",
        });
        sendResponse(res);
        return;
      }

      if (msg.type === "tg_sync_get") {
        const settings = await getSettings();
        const token = cleanTelegramToken(settings.telegramToken);
        const chatId = String(settings.telegramChatId || "").trim().replace(/\s+/g, "");
        if (!token || !chatId) {
          sendResponse({ ok: false, error: "not_configured" });
          return;
        }
        const baseApi = `https://api.telegram.org/bot${token}`;
        const r = await tgPostJson(baseApi, "getChat", { chat_id: chatId });
        if (!r.ok || !r.data.result) {
          sendResponse({ ok: false, error: humanizeTelegramError(r.status, r.data && r.data.description) });
          return;
        }
        const pinned = r.data.result.pinned_message;
        const text = String((pinned && (pinned.text || pinned.caption)) || "");
        const entities = Array.isArray(pinned && pinned.entities) ? pinned.entities : [];

        // Format baru: metadata disimpan rapi di link "Buka postingan" (#sfp=<timestamp>).
        const syncLink = entities.find(
          (e) => e && e.type === "text_link" && typeof e.url === "string" && e.url.includes("#sfp="),
        );
        if (syncLink) {
          try {
            const u = new URL(syncLink.url);
            const tMatch = syncLink.url.match(/#sfp=(\d+)/);
            const idMatch = u.pathname.match(/\/(?:post|p|video|gallery)\/(\d+)/i) || text.match(/#(\d{2,})/);
            const titleLine = (text.split(/\r?\n/).find((l) => /^[🎬🖼]\s+/.test(l.trim())) || "")
              .replace(/^[🎬🖼]\s+/, "")
              .trim();
            sendResponse({
              ok: true,
              messageId: pinned.message_id,
              state: {
                host: u.hostname.replace(/^www\./i, ""),
                id: idMatch ? idMatch[1] : "",
                title: titleLine || (idMatch ? idMatch[1] : ""),
                savedAt: tMatch ? Number(tMatch[1]) : 0,
              },
            });
            return;
          } catch {
            // fallback ke format lama di bawah
          }
        }

        // Kompatibilitas format lama [sfp:{...}]
        const m = text.match(/\[sfp:(\{[^\]]+\})\]/);
        if (!m) {
          sendResponse({ ok: true, state: null, messageId: pinned ? pinned.message_id : null });
          return;
        }
        try {
          const parsed = JSON.parse(m[1]);
          sendResponse({
            ok: true,
            messageId: pinned.message_id,
            state: {
              host: String(parsed.h || ""),
              id: String(parsed.id || ""),
              title: String(parsed.title || parsed.id || ""),
              savedAt: Number(parsed.t || 0),
            },
          });
        } catch {
          sendResponse({ ok: true, state: null, messageId: pinned.message_id });
        }
        return;
      }

      if (msg.type === "tg_sync_set") {
        const settings = await getSettings();
        const token = cleanTelegramToken(settings.telegramToken);
        const chatId = String(settings.telegramChatId || "").trim().replace(/\s+/g, "");
        if (!token || !chatId) {
          sendResponse({ ok: false, error: "not_configured" });
          return;
        }
        const host = String(msg.host || "").replace(/^www\./i, "");
        const id = String(msg.id || "");
        const title = String(msg.title || id).slice(0, 80);
        const savedAt = Number(msg.savedAt || Date.now());
        if (!id) {
          sendResponse({ ok: false, error: "empty_id" });
          return;
        }
        const baseApi = `https://api.telegram.org/bot${token}`;
        const rawUrl = String(msg.detail_url || `https://${host}/post/${id}/`).split("#")[0];
        const linkWithTs = `${rawUrl}#sfp=${savedAt}`;
        const icon = msg.media_kind === "gallery" ? "🖼" : "🎬";
        let timeStr = "";
        try {
          timeStr = new Date(savedAt).toLocaleString("id-ID", {
            day: "2-digit",
            month: "short",
            year: "numeric",
            hour: "2-digit",
            minute: "2-digit",
          });
        } catch {
          // ignore
        }
        const syncText = [
          "📌 <b>Terakhir Dilihat</b>",
          "",
          `${icon} <b>${escapeTgHtml(title)}</b>`,
          `🌐 ${escapeTgHtml(host)}  •  #${escapeTgHtml(id)}  •  Laptop`,
          timeStr ? `🕒 ${escapeTgHtml(timeStr)}` : "",
          "",
          `🔗 <a href="${escapeTgHtml(linkWithTs)}">Buka postingan</a>`,
        ]
          .filter((l, i, arr) => l !== "" || (i > 0 && arr[i - 1] !== ""))
          .join("\n");

        let pinMsgId = msg.messageId || null;
        if (!pinMsgId) {
          const chatRes = await tgPostJson(baseApi, "getChat", { chat_id: chatId });
          const pinned = chatRes.ok && chatRes.data.result ? chatRes.data.result.pinned_message : null;
          const pinnedText = String((pinned && (pinned.text || pinned.caption)) || "");
          const pinnedEntities = Array.isArray(pinned && pinned.entities) ? pinned.entities : [];
          const hasMarker =
            pinnedText.includes("[sfp:") ||
            pinnedText.startsWith("📌 Terakhir Dilihat") ||
            pinnedEntities.some((e) => e && typeof e.url === "string" && e.url.includes("#sfp="));
          if (pinned && hasMarker) {
            pinMsgId = pinned.message_id;
          }
        }

        if (pinMsgId) {
          const editRes = await tgPostJson(baseApi, "editMessageText", {
            chat_id: chatId,
            message_id: pinMsgId,
            text: syncText,
            parse_mode: "HTML",
            disable_web_page_preview: true,
          });
          if (editRes.ok || /message is not modified/i.test(String((editRes.data && editRes.data.description) || ""))) {
            sendResponse({ ok: true, messageId: pinMsgId, mode: "edited" });
            return;
          }
        }

        const sent = await tgPostJson(baseApi, "sendMessage", {
          chat_id: chatId,
          text: syncText,
          parse_mode: "HTML",
          disable_web_page_preview: true,
          disable_notification: true,
        });
        if (!sent.ok || !sent.data.result) {
          sendResponse({ ok: false, error: humanizeTelegramError(sent.status, sent.data && sent.data.description) });
          return;
        }
        const newMsgId = sent.data.result.message_id;
        const pinRes = await tgPostJson(baseApi, "pinChatMessage", {
          chat_id: chatId,
          message_id: newMsgId,
          disable_notification: true,
        });
        console.log("[ScrollFp] tg_sync_set sent:", newMsgId, "pin:", pinRes.ok);
        sendResponse({ ok: true, messageId: newMsgId, mode: "pinned", pinned: Boolean(pinRes.ok) });
        return;
      }

      if (msg.type === "clear_feed") {
        const settings = await getSettings();
        const resp = await fetch(`${bridgeBase(settings)}/api/clear`, {
          method: "POST",
          headers: bridgeHeaders(settings, false),
        });
        sendResponse({ ok: resp.ok });
        return;
      }

      if (msg.type === "get_like_template") {
        const map = await getLearnedLikeTemplates();
        const host = String(msg.hostname || "").trim();
        sendResponse({ ok: true, template: host ? map[host] || null : null });
        return;
      }

      if (msg.type === "clear_like_template") {
        const host = String(msg.hostname || "").trim();
        await clearLearnedLikeTemplate(host);
        sendResponse({ ok: true });
        return;
      }

      sendResponse({ ok: false, error: "Pesan tidak dikenal" });
    } catch (err) {
      sendResponse({ ok: false, error: err && err.message ? err.message : String(err) });
    }
  })();
  return true;
});

// Inisialisasi cache URL tab aktif agar webRequest learner langsung kenal post ID.
chrome.tabs.query({}).then((tabs) => {
  for (const t of tabs) {
    if (t.id >= 0 && t.url) tabUrlMap.set(t.id, t.url);
  }
}).catch(() => {});

// Mulai polling saat service worker bangun.
chrome.alarms.create("scrollfp-keepalive", { periodInMinutes: 0.5 });
ensurePollLoop();
