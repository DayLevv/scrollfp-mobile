import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const extractorPath = path.join(rootDir, "extension", "extractor.js");
const viewerPath = path.join(rootDir, "extension", "feed-viewer.js");
const outputPath = path.join(rootDir, "extension", "scrollfp-mobile.user.js");
const metaOutputPath = path.join(rootDir, "extension", "scrollfp-mobile.meta.js");
const updateUrlConfigPath = path.join(rootDir, "scripts", "update-url.txt");

function readConfiguredUpdateUrl() {
  const fromEnv = (process.env.SCROLLFP_UPDATE_URL || "").trim();
  if (fromEnv) return fromEnv;
  if (fs.existsSync(updateUrlConfigPath)) {
    const line = fs
      .readFileSync(updateUrlConfigPath, "utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith("#"));
    if (line) return line;
  }
  return "";
}

const configuredDownloadUrl = readConfiguredUpdateUrl();
const configuredMetaUrl = configuredDownloadUrl
  ? configuredDownloadUrl.replace(/\.user\.js(\?.*)?$/i, ".meta.js$1")
  : "";
const updateHeaderLines = configuredDownloadUrl
  ? `\n// @updateURL    ${
      /raw\.githubusercontent\.com/i.test(configuredDownloadUrl)
        ? configuredMetaUrl
        : configuredDownloadUrl
    }\n// @downloadURL  ${configuredDownloadUrl}`
  : "";

const extractorCode = fs.readFileSync(extractorPath, "utf8");
const viewerCode = fs.readFileSync(viewerPath, "utf8");

const userscript = `// ==UserScript==
// @name         ScrollFp Mobile Feed Viewer
// @namespace    https://scrollfp.local/
// @version      3.4${updateHeaderLines}
// @description  Vertical infinite-scroll feed viewer + auto-like + Telegram sync untuk browser HP (Tampermonkey / Violentmonkey / Userscripts iOS).
// @match        *://*/*
// @run-at       document-idle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      api.telegram.org
// @connect      *.workers.dev
// ==/UserScript==

/*
 * Generated automatically by scripts/build-userscript.mjs
 * Sumber: extension/extractor.js + extension/feed-viewer.js
 */

(function () {
  "use strict";
  if (window.top !== window) return;

  const DOMAINS_KEY = "scrollfp_enabled_domains";
  const TG_KEY = "scrollfp_telegram_cfg";
  const LIKE_TPL_KEY = "scrollfp_like_templates";
  const FAB_ID = "scrollfp-mobile-fab";

  const getJson = (key, fallback) => {
    try {
      const val = GM_getValue(key, null);
      if (!val) return fallback;
      return typeof val === "string" ? JSON.parse(val) : val;
    } catch {
      return fallback;
    }
  };
  const setJson = (key, value) => {
    GM_setValue(key, JSON.stringify(value));
  };

  function escapeTgHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }

  function gmPostJson(url, bodyObj) {
    return new Promise((resolve) => {
      GM_xmlhttpRequest({
        method: "POST",
        url,
        headers: { "Content-Type": "application/json" },
        data: JSON.stringify(bodyObj),
        onload: (resp) => {
          let data = {};
          try {
            data = JSON.parse(resp.responseText || "{}");
          } catch {
            // ignore
          }
          resolve({ ok: resp.status >= 200 && resp.status < 300 && data.ok === true, status: resp.status, data });
        },
        onerror: () => resolve({ ok: false, status: 0, data: { description: "Gagal menghubungi api.telegram.org" } }),
      });
    });
  }

  function gmPostForm(url, formData) {
    return new Promise((resolve) => {
      GM_xmlhttpRequest({
        method: "POST",
        url,
        data: formData,
        onload: (resp) => {
          let data = {};
          try {
            data = JSON.parse(resp.responseText || "{}");
          } catch {
            // ignore
          }
          resolve({ ok: resp.status >= 200 && resp.status < 300 && data.ok === true, status: resp.status, data });
        },
        onerror: () => resolve({ ok: false, status: 0, data: { description: "Gagal mengunggah media ke Telegram" } }),
      });
    });
  }

  function guessMediaExt(urlStr, contentType, fallback) {
    const ct = String(contentType || "").toLowerCase();
    if (ct.includes("video/webm")) return "webm";
    if (ct.includes("video/mp4")) return "mp4";
    if (ct.includes("image/png")) return "png";
    if (ct.includes("image/webp")) return "webp";
    if (ct.includes("image/gif")) return "gif";
    if (ct.includes("image/jpeg") || ct.includes("image/jpg")) return "jpg";
    const m = String(urlStr || "").match(/\\.(mp4|webm|m4v|png|webp|gif|jpe?g)(?:[?#]|$)/i);
    return m ? m[1].toLowerCase().replace("jpeg", "jpg") : fallback;
  }

  async function fetchMediaBlob(url, maxBytes) {
    const resp = await fetch(url, { credentials: "include" });
    if (!resp.ok) throw new Error("HTTP " + resp.status);
    const cl = Number(resp.headers.get("content-length") || 0);
    if (cl > 0 && maxBytes && cl > maxBytes) {
      const e = new Error("FILE_TOO_LARGE");
      e.code = "FILE_TOO_LARGE";
      throw e;
    }
    const blob = await resp.blob();
    if (blob.size === 0 || (maxBytes && blob.size > maxBytes)) {
      const e = new Error(blob.size === 0 ? "EMPTY_FILE" : "FILE_TOO_LARGE");
      e.code = e.message;
      throw e;
    }
    return { blob, contentType: resp.headers.get("content-type") || blob.type || "" };
  }

  function buildTgText(item, reason, extraNote) {
    const title = escapeTgHtml((item && item.title) || (item && item.id) || "Post");
    const kind =
      item && item.media_kind === "gallery"
        ? "GALERI (" + (item.media_count || (Array.isArray(item.image_urls) ? item.image_urls.length : 1)) + " foto)"
        : "VIDEO";
    const badge =
      reason === "like_remote"
        ? "♥ Disukai di Web · HP"
        : reason === "like_local"
          ? "♥ Disimpan Lokal · HP"
          : "Disimpan dari HP";
    const link = (item && (item.detail_url || item.source_url)) || "";
    const lines = ["<b>" + title + "</b>", badge + " · " + escapeTgHtml(kind)];
    if (item && item.id) lines.push("ID: <code>" + escapeTgHtml(item.id) + "</code>");
    if (item && Array.isArray(item.tags) && item.tags.length > 0) {
      const tagLine = item.tags
        .slice(0, 12)
        .map((t) => escapeTgHtml(typeof t === "string" ? t : t && t.label ? t.label : ""))
        .filter(Boolean)
        .join(", ");
      if (tagLine) lines.push("Tags: " + tagLine);
    }
    if (extraNote) lines.push("<i>" + escapeTgHtml(extraNote) + "</i>");
    if (link) lines.push('<a href="' + escapeTgHtml(link) + '">Buka halaman asli</a>');
    if (item && item.video_url && /^https?:\\/\\//i.test(item.video_url) && extraNote) {
      lines.push('<a href="' + escapeTgHtml(item.video_url) + '">Link video langsung</a>');
    }
    return lines.join("\\n");
  }

  function cleanTelegramToken(raw) {
    let t = String(raw || "").trim().replace(/\\s+/g, "");
    t = t.replace(/^https?:\\/\\/api\\.telegram\\.org\\/bot/i, "");
    t = t.replace(/^bot(?=\\d+:)/i, "");
    return t;
  }

  function humanizeTelegramError(status, description) {
    const desc = String(description || "");
    if (status === 404 || /^not found$/i.test(desc.trim())) {
      return "Bot Token tidak valid / sudah di-revoke — perbarui di menu Atur Telegram Bot";
    }
    if (status === 401 || /unauthorized/i.test(desc)) {
      return "Bot Token ditolak (cek token terbaru dari @BotFather)";
    }
    if (/chat not found/i.test(desc)) {
      return "Chat ID tidak ditemukan — pastikan bot sudah di-/start atau jadi admin channel";
    }
    return desc || ("Telegram HTTP " + status);
  }

  async function sendTelegramItem(item, reason) {
    const cfg = getJson(TG_KEY, { token: "", chatId: "", autoOnLike: false });
    const cleanToken = cleanTelegramToken(cfg.token);
    const cleanChat = String(cfg.chatId || "").trim().replace(/\\s+/g, "");
    if (!cleanToken || !cleanChat) {
      return { ok: false, error: "Bot Token & Chat ID belum diatur (menu Userscript -> Atur Telegram)" };
    }
    const baseApi = "https://api.telegram.org/bot" + cleanToken;
    cfg.chatId = cleanChat;
    const caption = buildTgText(item, reason, "").slice(0, 1024);
    const videoUrl = String((item && item.video_url) || "").trim();
    const imageUrls = Array.isArray(item && item.image_urls)
      ? item.image_urls.filter((u) => /^https?:\\/\\//i.test(u))
      : [];
    const thumb = /^https?:\\/\\//i.test((item && item.thumbnail_url) || "") ? item.thumbnail_url : "";

    // 1. VIDEO (bisa langsung diputar di Telegram!)
    if ((!item || item.media_kind !== "gallery") && /^https?:\\/\\//i.test(videoUrl)) {
      const isHls = /\\.m3u8(?:[?#]|$)/i.test(videoUrl);
      if (!isHls) {
        const direct = await gmPostJson(baseApi + "/sendVideo", {
          chat_id: cfg.chatId,
          video: videoUrl,
          caption,
          parse_mode: "HTML",
          supports_streaming: true,
        });
        if (direct.ok) return { ok: true, mode: "video" };

        try {
          const { blob, contentType } = await fetchMediaBlob(videoUrl, 49 * 1024 * 1024);
          const ext = guessMediaExt(videoUrl, contentType, "mp4");
          const fd = new FormData();
          fd.append("chat_id", cfg.chatId);
          fd.append("caption", caption);
          fd.append("parse_mode", "HTML");
          fd.append("supports_streaming", "true");
          fd.append("video", blob, ((item && item.id) || "video") + "." + ext);
          const up = await gmPostForm(baseApi + "/sendVideo", fd);
          if (up.ok) return { ok: true, mode: "video" };
        } catch (err) {
          if (err && err.code === "FILE_TOO_LARGE") {
            const note = "Video >50MB (batas Bot API) — tonton via link langsung";
            const bigCaption = buildTgText(item, reason, note).slice(0, 1024);
            if (thumb) {
              const p = await gmPostJson(baseApi + "/sendPhoto", { chat_id: cfg.chatId, photo: thumb, caption: bigCaption, parse_mode: "HTML" });
              if (p.ok) return { ok: true, mode: "message", note };
            }
            const m = await gmPostJson(baseApi + "/sendMessage", { chat_id: cfg.chatId, text: buildTgText(item, reason, note), parse_mode: "HTML" });
            if (m.ok) return { ok: true, mode: "message", note };
          }
        }
      } else {
        const note = "Format HLS (.m3u8) tidak bisa dikirim sebagai file video";
        const hlsCaption = buildTgText(item, reason, note).slice(0, 1024);
        if (thumb) {
          const p = await gmPostJson(baseApi + "/sendPhoto", { chat_id: cfg.chatId, photo: thumb, caption: hlsCaption, parse_mode: "HTML" });
          if (p.ok) return { ok: true, mode: "message", note };
        }
        const m = await gmPostJson(baseApi + "/sendMessage", { chat_id: cfg.chatId, text: buildTgText(item, reason, note), parse_mode: "HTML" });
        if (m.ok) return { ok: true, mode: "message", note };
      }
    }

    // 2. GALERI / CAROUSEL (kirim semua foto sebagai album, per 10 foto!)
    if (imageUrls.length >= 2) {
      let sentTotal = 0;
      for (let i = 0; i < imageUrls.length; i += 10) {
        const chunk = imageUrls.slice(i, i + 10);
        if (chunk.length >= 2) {
          const mediaItems = chunk.map((u, idx) => {
            const entry = { type: "photo", media: u };
            if (i === 0 && idx === 0) {
              entry.caption = caption;
              entry.parse_mode = "HTML";
            }
            return entry;
          });
          const directGroup = await gmPostJson(baseApi + "/sendMediaGroup", {
            chat_id: cfg.chatId,
            media: mediaItems,
          });
          if (directGroup.ok) {
            sentTotal += chunk.length;
            continue;
          }

          const fd = new FormData();
          fd.append("chat_id", cfg.chatId);
          const attachMedia = [];
          let fileIdx = 0;
          for (const u of chunk) {
            try {
              const { blob, contentType } = await fetchMediaBlob(u, 9.5 * 1024 * 1024);
              const ext = guessMediaExt(u, contentType, "jpg");
              const key = "file" + fileIdx++;
              fd.append(key, blob, ((item && item.id) || "img") + "_" + (i + fileIdx) + "." + ext);
              const entry = { type: "photo", media: "attach://" + key };
              if (i === 0 && attachMedia.length === 0) {
                entry.caption = caption;
                entry.parse_mode = "HTML";
              }
              attachMedia.push(entry);
            } catch {
              // skip
            }
          }
          if (attachMedia.length >= 2) {
            fd.append("media", JSON.stringify(attachMedia));
            const upGroup = await gmPostForm(baseApi + "/sendMediaGroup", fd);
            if (upGroup.ok) {
              sentTotal += attachMedia.length;
              continue;
            }
          } else if (attachMedia.length === 1) {
            const sfd = new FormData();
            sfd.append("chat_id", cfg.chatId);
            sfd.append("photo", fd.get("file0"), "photo.jpg");
            if (i === 0) {
              sfd.append("caption", caption);
              sfd.append("parse_mode", "HTML");
            }
            const up = await gmPostForm(baseApi + "/sendPhoto", sfd);
            if (up.ok) sentTotal += 1;
          }
        } else if (chunk.length === 1) {
          const u = chunk[0];
          const single = await gmPostJson(baseApi + "/sendPhoto", {
            chat_id: cfg.chatId,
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
            sfd.append("chat_id", cfg.chatId);
            sfd.append("photo", blob, ((item && item.id) || "img") + "_last." + ext);
            if (i === 0) {
              sfd.append("caption", caption);
              sfd.append("parse_mode", "HTML");
            }
            const up = await gmPostForm(baseApi + "/sendPhoto", sfd);
            if (up.ok) sentTotal += 1;
          } catch {
            // ignore
          }
        }
      }
      if (sentTotal > 0) return { ok: true, mode: "album", sentCount: sentTotal };
    }

    // 3. FOTO TUNGGAL resolusi penuh (fallback thumbnail)
    const singlePhotoUrl = imageUrls[0] || thumb;
    if (singlePhotoUrl) {
      const directPhoto = await gmPostJson(baseApi + "/sendPhoto", {
        chat_id: cfg.chatId,
        photo: singlePhotoUrl,
        caption,
        parse_mode: "HTML",
      });
      if (directPhoto.ok) return { ok: true, mode: "photo" };
      try {
        const { blob, contentType } = await fetchMediaBlob(singlePhotoUrl, 9.5 * 1024 * 1024);
        const ext = guessMediaExt(singlePhotoUrl, contentType, "jpg");
        const fd = new FormData();
        fd.append("chat_id", cfg.chatId);
        fd.append("photo", blob, ((item && item.id) || "photo") + "." + ext);
        fd.append("caption", caption);
        fd.append("parse_mode", "HTML");
        const up = await gmPostForm(baseApi + "/sendPhoto", fd);
        if (up.ok) return { ok: true, mode: "photo" };
      } catch {
        // fallback ke sendMessage
      }
    }

    // 4. Fallback terakhir: pesan teks + link
    const msg = await gmPostJson(baseApi + "/sendMessage", {
      chat_id: cfg.chatId,
      text: buildTgText(item, reason, ""),
      parse_mode: "HTML",
    });
    if (msg.ok) return { ok: true, mode: "message" };
    return { ok: false, error: humanizeTelegramError(msg.status, msg.data.description) };
  }

  // Bridge shim agar extension/feed-viewer.js bekerja mulus tanpa chrome.runtime di HP.
  window.__scrollFpBridge = async function (msg) {
    if (!msg || !msg.type) return null;
    if (msg.type === "get_like_template") {
      const map = getJson(LIKE_TPL_KEY, {});
      const host = String(msg.hostname || location.hostname);
      return { ok: true, template: map[host] || null };
    }
    if (msg.type === "clear_like_template") {
      const map = getJson(LIKE_TPL_KEY, {});
      delete map[String(msg.hostname || location.hostname)];
      setJson(LIKE_TPL_KEY, map);
      return { ok: true };
    }
    if (msg.type === "get_telegram_state") {
      const cfg = getJson(TG_KEY, { token: "", chatId: "", autoOnLike: false });
      return {
        ok: true,
        configured: Boolean(cfg.token && cfg.chatId),
        autoOnLike: Boolean(cfg.autoOnLike),
      };
    }
    if (msg.type === "send_telegram") {
      return sendTelegramItem(msg.item || {}, msg.reason || "save");
    }
    if (msg.type === "tg_sync_get") {
      const cfg = getJson(TG_KEY, { token: "", chatId: "", autoOnLike: false });
      const cleanToken = cleanTelegramToken(cfg.token);
      const cleanChat = String(cfg.chatId || "").trim().replace(/\\s+/g, "");
      if (!cleanToken || !cleanChat) return { ok: false, error: "not_configured" };
      const r = await gmPostJson("https://api.telegram.org/bot" + cleanToken + "/getChat", { chat_id: cleanChat });
      if (!r.ok || !r.data || !r.data.result) {
        return { ok: false, error: humanizeTelegramError(r.status, r.data && r.data.description) };
      }
      const pinned = r.data.result.pinned_message;
      const text = String((pinned && (pinned.text || pinned.caption)) || "");
      const entities = Array.isArray(pinned && pinned.entities) ? pinned.entities : [];
      const syncLink = entities.find(
        (e) => e && e.type === "text_link" && typeof e.url === "string" && e.url.includes("#sfp="),
      );
      if (syncLink) {
        try {
          const u = new URL(syncLink.url);
          const tMatch = syncLink.url.match(/#sfp=(\\d+)/);
          const idMatch = u.pathname.match(/\\/(?:post|p|video|gallery)\\/(\\d+)/i) || text.match(/#(\\d{2,})/);
          const titleLine = (text.split(/\\r?\\n/).find((l) => /^[🎬🖼]\\s+/.test(l.trim())) || "")
            .replace(/^[🎬🖼]\\s+/, "")
            .trim();
          return {
            ok: true,
            messageId: pinned.message_id,
            state: {
              host: u.hostname.replace(/^www\\./i, ""),
              id: idMatch ? idMatch[1] : "",
              title: titleLine || (idMatch ? idMatch[1] : ""),
              savedAt: tMatch ? Number(tMatch[1]) : 0,
            },
          };
        } catch {
          // fallback format lama
        }
      }
      const m = text.match(/\\[sfp:(\\{[^\\]]+\\})\\]/);
      if (!m) return { ok: true, state: null, messageId: pinned ? pinned.message_id : null };
      try {
        const parsed = JSON.parse(m[1]);
        return {
          ok: true,
          messageId: pinned.message_id,
          state: {
            host: String(parsed.h || ""),
            id: String(parsed.id || ""),
            title: String(parsed.title || parsed.id || ""),
            savedAt: Number(parsed.t || 0),
          },
        };
      } catch {
        return { ok: true, state: null, messageId: pinned.message_id };
      }
    }
    if (msg.type === "tg_sync_set") {
      const cfg = getJson(TG_KEY, { token: "", chatId: "", autoOnLike: false });
      const cleanToken = cleanTelegramToken(cfg.token);
      const cleanChat = String(cfg.chatId || "").trim().replace(/\\s+/g, "");
      if (!cleanToken || !cleanChat) return { ok: false, error: "not_configured" };
      const host = String(msg.host || "").replace(/^www\\./i, "");
      const id = String(msg.id || "");
      const title = String(msg.title || id).slice(0, 80);
      const savedAt = Number(msg.savedAt || Date.now());
      if (!id) return { ok: false, error: "empty_id" };
      const baseApi = "https://api.telegram.org/bot" + cleanToken;
      const rawUrl = String(msg.detail_url || ("https://" + host + "/post/" + id + "/")).split("#")[0];
      const linkWithTs = rawUrl + "#sfp=" + savedAt;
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
        icon + " <b>" + escapeTgHtml(title) + "</b>",
        "🌐 " + escapeTgHtml(host) + "  •  #" + escapeTgHtml(id) + "  •  HP",
        timeStr ? "🕒 " + escapeTgHtml(timeStr) : "",
        "",
        "🔗 <a href=\\"" + escapeTgHtml(linkWithTs) + "\\">Buka postingan</a>",
      ]
        .filter((l, i, arr) => l !== "" || (i > 0 && arr[i - 1] !== ""))
        .join("\\n");
      let pinMsgId = msg.messageId || null;
      if (!pinMsgId) {
        const chatRes = await gmPostJson(baseApi + "/getChat", { chat_id: cleanChat });
        const pinned = chatRes.ok && chatRes.data && chatRes.data.result ? chatRes.data.result.pinned_message : null;
        const pinnedText = String((pinned && (pinned.text || pinned.caption)) || "");
        const pinnedEntities = Array.isArray(pinned && pinned.entities) ? pinned.entities : [];
        const hasMarker =
          pinnedText.includes("[sfp:") ||
          pinnedText.startsWith("📌 Terakhir Dilihat") ||
          pinnedEntities.some((e) => e && typeof e.url === "string" && e.url.includes("#sfp="));
        if (pinned && hasMarker) pinMsgId = pinned.message_id;
      }
      if (pinMsgId) {
        const editRes = await gmPostJson(baseApi + "/editMessageText", {
          chat_id: cleanChat,
          message_id: pinMsgId,
          text: syncText,
          parse_mode: "HTML",
          disable_web_page_preview: true,
        });
        if (editRes.ok || /message is not modified/i.test(String((editRes.data && editRes.data.description) || ""))) {
          return { ok: true, messageId: pinMsgId, mode: "edited" };
        }
      }
      const sent = await gmPostJson(baseApi + "/sendMessage", {
        chat_id: cleanChat,
        text: syncText,
        parse_mode: "HTML",
        disable_web_page_preview: true,
        disable_notification: true,
      });
      if (!sent.ok || !sent.data || !sent.data.result) {
        return { ok: false, error: humanizeTelegramError(sent.status, sent.data && sent.data.description) };
      }
      const newMsgId = sent.data.result.message_id;
      await gmPostJson(baseApi + "/pinChatMessage", {
        chat_id: cleanChat,
        message_id: newMsgId,
        disable_notification: true,
      });
      return { ok: true, messageId: newMsgId, mode: "pinned" };
    }
    if (msg.type === "test_telegram") {
      const cfg = getJson(TG_KEY, { token: "", chatId: "", autoOnLike: false });
      const cleanToken = cleanTelegramToken(msg.token !== undefined ? msg.token : cfg.token);
      const cleanChat = String(msg.chatId !== undefined ? msg.chatId : cfg.chatId || "").trim().replace(/\\s+/g, "");
      if (!cleanToken || !cleanChat) {
        return { ok: false, status: 0, error: "Bot Token / Chat ID belum diatur.", preview: "(kosong)", chatId: cleanChat };
      }
      const autoFlag = msg.autoOnLike !== undefined ? Boolean(msg.autoOnLike) : Boolean(cfg.autoOnLike);
      const testText =
        (msg.label || "<b>ScrollFp Mobile (dari HP)</b> terhubung ✅") +
        "\\nAuto-kirim saat Like: " +
        (autoFlag ? "AKTIF" : "NONAKTIF");
      const testRes = await gmPostJson("https://api.telegram.org/bot" + cleanToken + "/sendMessage", {
        chat_id: cleanChat,
        text: testText,
        parse_mode: "HTML",
      });
      const preview =
        cleanToken.length > 10
          ? cleanToken.slice(0, 6) + "..." + cleanToken.slice(-4) + " (panjang " + cleanToken.length + ")"
          : "(terlalu pendek: " + cleanToken.length + ")";
      if (testRes.ok) {
        return { ok: true, preview, chatId: cleanChat, autoOnLike: autoFlag };
      }
      return {
        ok: false,
        status: testRes.status,
        error: humanizeTelegramError(testRes.status, testRes.data && testRes.data.description),
        preview,
        chatId: cleanChat,
      };
    }
    return null;
  };
})();

/* === extension/extractor.js === */
${extractorCode}

/* === extension/feed-viewer.js === */
${viewerCode}

/* === Mobile Userscript Launcher & Menu === */
(function () {
  "use strict";
  if (window.top !== window) return;

  const DOMAINS_KEY = "scrollfp_enabled_domains";
  const TG_KEY = "scrollfp_telegram_cfg";
  const LIKE_TPL_KEY = "scrollfp_like_templates";
  const FAB_ID = "scrollfp-mobile-fab";

  const getJson = (key, fallback) => {
    try {
      const val = GM_getValue(key, null);
      if (!val) return fallback;
      return typeof val === "string" ? JSON.parse(val) : val;
    } catch {
      return fallback;
    }
  };
  const setJson = (key, value) => {
    GM_setValue(key, JSON.stringify(value));
  };

  function openFeedNow() {
    if (typeof window.__scrollFpExtract !== "function" || typeof window.__scrollFpOpenViewer !== "function") {
      alert("ScrollFp belum siap di halaman ini.");
      return;
    }
    const extracted = window.__scrollFpExtract({ mode: "auto", sniffedUrls: [] });
    if (!extracted || !Array.isArray(extracted.items) || extracted.items.length === 0) {
      alert("Tidak ada video atau galeri ditemukan di halaman ini.");
      return;
    }
    const opened = window.__scrollFpOpenViewer(extracted);
    if (!opened || !opened.ok) {
      alert((opened && opened.error) || "Gagal membuka Mode Feed.");
    }
  }

  function removeFab() {
    const existing = document.getElementById(FAB_ID);
    if (existing) existing.remove();
  }

  function ensureFab() {
    const domains = getJson(DOMAINS_KEY, []);
    if (!Array.isArray(domains) || !domains.includes(location.hostname)) {
      removeFab();
      return;
    }
    if (document.getElementById(FAB_ID)) return;
    const btn = document.createElement("button");
    btn.id = FAB_ID;
    btn.type = "button";
    btn.textContent = "▶ Feed";
    btn.style.cssText = [
      "position:fixed",
      "right:14px",
      "bottom:calc(18px + env(safe-area-inset-bottom, 0px))",
      "z-index:2147483640",
      "padding:10px 15px",
      "border-radius:999px",
      "border:1px solid rgba(56,189,248,0.6)",
      "background:rgba(10,16,28,0.92)",
      "color:#f8fafc",
      "font:700 13px/1 system-ui,-apple-system,sans-serif",
      "box-shadow:0 8px 24px rgba(0,0,0,0.45)",
      "cursor:pointer",
    ].join(";");
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      openFeedNow();
    });
    document.body.appendChild(btn);
  }

  if (typeof GM_registerMenuCommand === "function") {
    GM_registerMenuCommand("▶ Buka ScrollFp Feed", openFeedNow);

    GM_registerMenuCommand("🌐 Toggle tombol Feed di domain ini", () => {
      const set = new Set(getJson(DOMAINS_KEY, []));
      if (set.has(location.hostname)) {
        set.delete(location.hostname);
        setJson(DOMAINS_KEY, Array.from(set));
        removeFab();
        alert("Tombol Feed dinonaktifkan di " + location.hostname);
      } else {
        set.add(location.hostname);
        setJson(DOMAINS_KEY, Array.from(set));
        ensureFab();
        alert("Tombol Feed diaktifkan di " + location.hostname);
      }
    });

    GM_registerMenuCommand("✈ Atur Telegram Bot", async () => {
      try {
        const cur = getJson(TG_KEY, { token: "", chatId: "", autoOnLike: true });
        const token = prompt("Bot Token dari @BotFather (kosongkan untuk hapus):", cur.token || "");
        if (token === null) return;
        const chatId = prompt("Chat ID / Channel ID Telegram:", cur.chatId || "");
        if (chatId === null) return;
        const cleanToken = token
          .trim()
          .replace(/\\s+/g, "")
          .replace(/^https?:\\/\\/api\\.telegram\\.org\\/bot/i, "")
          .replace(/^bot(?=\\d+:)/i, "");
        const cleanChat = chatId.trim().replace(/\\s+/g, "");
        if (!cleanToken || !cleanChat) {
          setJson(TG_KEY, { token: "", chatId: "", autoOnLike: false });
          alert("Konfigurasi Telegram dihapus.");
          return;
        }
        const autoOnLike = confirm("Auto-kirim ke Telegram setiap kali Like berhasil?\\nOK = Ya (disarankan), Cancel = Tidak");
        setJson(TG_KEY, { token: cleanToken, chatId: cleanChat, autoOnLike: Boolean(autoOnLike) });
        const testRes = await window.__scrollFpBridge({
          type: "test_telegram",
          token: cleanToken,
          chatId: cleanChat,
          autoOnLike: Boolean(autoOnLike),
          label: "<b>ScrollFp Mobile (dari HP)</b> terhubung ✅",
        });
        if (testRes && testRes.ok) {
          alert("Telegram HP tersambung ✅ (Auto-kirim saat Like: " + (autoOnLike ? "AKTIF" : "NONAKTIF") + ")");
        } else {
          alert(
            "Tes kirim HP gagal: " +
              ((testRes && testRes.error) || "Unknown error") +
              "\\nToken terbaca: " +
              ((testRes && testRes.preview) || "-") +
              "\\nChat ID: " +
              cleanChat,
          );
        }
      } catch (err) {
        alert("Error Atur Telegram HP: " + (err && err.message ? err.message : err));
      }
    });

    GM_registerMenuCommand("✈ Tes Kirim Telegram (HP)", async () => {
      try {
        const testRes = await window.__scrollFpBridge({
          type: "test_telegram",
          label: "<b>ScrollFp Mobile (dari HP)</b> tes kirim berhasil ✅",
        });
        if (testRes && testRes.ok) {
          alert("Tes kirim dari HP berhasil ✅");
        } else {
          alert(
            "Tes kirim HP gagal: " +
              ((testRes && testRes.error) || "Unknown error") +
              "\\nToken terbaca: " +
              ((testRes && testRes.preview) || "-") +
              "\\nChat ID: " +
              ((testRes && testRes.chatId) || "-"),
          );
        }
      } catch (err) {
        alert("Error Tes Kirim HP: " + (err && err.message ? err.message : err));
      }
    });

    GM_registerMenuCommand("⭐ Sinkron Watchlist (Radar Worker)", async () => {
      try {
        const SYNC_KEY = "scrollfp_radar_sync_cfg";
        const cur = getJson(SYNC_KEY, { workerUrl: "", secret: "", watchlist: [], mode: "all" });
        const rawUrl = prompt("URL Cloudflare Worker Radar (contoh: https://xxx.workers.dev):", cur.workerUrl || "");
        if (rawUrl === null) return;
        const workerUrl = rawUrl.trim().replace(/\/+$/, "");
        if (!workerUrl) {
          setJson(SYNC_KEY, { workerUrl: "", secret: "", watchlist: [], mode: "all" });
          alert("Sinkronisasi Radar Worker dihapus.");
          return;
        }
        const rawSecret = prompt("SYNC_SECRET / WEBHOOK_SECRET:", cur.secret || "");
        if (rawSecret === null) return;
        const secret = rawSecret.trim();
        const endpoint = workerUrl + "/api/prefs?secret=" + encodeURIComponent(secret);
        GM_xmlhttpRequest({
          method: "GET",
          url: endpoint,
          onload: (resp) => {
            try {
              const data = JSON.parse(resp.responseText || "{}");
              if (resp.status >= 200 && resp.status < 300 && data && data.ok) {
                const wl = Array.isArray(data.watchlist) ? data.watchlist : [];
                setJson(SYNC_KEY, {
                  workerUrl,
                  secret,
                  watchlist: wl,
                  mode: data.mode || "all",
                  hideUnpublic: Boolean(data.hideUnpublic),
                  updatedAt: new Date().toISOString(),
                });
                alert(
                  "Sinkron berhasil ✅\\nMode: " +
                    (data.mode || "all") +
                    "\\nWatchlist (" +
                    wl.length +
                    "): " +
                    (wl.length ? wl.join(", ") : "(kosong)"),
                );
              } else {
                alert("Sinkron gagal (HTTP " + resp.status + "): " + ((data && data.error) || resp.statusText || "error"));
              }
            } catch (e) {
              alert("Respons Worker tidak valid: " + (e && e.message ? e.message : e));
            }
          },
          onerror: () => alert("Gagal menghubungi Worker Cloudflare. Periksa URL & izin @connect."),
        });
      } catch (err) {
        alert("Error Sinkron Watchlist: " + (err && err.message ? err.message : err));
      }
    });

    GM_registerMenuCommand("⭐ Lihat Watchlist Tersinkron", () => {
      const cur = getJson("scrollfp_radar_sync_cfg", { watchlist: [], mode: "all", updatedAt: "" });
      const wl = Array.isArray(cur.watchlist) ? cur.watchlist : [];
      alert(
        "Mode: " +
          (cur.mode || "all") +
          "\\nWatchlist (" +
          wl.length +
          "): " +
          (wl.length ? wl.join(", ") : "(kosong)") +
          (cur.updatedAt ? "\\nTerakhir sync: " + cur.updatedAt : ""),
      );
    });

    GM_registerMenuCommand("♥ Import Template Like (JSON)", () => {
      const raw = prompt("Tempel JSON template like untuk " + location.hostname + " (kosongkan untuk hapus):", "");
      if (raw === null) return;
      const map = getJson(LIKE_TPL_KEY, {});
      if (!raw.trim()) {
        delete map[location.hostname];
        setJson(LIKE_TPL_KEY, map);
        alert("Template like dihapus untuk " + location.hostname);
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || !parsed.urlTemplate) {
          throw new Error("Harus memiliki field urlTemplate");
        }
        map[location.hostname] = parsed;
        setJson(LIKE_TPL_KEY, map);
        alert("Template like disimpan untuk " + location.hostname + " ✅");
      } catch (err) {
        alert("JSON tidak valid: " + (err && err.message ? err.message : err));
      }
    });
  }

  ensureFab();

  // Auto-reopen Mode Feed bila tab HP di-refresh oleh browser di background saat viewer masih terbuka.
  try {
    const domains = getJson(DOMAINS_KEY, []);
    const enabled = Array.isArray(domains) && domains.includes(location.hostname);
    if (enabled && sessionStorage.getItem("scrollfp:autoOpen:" + location.hostname) === "1") {
      setTimeout(() => {
        if (!document.getElementById("scrollfp-intab-root")) {
          const extracted = typeof window.__scrollFpExtract === "function"
            ? window.__scrollFpExtract({ mode: "auto", sniffedUrls: [] })
            : null;
          if (extracted && Array.isArray(extracted.items) && extracted.items.length > 0 && typeof window.__scrollFpOpenViewer === "function") {
            window.__scrollFpOpenViewer(extracted);
          }
        }
      }, 450);
    }
  } catch {
    // ignore
  }

  // Auto-learner pasif untuk HP (karena browser mobile userscript tidak punya chrome.webRequest).
  // Aktif hanya di domain yang sudah di-toggle agar tidak mengganggu situs lain.
  (function installMobileLikeLearner() {
    const LIKE_ACTION_RE = /(?:like|fav(?!icon)|fave|favorite|favourite|heart|bookmark|upvote|reaction|addfav|postfav|togglefav|love)/i;
    const LIKE_IGNORE_RE = /(?:favicon|dislike|downvote|report|comment|share|delete|login|logout|register|signup|analytics|gtag|doubleclick|clarity|hotjar|cloudflare|ads?\\/|metrics|track|\\.(?:js|css|png|jpg|jpeg|webp|gif|svg|ico|woff2?|mp4|m3u8|webm|ts|m4s)(?:[?#]|$))/i;

    function isDomainEnabled() {
      const domains = getJson(DOMAINS_KEY, []);
      return Array.isArray(domains) && domains.includes(location.hostname);
    }

    function extractPostId(urlStr) {
      if (!urlStr || typeof urlStr !== "string") return "";
      const m = urlStr.match(/\\/(?:post|posts|video|videos|gallery|galleries|photo|p)\\/(\\d{3,})/i);
      if (m) return m[1];
      try {
        const u = new URL(urlStr, location.href);
        for (const k of ["id", "post_id", "postId", "video_id", "item_id"]) {
          const v = u.searchParams.get(k);
          if (v && /^\\d{3,}$/.test(v)) return v;
        }
      } catch {
        // ignore
      }
      return "";
    }

    function replaceId(str, postId) {
      if (!str || !postId || postId.length < 3) return str;
      const escaped = postId.replace(/[.*+?^$\{}()|[\\]\\\\]/g, "\\\\$&");
      return String(str).replace(new RegExp("(^|[^0-9])" + escaped + "([^0-9]|$)", "g"), "$1{id}$2");
    }

    function replaceIdDeep(val, postId) {
      if (val === null || val === undefined) return val;
      if (typeof val === "number") return String(val) === postId ? "{id}" : val;
      if (typeof val === "string") return replaceId(val, postId);
      if (Array.isArray(val)) return val.map((v) => replaceIdDeep(v, postId));
      if (typeof val === "object") {
        const out = {};
        for (const [k, v] of Object.entries(val)) out[k] = replaceIdDeep(v, postId);
        return out;
      }
      return val;
    }

    function isFullHtml(text) {
      const s = String(text || "").trim().slice(0, 300).toLowerCase();
      return s.startsWith("<!doctype html") || s.startsWith("<html") || s.includes("<head>") || s.includes("<body");
    }

    function parseBody(body) {
      if (body === null || body === undefined) return { bodyType: "none", bodyPayload: null, text: "" };
      try {
        if (typeof FormData !== "undefined" && body instanceof FormData) {
          const obj = {};
          body.forEach((v, k) => {
            if (typeof v === "string") obj[k] = v;
          });
          return { bodyType: "form", bodyPayload: obj, text: JSON.stringify(obj) };
        }
        if (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams) {
          const obj = {};
          body.forEach((v, k) => {
            obj[k] = v;
          });
          return { bodyType: "form", bodyPayload: obj, text: body.toString() };
        }
        if (typeof body === "string") {
          const trimmed = body.trim();
          if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
            try {
              return { bodyType: "json", bodyPayload: JSON.parse(trimmed), text: trimmed };
            } catch {
              // fallback raw
            }
          }
          if (trimmed.includes("=") && !trimmed.includes(" ")) {
            try {
              const p = new URLSearchParams(trimmed);
              const obj = {};
              p.forEach((v, k) => {
                obj[k] = v;
              });
              return { bodyType: "form", bodyPayload: obj, text: trimmed };
            } catch {
              // fallback raw
            }
          }
          return { bodyType: "raw", bodyPayload: body, text: body };
        }
      } catch {
        // ignore
      }
      return { bodyType: "none", bodyPayload: null, text: "" };
    }

    function parseHeaders(rawHeaders) {
      const headers = {};
      let csrfHeaderName = null;
      let contentType = "";
      const visit = (k, v) => {
        if (!k) return;
        const lower = String(k).toLowerCase();
        if (lower === "content-type" && v) contentType = String(v);
        else if (lower === "x-requested-with" && v) headers["X-Requested-With"] = String(v);
        else if (lower === "x-csrf-token" || lower === "x-xsrf-token" || lower === "x-csrftoken") {
          csrfHeaderName = String(k);
        }
      };
      try {
        if (rawHeaders instanceof Headers) rawHeaders.forEach((v, k) => visit(k, v));
        else if (Array.isArray(rawHeaders)) rawHeaders.forEach(([k, v]) => visit(k, v));
        else if (rawHeaders && typeof rawHeaders === "object") {
          Object.entries(rawHeaders).forEach(([k, v]) => visit(k, v));
        }
      } catch {
        // ignore
      }
      return { headers, csrfHeaderName, contentType };
    }

    function maybeLearn(absUrl, method, bodyInfo, hdrInfo, respText) {
      try {
        if (!isDomainEnabled()) return;
        const upper = String(method || "GET").toUpperCase();
        if (!["GET", "POST", "PUT", "PATCH"].includes(upper)) return;
        if (!absUrl || LIKE_IGNORE_RE.test(absUrl)) return;
        let parsed;
        try {
          parsed = new URL(absUrl, location.href);
        } catch {
          return;
        }
        if (parsed.origin !== location.origin) return;
        if (isFullHtml(respText)) return;

        const haystack = parsed.href + " " + (bodyInfo.text || "");
        if (!LIKE_ACTION_RE.test(haystack)) return;

        const postId =
          extractPostId(location.href) ||
          extractPostId(parsed.href) ||
          extractPostId(bodyInfo.text || "");
        if (upper === "GET" && (!postId || !haystack.includes(postId))) return;

        const urlTemplate = postId ? replaceId(parsed.href, postId) : parsed.href;
        let bodyTemplate = bodyInfo.bodyPayload;
        if (bodyInfo.bodyType === "form" && bodyInfo.bodyPayload && typeof bodyInfo.bodyPayload === "object") {
          bodyTemplate = {};
          for (const [k, v] of Object.entries(bodyInfo.bodyPayload)) {
            const replaced = postId ? replaceId(String(v), postId) : String(v);
            bodyTemplate[k] = k.toLowerCase() === "action" && replaced.toLowerCase() === "unlike" ? "like" : replaced;
          }
        } else if (bodyInfo.bodyType === "json" && bodyInfo.bodyPayload !== null) {
          bodyTemplate = postId ? replaceIdDeep(bodyInfo.bodyPayload, postId) : bodyInfo.bodyPayload;
        } else if (bodyInfo.bodyType === "raw" && typeof bodyInfo.bodyPayload === "string") {
          bodyTemplate = postId ? replaceId(bodyInfo.bodyPayload, postId) : bodyInfo.bodyPayload;
        }

        const hasPlaceholder =
          urlTemplate.includes("{id}") ||
          (bodyTemplate && JSON.stringify(bodyTemplate).includes("{id}"));
        if (!hasPlaceholder) return;

        const template = {
          urlTemplate,
          method: upper,
          bodyType: bodyInfo.bodyType,
          bodyTemplate,
          contentType: hdrInfo.contentType || "",
          headers: hdrInfo.headers || {},
          csrfHeaderName: hdrInfo.csrfHeaderName || null,
          samplePostId: postId || "",
          sampleUrl: parsed.href,
          learnedAt: Date.now(),
        };
        const map = getJson(LIKE_TPL_KEY, {});
        const prev = map[location.hostname];
        if (prev && prev.urlTemplate === template.urlTemplate && prev.method === template.method) {
          return;
        }
        map[location.hostname] = template;
        setJson(LIKE_TPL_KEY, map);
        console.log("[ScrollFp HP] Auto-like template terekam:", template);
        const note = document.createElement("div");
        note.textContent = "ScrollFp: Auto-like terekam ✅ (" + upper + ")";
        note.style.cssText = [
          "position:fixed",
          "left:50%",
          "top:calc(16px + env(safe-area-inset-top, 0px))",
          "transform:translateX(-50%)",
          "z-index:2147483647",
          "padding:8px 14px",
          "border-radius:999px",
          "background:rgba(16,24,40,0.95)",
          "border:1px solid rgba(52,211,153,0.7)",
          "color:#a7f3d0",
          "font:600 12px/1.2 system-ui,-apple-system,sans-serif",
          "box-shadow:0 8px 24px rgba(0,0,0,0.45)",
          "pointer-events:none",
        ].join(";");
        document.body.appendChild(note);
        setTimeout(() => note.remove(), 3000);
      } catch {
        // ignore
      }
    }

    const pageWin = typeof unsafeWindow !== "undefined" ? unsafeWindow : window;
    if (pageWin.__scrollFpLearnerInstalled) return;
    pageWin.__scrollFpLearnerInstalled = true;

    const origFetch = pageWin.fetch;
    if (typeof origFetch === "function") {
      pageWin.fetch = function (input, init) {
        const p = origFetch.apply(this, arguments);
        try {
          if (isDomainEnabled()) {
            const urlStr = typeof input === "string" ? input : input && input.url ? input.url : "";
            const method = (init && init.method) || (input && input.method) || "GET";
            const bodyInfo = parseBody(init && init.body);
            const hdrInfo = parseHeaders((init && init.headers) || (input && input.headers));
            p.then((resp) => {
              if (!resp || !resp.ok) return;
              const absUrl = resp.url || urlStr;
              if (!LIKE_ACTION_RE.test(absUrl + " " + bodyInfo.text)) return;
              resp.clone().text().then((txt) => {
                maybeLearn(absUrl, method, bodyInfo, hdrInfo, txt);
              }).catch(() => {});
            }).catch(() => {});
          }
        } catch {
          // ignore
        }
        return p;
      };
    }

    const origOpen = pageWin.XMLHttpRequest && pageWin.XMLHttpRequest.prototype.open;
    const origSetHeader = pageWin.XMLHttpRequest && pageWin.XMLHttpRequest.prototype.setRequestHeader;
    const origSend = pageWin.XMLHttpRequest && pageWin.XMLHttpRequest.prototype.send;
    if (origOpen && origSetHeader && origSend) {
      pageWin.XMLHttpRequest.prototype.open = function (method, url) {
        this.__sfpMeta = { method: method || "GET", url: String(url || ""), headers: {} };
        return origOpen.apply(this, arguments);
      };
      pageWin.XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
        if (this.__sfpMeta && name) this.__sfpMeta.headers[name] = value;
        return origSetHeader.apply(this, arguments);
      };
      pageWin.XMLHttpRequest.prototype.send = function (body) {
        try {
          if (this.__sfpMeta && isDomainEnabled()) {
            const meta = this.__sfpMeta;
            const bodyInfo = parseBody(body);
            const hdrInfo = parseHeaders(meta.headers);
            this.addEventListener("load", () => {
              if (this.status >= 200 && this.status < 400) {
                maybeLearn(this.responseURL || meta.url, meta.method, bodyInfo, hdrInfo, this.responseText || "");
              }
            }, { once: true });
          }
        } catch {
          // ignore
        }
        return origSend.apply(this, arguments);
      };
    }
  })();
})();
`;

fs.writeFileSync(outputPath, userscript, "utf8");
const metaEndIdx = userscript.indexOf("// ==/UserScript==");
if (metaEndIdx >= 0) {
  const metaContent = userscript.slice(0, metaEndIdx + "// ==/UserScript==".length) + "\n";
  fs.writeFileSync(metaOutputPath, metaContent, "utf8");
}
console.log(`Generated ${path.relative(rootDir, outputPath)} (${Buffer.byteLength(userscript, "utf8")} bytes)`);
if (configuredDownloadUrl) {
  console.log(`Auto-update URL aktif: ${configuredDownloadUrl}`);
}
