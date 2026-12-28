// ==UserScript==
// @name         ScrollFp Mobile Feed Viewer
// @namespace    https://scrollfp.local/
// @version      3.4
// @updateURL    https://raw.githubusercontent.com/DayLevv/scrollfp-mobile/main/extension/scrollfp-mobile.meta.js
// @downloadURL  https://raw.githubusercontent.com/DayLevv/scrollfp-mobile/main/extension/scrollfp-mobile.user.js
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
    const m = String(urlStr || "").match(/\.(mp4|webm|m4v|png|webp|gif|jpe?g)(?:[?#]|$)/i);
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
    if (item && item.video_url && /^https?:\/\//i.test(item.video_url) && extraNote) {
      lines.push('<a href="' + escapeTgHtml(item.video_url) + '">Link video langsung</a>');
    }
    return lines.join("\n");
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
    const cleanChat = String(cfg.chatId || "").trim().replace(/\s+/g, "");
    if (!cleanToken || !cleanChat) {
      return { ok: false, error: "Bot Token & Chat ID belum diatur (menu Userscript -> Atur Telegram)" };
    }
    const baseApi = "https://api.telegram.org/bot" + cleanToken;
    cfg.chatId = cleanChat;
    const caption = buildTgText(item, reason, "").slice(0, 1024);
    const videoUrl = String((item && item.video_url) || "").trim();
    const imageUrls = Array.isArray(item && item.image_urls)
      ? item.image_urls.filter((u) => /^https?:\/\//i.test(u))
      : [];
    const thumb = /^https?:\/\//i.test((item && item.thumbnail_url) || "") ? item.thumbnail_url : "";

    // 1. VIDEO (bisa langsung diputar di Telegram!)
    if ((!item || item.media_kind !== "gallery") && /^https?:\/\//i.test(videoUrl)) {
      const isHls = /\.m3u8(?:[?#]|$)/i.test(videoUrl);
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
      const cleanChat = String(cfg.chatId || "").trim().replace(/\s+/g, "");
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
          const tMatch = syncLink.url.match(/#sfp=(\d+)/);
          const idMatch = u.pathname.match(/\/(?:post|p|video|gallery)\/(\d+)/i) || text.match(/#(\d{2,})/);
          const titleLine = (text.split(/\r?\n/).find((l) => /^[🎬🖼]\s+/.test(l.trim())) || "")
            .replace(/^[🎬🖼]\s+/, "")
            .trim();
          return {
            ok: true,
            messageId: pinned.message_id,
            state: {
              host: u.hostname.replace(/^www\./i, ""),
              id: idMatch ? idMatch[1] : "",
              title: titleLine || (idMatch ? idMatch[1] : ""),
              savedAt: tMatch ? Number(tMatch[1]) : 0,
            },
          };
        } catch {
          // fallback format lama
        }
      }
      const m = text.match(/\[sfp:(\{[^\]]+\})\]/);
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
      const cleanChat = String(cfg.chatId || "").trim().replace(/\s+/g, "");
      if (!cleanToken || !cleanChat) return { ok: false, error: "not_configured" };
      const host = String(msg.host || "").replace(/^www\./i, "");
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
        "🔗 <a href=\"" + escapeTgHtml(linkWithTs) + "\">Buka postingan</a>",
      ]
        .filter((l, i, arr) => l !== "" || (i > 0 && arr[i - 1] !== ""))
        .join("\n");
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
      const cleanChat = String(msg.chatId !== undefined ? msg.chatId : cfg.chatId || "").trim().replace(/\s+/g, "");
      if (!cleanToken || !cleanChat) {
        return { ok: false, status: 0, error: "Bot Token / Chat ID belum diatur.", preview: "(kosong)", chatId: cleanChat };
      }
      const autoFlag = msg.autoOnLike !== undefined ? Boolean(msg.autoOnLike) : Boolean(cfg.autoOnLike);
      const testText =
        (msg.label || "<b>ScrollFp Mobile (dari HP)</b> terhubung ✅") +
        "\nAuto-kirim saat Like: " +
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
(function () {
  "use strict";

  const MEDIA_EXT_RE = /\.(?:m3u8|mp4|webm|m4v|mpd)(?:[?#]|$)/i;
  const IMG_EXT_RE = /\.(?:jpg|jpeg|png|webp|gif|avif)(?:[?#]|$)/i;
  const IGNORE_IMG_RE = /avatar|emoji|icon|sprite|logo|pixel|spacer|badge|button|spinner|loader|1x1/i;

  function toAbs(raw, base = location.href) {
    if (!raw || typeof raw !== "string") return "";
    const trimmed = raw.trim();
    if (!trimmed || /^javascript:/i.test(trimmed) || /^blob:/i.test(trimmed)) return "";
    if (/^data:image\//i.test(trimmed)) return trimmed;
    try {
      const href = new URL(trimmed, base).href;
      return /^https?:\/\//i.test(href) ? href : "";
    } catch {
      return "";
    }
  }

  function hostSlug() {
    return location.hostname.replace(/^www\./i, "").replace(/[^a-z0-9]+/gi, "-").slice(0, 24) || "web";
  }

  function shortHash(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36);
  }

  function firstSrcFromSrcset(srcset) {
    if (!srcset || typeof srcset !== "string") return "";
    const first = srcset.split(",")[0];
    return first ? first.trim().split(/\s+/)[0] : "";
  }

  function extractBgUrl(el) {
    if (!el) return "";
    const style = (el.getAttribute && el.getAttribute("style")) || "";
    const m = style.match(/background-image\s*:\s*url\(\s*["']?([^"')]+)["']?\s*\)/i);
    return m ? m[1] : "";
  }

  function pickImageUrl(img, container) {
    const candidates = [];
    if (img) {
      candidates.push(
        img.getAttribute("data-src"),
        img.getAttribute("data-original"),
        img.getAttribute("data-lazy-src"),
        img.getAttribute("data-full-url"),
        img.getAttribute("data-thumb"),
        firstSrcFromSrcset(img.getAttribute("data-srcset")),
        firstSrcFromSrcset(img.getAttribute("srcset")),
        img.currentSrc,
        img.getAttribute("src"),
      );
    }
    if (container) {
      candidates.push(extractBgUrl(container));
      const bgEl = container.querySelector('[style*="background-image"]');
      if (bgEl) candidates.push(extractBgUrl(bgEl));
    }
    for (const c of candidates) {
      const abs = toAbs(c);
      if (abs && !/^data:image\/gif;base64,R0lGOD/i.test(abs)) {
        return abs;
      }
    }
    return "";
  }

  function pageOgImage() {
    const meta = document.querySelector(
      'meta[property="og:image"], meta[name="twitter:image"], meta[property="og:image:secure_url"]',
    );
    return meta ? toAbs(meta.getAttribute("content")) : "";
  }

  function detectCurrentPage(urlStr = location.href) {
    try {
      const u = new URL(urlStr);
      const pm = u.pathname.match(/\/(?:page|p)\/(\d+)\/?/i);
      if (pm) return Math.max(1, Number(pm[1]));
      for (const key of ["page", "paged", "p"]) {
        const val = u.searchParams.get(key);
        if (val && /^\d+$/.test(val)) return Math.max(1, Number(val));
      }
    } catch {
      // ignore
    }
    return 1;
  }

  function inferPagePathTemplate(urlStr) {
    if (!urlStr) return null;
    try {
      const u = new URL(urlStr);
      if (/\/page\/\d+\/?/i.test(u.pathname)) {
        return u.pathname.replace(/\/page\/\d+\/?/i, "/page/{page}/") + u.search;
      }
      if (/\/p\/\d+\/?/i.test(u.pathname)) {
        return u.pathname.replace(/\/p\/\d+\/?/i, "/p/{page}/") + u.search;
      }
      for (const key of ["page", "paged", "p"]) {
        if (u.searchParams.has(key)) {
          const copy = new URLSearchParams(u.search);
          copy.set(key, "{page}");
          return `${u.pathname}?${copy.toString().replace("%7Bpage%7D", "{page}")}`;
        }
      }
    } catch {
      // ignore
    }
    return null;
  }

  function detectNextPage() {
    const normalize = (u) => {
      try {
        const p = new URL(u);
        p.hash = "";
        return p.href.replace(/\/$/, "");
      } catch {
        return String(u || "").replace(/\/$/, "");
      }
    };
    const selfNorm = normalize(location.href);
    const curNum = detectCurrentPage(location.href);
    const nextNum = curNum + 1;
    const explicitPageNum = (href) => {
      try {
        const u = new URL(href);
        const pm = u.pathname.match(/\/(?:page|p)\/(\d+)\/?/i);
        if (pm) return Number(pm[1]);
        for (const key of ["page", "paged", "p"]) {
          const val = u.searchParams.get(key);
          if (val && /^\d+$/.test(val)) return Number(val);
        }
      } catch {
        // ignore
      }
      return null;
    };
    const isWrongJump = (href) => {
      const p = explicitPageNum(href);
      return p !== null && p !== nextNum;
    };

    const linkNext = document.querySelector('link[rel="next"]');
    if (linkNext) {
      const href = toAbs(linkNext.getAttribute("href"));
      if (href && normalize(href) !== selfNorm && !isWrongJump(href)) return href;
    }

    const candidates = document.querySelectorAll(
      'a[rel="next"], .pagination a.next, .pager a.next, a.next, a.page-next, a[data-next-url], a[aria-label*="next" i], a[aria-label*="berikutnya" i], a[aria-label*="selanjutnya" i]',
    );
    for (const a of candidates) {
      const href = toAbs(a.getAttribute("data-next-url") || a.getAttribute("href"));
      if (href && normalize(href) !== selfNorm && !isWrongJump(href)) return href;
    }

    const allLinks = Array.from(document.querySelectorAll("a[href]"));

    // Prioritas utama: cocokkan URL tepat ke halaman curNum + 1 (/page/2/, ?page=2, dll.)
    for (const a of allLinks) {
      const href = toAbs(a.getAttribute("href"));
      if (!href || normalize(href) === selfNorm || !href.startsWith(location.origin)) continue;
      if (explicitPageNum(href) === nextNum) {
        return href;
      }
    }

    // Prioritas berikutnya: angka halaman tepat di dalam blok paginasi.
    for (const a of allLinks) {
      const href = toAbs(a.getAttribute("href"));
      if (!href || normalize(href) === selfNorm || isWrongJump(href) || !href.startsWith(location.origin)) continue;
      const txt = (a.textContent || "").replace(/\s+/g, " ").trim();
      const inPager = Boolean(
        a.closest('.pagination, .pager, .pages, .nav-links, [class*="paginat" i], nav'),
      );
      if (inPager && txt === String(nextNum)) {
        return href;
      }
    }

    // Fallback teks satu-langkah (TANPA "»" / ">>" / "more" karena sering menuju halaman terakhir!).
    for (const a of allLinks) {
      const href = toAbs(a.getAttribute("href"));
      if (!href || normalize(href) === selfNorm || isWrongJump(href) || !href.startsWith(location.origin)) continue;
      const txt = (a.textContent || "").replace(/\s+/g, " ").trim();
      if (/^(next|next page|load more|berikutnya|selanjutnya|›|→|>)$/i.test(txt)) {
        return href;
      }
    }
    return null;
  }

  function detectPagePathTemplate() {
    const direct =
      inferPagePathTemplate(location.href) || inferPagePathTemplate(detectNextPage() || "");
    if (direct) return direct;

    // Fallback: cari sembarang link paginasi di halaman agar halaman 2, 3, 4... tetap bisa di-generate.
    const links = document.querySelectorAll(
      '.pagination a[href], .pager a[href], .pages a[href], nav a[href], a[href*="/page/"], a[href*="?page="], a[href*="paged="]',
    );
    for (const a of links) {
      const href = toAbs(a.getAttribute("href"));
      if (!href || !href.startsWith(location.origin)) continue;
      const tpl = inferPagePathTemplate(href);
      if (tpl) return tpl;
    }
    return null;
  }

  const TAG_NOISE_RE = /^(?:report|upload|terms|contacts?|home|news|follow|gallery|idols?|japanese|account|login|register|signup|help|en|id|next|prev|back|more|share|like|unlike|fav|save|comment|comments|video|videos|photo|photos|image|images|all|new|top|hot|best|exclusive content)$/i;

  function extractTagsFromEl(root, baseUrl = location.href) {
    if (!root || !root.querySelectorAll) return [];
    const seen = new Set();
    const authorTags = [];
    const otherTags = [];
    const candidates = root.querySelectorAll(
      '.post-tags a, .tags a, .tag-list a, [class*="post-tag" i] a, [class*="tag" i] a, a[href*="/tag/"], a[href*="/tags/"], a[href*="/idol/"], a[href*="/group/"], a[href*="/author/"], a[href*="/creator/"], a[href*="/user/"], a[href*="/u/"], a[href*="/category/"], a[href*="/genre/"], a[href*="/model/"], a[href*="/label/"]',
    );
    for (const a of candidates) {
      if (a.closest("header, nav, footer, .pagination, .pager, .comments")) continue;
      const rawText = (a.textContent || "").replace(/\s+/g, " ").trim();
      if (!rawText || rawText.length < 2 || rawText.length > 36) continue;
      if (/^\d+$/.test(rawText) || TAG_NOISE_RE.test(rawText)) continue;
      const key = rawText.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);

      const href = toAbs(a.getAttribute("href"), baseUrl);
      const cls = String(a.className || "") + " " + String(a.getAttribute("style") || "");
      const isAuthor =
        /\/(?:user|author|creator|profile|u|uploader|member|channel)\//i.test(href) ||
        /\b(author|creator|owner|uploader|verified|gold|yellow|vip|highlight|is-author)\b/i.test(cls) ||
        /#(?:f59e0b|fbbf24|eab308|facc15|ffd|ff0)|yellow|gold/i.test(cls);

      const entry = { label: rawText, url: href || "", isAuthor };
      if (isAuthor) authorTags.push(entry);
      else otherTags.push(entry);
    }
    return [...authorTags, ...otherTags];
  }

  function extractPostCardFeed() {
    const candidates = Array.from(
      document.querySelectorAll(
        "article.post, article[data-id], .post[data-id], .posts article, .post-list article, .post-item, .gallery-item, .video-item",
      ),
    );
    if (candidates.length === 0) return { items: [], totalArticles: 0 };

    const seen = new Set();
    const items = [];
    for (const article of candidates) {
      const titleAnchor = article.querySelector(
        '.post-details-left a, a[href*="/post/"], a[href*="/video/"], a[href*="/gallery/"], a[href]',
      ) || article.closest("a[href]");
      const rawHref = titleAnchor ? titleAnchor.getAttribute("href") || "" : "";
      const detailUrl = rawHref ? toAbs(rawHref) : "";

      const img = article.querySelector("img.lazy, img[data-src], img[data-original], img");
      const videoEl = article.querySelector("video[poster]");
      const thumb =
        pickImageUrl(img, article) ||
        (videoEl ? toAbs(videoEl.getAttribute("poster")) : "");

      let id = (article.getAttribute("data-id") || "").trim();
      if (!id) {
        const idAttr = (article.getAttribute("id") || "").match(/(\d{2,})/);
        if (idAttr) id = idAttr[1];
      }
      if (!id) {
        const hrefId = rawHref.match(/\/(?:post|p|video|gallery)\/(\d+)/i) || rawHref.match(/(\d{2,})/);
        if (hrefId) id = hrefId[1];
      }
      if (!id && thumb) {
        const thumbId = thumb.match(/\/(\d{3,})[-_.]/);
        if (thumbId) id = thumbId[1];
      }
      if (!id && detailUrl) {
        id = `${hostSlug()}-${shortHash(detailUrl)}`;
      }
      if (!id || seen.has(id)) continue;
      // Jangan buang card yang punya detailUrl valid walau thumbnail lazy-nya belum terisi.
      if (!thumb && !detailUrl) continue;

      const isVideo = Boolean(
        article.querySelector(
          'i.icon-video, [class*="icon-video"], [class*="video-icon"], [class*="fa-video"], [class*="fa-play"], [data-type="video"], .video-badge',
        ),
      );
      const isPicture = Boolean(
        article.querySelector(
          'i.icon-picture, [class*="icon-picture"], [class*="icon-image"], [class*="icon-photo"], [class*="icon-gallery"], [class*="fa-image"], [class*="fa-photo"], [class*="fa-camera"], [data-type="gallery"], [data-type="photo"], [data-type="image"]',
        ),
      );

      const countEl = article.querySelector(".post-details-right .post-details-set, .post-details-set");
      const countDigits = countEl ? (countEl.textContent || "").replace(/\D+/g, "") : "";
      const parsedCount = countDigits ? Number(countDigits) : undefined;

      // Jangan buang card valid hanya karena kelas icon berbeda; infer media_kind dan koreksi otomatis saat resolve_item.
      let mediaKind = "video";
      if (isPicture || (!isVideo && parsedCount && parsedCount > 1)) {
        mediaKind = "gallery";
      } else if (!isVideo && /gallery|album|photo|pic|set/i.test(rawHref)) {
        mediaKind = "gallery";
      } else if (!isVideo && !isPicture && !detailUrl) {
        continue;
      }

      const finalDetailUrl = detailUrl || toAbs(`/post/${id}/`);
      const title =
        (titleAnchor && titleAnchor.textContent && titleAnchor.textContent.trim()) ||
        (img && img.getAttribute("alt") && img.getAttribute("alt").trim()) ||
        id;

      const tags = extractTagsFromEl(article, location.href);
      seen.add(id);
      items.push({
        id,
        title,
        media_kind: mediaKind,
        thumbnail_url: thumb,
        video_url: "",
        image_urls: [],
        media_count: mediaKind === "gallery" ? parsedCount : 1,
        tags,
        detail_url: finalDetailUrl || undefined,
        source_url: location.href,
        adapter: "post-card-feed",
      });
    }
    return { items, totalArticles: candidates.length };
  }

  function collectPerformanceMediaUrls() {
    const urls = [];
    const seen = new Set();
    try {
      const entries = performance.getEntriesByType("resource") || [];
      for (const entry of entries) {
        const name = entry && entry.name;
        if (!name || seen.has(name)) continue;
        if (MEDIA_EXT_RE.test(name) && !/\.ts(?:[?#]|$)|\.m4s(?:[?#]|$)/i.test(name)) {
          const abs = toAbs(name);
          if (abs) {
            seen.add(abs);
            urls.push(abs);
          }
        }
      }
    } catch {
      // ignore
    }
    return urls;
  }

  function extractPageVideos(sniffedUrls = []) {
    const items = [];
    const seenUrls = new Set();
    const slug = hostSlug();
    const fallbackPoster = pageOgImage();
    const pageTitle = document.title || location.hostname;

    const addVideo = (videoUrl, poster, label, adapter) => {
      const abs = toAbs(videoUrl);
      if (!abs || seenUrls.has(abs)) return;
      seenUrls.add(abs);
      items.push({
        id: `${slug}-vid-${shortHash(abs)}`,
        title: label || pageTitle,
        media_kind: "video",
        thumbnail_url: poster || fallbackPoster || "",
        video_url: abs,
        image_urls: [],
        media_count: 1,
        source_url: location.href,
        adapter,
      });
    };

    const videos = Array.from(document.querySelectorAll("video"));
    videos.forEach((video, idx) => {
      const poster = toAbs(video.getAttribute("poster")) || fallbackPoster;
      const label =
        video.getAttribute("aria-label") ||
        video.getAttribute("title") ||
        (videos.length > 1 ? `${pageTitle} (#${idx + 1})` : pageTitle);

      const sources = [
        video.getAttribute("src"),
        video.currentSrc,
        ...Array.from(video.querySelectorAll("source")).map((s) => s.getAttribute("src")),
      ];
      for (const src of sources) {
        if (src && !/^blob:/i.test(src.trim())) {
          addVideo(src, poster, label, "page-video");
        }
      }
    });

    const ogVideo = document.querySelector(
      'meta[property="og:video"], meta[property="og:video:url"], meta[property="og:video:secure_url"]',
    );
    if (ogVideo) {
      const raw = ogVideo.getAttribute("content");
      if (raw && MEDIA_EXT_RE.test(raw)) {
        addVideo(raw, fallbackPoster, pageTitle, "page-video");
      }
    }

    const extraUrls = [...sniffedUrls, ...collectPerformanceMediaUrls()];
    extraUrls.forEach((u, idx) => {
      if (MEDIA_EXT_RE.test(u)) {
        addVideo(u, fallbackPoster, `${pageTitle} (stream ${idx + 1})`, "stream-sniffer");
      }
    });

    return items;
  }

  function extractGalleryImages() {
    const seen = new Set();
    const urls = [];

    const scoped = document.querySelectorAll(".post-media-item img, .post-media-item a[href]");
    const pool =
      scoped.length > 0
        ? Array.from(scoped)
        : Array.from(document.querySelectorAll("main img, article img, img"));

    for (const node of pool) {
      let url = "";
      if (node.tagName === "A") {
        const href = toAbs(node.getAttribute("href"));
        if (href && IMG_EXT_RE.test(href) && !IGNORE_IMG_RE.test(href) && !/\/thumb\//i.test(href)) {
          url = href;
        } else {
          continue;
        }
      } else {
        const img = node;
        const rect = img.getBoundingClientRect();
        const naturalW = img.naturalWidth || 0;
        const naturalH = img.naturalHeight || 0;
        const bigEnough =
          scoped.length > 0 ||
          naturalW >= 260 ||
          naturalH >= 260 ||
          rect.width >= 200 ||
          rect.height >= 200;
        if (!bigEnough) continue;

        // Bila gambar dibungkus <a href="...jpg|png|webp">, utamakan link resolusi penuh.
        const parentA = img.closest("a[href]");
        if (parentA) {
          const href = toAbs(parentA.getAttribute("href"));
          if (href && IMG_EXT_RE.test(href) && !IGNORE_IMG_RE.test(href)) {
            url = href;
          }
        }
        if (!url) url = pickImageUrl(img);
      }
      if (!url || seen.has(url)) continue;
      if (scoped.length === 0 && IGNORE_IMG_RE.test(url)) continue;
      if (/\/thumb\//i.test(url) && !url.startsWith("data:")) continue;

      seen.add(url);
      urls.push(url);
    }

    if (urls.length === 0) return [];
    const slug = hostSlug();
    return [
      {
        id: `${slug}-gal-${shortHash(location.href)}`,
        title: document.title || `Galeri ${location.hostname}`,
        media_kind: "gallery",
        thumbnail_url: urls[0],
        video_url: "",
        image_urls: urls,
        media_count: urls.length,
        source_url: location.href,
        adapter: "gallery-images",
      },
    ];
  }

  function extractGenericLinkFeed() {
    const slug = hostSlug();
    const seen = new Set();
    const items = [];
    const anchors = Array.from(document.querySelectorAll("article a[href], main a[href], a[href]"));

    for (const a of anchors) {
      const href = toAbs(a.getAttribute("href"));
      if (!href || href === location.href || seen.has(href)) continue;
      if (!href.startsWith(location.origin)) continue;

      const img = a.querySelector("img");
      if (!img) continue;
      const rect = img.getBoundingClientRect();
      const natW = img.naturalWidth || 0;
      if (natW < 140 && rect.width < 120) continue;

      const thumb = pickImageUrl(img);
      if (!thumb || IGNORE_IMG_RE.test(thumb)) continue;

      const textTitle =
        (a.getAttribute("title") || "").trim() ||
        (img.getAttribute("alt") || "").trim() ||
        (a.textContent || "").trim().replace(/\s+/g, " ").slice(0, 120) ||
        new URL(href).pathname;

      if (!textTitle || textTitle.length < 2) continue;

      const looksGallery = /gallery|album|photo|pic|image|set/i.test(href + " " + textTitle);
      seen.add(href);
      items.push({
        id: `${slug}-${shortHash(href)}`,
        title: textTitle,
        media_kind: looksGallery ? "gallery" : "video",
        thumbnail_url: thumb,
        video_url: "",
        image_urls: [],
        media_count: looksGallery ? undefined : 1,
        detail_url: href,
        source_url: location.href,
        adapter: "generic-link-feed",
      });
    }

    return items.length >= 2 ? items : [];
  }

  window.__scrollFpExtract = function (opts) {
    const mode = (opts && opts.mode) || "auto";
    const sniffedUrls = (opts && Array.isArray(opts.sniffedUrls) && opts.sniffedUrls) || [];
    const current_page = detectCurrentPage(location.href);
    const next_page_url = detectNextPage();
    const page_path_template = detectPagePathTemplate();

    const makeResult = (adapter, items, totalArticles = items.length) => ({
      source_url: location.href,
      page_title: document.title || location.hostname,
      adapter,
      current_page,
      next_page_url,
      page_path_template,
      stats: {
        totalArticles,
        kept: items.length,
        videos: items.filter((i) => i.media_kind === "video").length,
        galleries: items.filter((i) => i.media_kind === "gallery").length,
      },
      items,
    });

    if (mode === "feed") {
      const cardRes = extractPostCardFeed();
      if (cardRes.items.length > 0) {
        return makeResult("post-card-feed", cardRes.items, cardRes.totalArticles);
      }
      const generic = extractGenericLinkFeed();
      return makeResult("generic-link-feed", generic);
    }

    if (mode === "video") {
      return makeResult("page-video", extractPageVideos(sniffedUrls));
    }

    if (mode === "gallery") {
      return makeResult("gallery-images", extractGalleryImages());
    }

    // Mode AUTO: prioritaskan struktur paling presisi ke paling umum.
    const cardRes = extractPostCardFeed();
    if (cardRes.items.length > 0) {
      return makeResult("post-card-feed", cardRes.items, cardRes.totalArticles);
    }

    const videos = extractPageVideos(sniffedUrls);
    const gallery = extractGalleryImages();
    if (videos.length > 0 && gallery.length > 0 && gallery[0].image_urls.length >= 2) {
      return makeResult("mixed-media", [...videos, ...gallery]);
    }
    if (videos.length > 0) return makeResult(videos[0].adapter || "page-video", videos);

    if (gallery.length > 0 && gallery[0].image_urls.length >= 2) {
      return makeResult("gallery-images", gallery);
    }

    const generic = extractGenericLinkFeed();
    if (generic.length > 0) return makeResult("generic-link-feed", generic);

    if (gallery.length > 0) return makeResult("gallery-images", gallery);

    return makeResult("none", []);
  };
})();


/* === extension/feed-viewer.js === */
(function () {
  "use strict";

  const HOST_ID = "scrollfp-intab-root";
  const PREFETCH_AHEAD = 2;

  const VIEWER_CSS = `
    :host {
      all: initial;
      position: fixed;
      inset: 0;
      z-index: 2147483647;
      display: block;
      font-family: "Segoe UI", system-ui, -apple-system, sans-serif;
      color: #f3f6fb;
      background: #07090d;
    }
    * {
      box-sizing: border-box;
      margin: 0;
      padding: 0;
    }
    .app {
      position: relative;
      width: 100vw;
      height: 100vh;
      height: 100dvh;
      overflow: hidden;
      background: #07090d;
      touch-action: pan-y;
    }
    .hud-top {
      position: fixed;
      top: 0;
      left: 0;
      right: 0;
      z-index: 40;
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: nowrap;
      gap: 8px;
      padding: calc(10px + env(safe-area-inset-top, 0px)) 14px 12px;
      background: linear-gradient(to bottom, rgba(7, 9, 13, 0.82), rgba(7, 9, 13, 0.28) 65%, transparent);
      pointer-events: none;
    }
    .hud-brand {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
      flex: 1 1 auto;
      pointer-events: auto;
    }
    .hud-actions {
      display: flex;
      align-items: center;
      flex-wrap: nowrap;
      flex: 0 0 auto;
      gap: 6px;
      pointer-events: auto;
    }
    .dot {
      width: 8px;
      height: 8px;
      flex: 0 0 auto;
      border-radius: 50%;
      background: #38bdf8;
      box-shadow: 0 0 10px rgba(56, 189, 248, 0.85);
    }
    .brand-title {
      font-size: 14px;
      font-weight: 700;
      letter-spacing: -0.01em;
      color: #f8fafc;
      flex: 0 0 auto;
    }
    .badge {
      font-size: 11px;
      font-weight: 600;
      padding: 5px 10px;
      border-radius: 999px;
      background: rgba(15, 23, 42, 0.62);
      -webkit-backdrop-filter: blur(14px);
      backdrop-filter: blur(14px);
      border: 1px solid rgba(52, 211, 153, 0.36);
      color: #a7f3d0;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      min-width: 0;
      max-width: 100%;
    }
    .hud-btn {
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 5px;
      height: 34px;
      border: 1px solid rgba(255, 255, 255, 0.14);
      background: rgba(15, 23, 42, 0.62);
      -webkit-backdrop-filter: blur(14px);
      backdrop-filter: blur(14px);
      color: #f1f5f9;
      font-size: 12px;
      font-weight: 600;
      padding: 0 11px;
      border-radius: 999px;
      white-space: nowrap;
      transition: background 140ms ease, border-color 140ms ease, transform 120ms ease;
    }
    .hud-btn svg {
      width: 15px;
      height: 15px;
      flex: 0 0 auto;
    }
    .hud-btn:hover:not(:disabled) {
      background: rgba(30, 41, 59, 0.85);
      border-color: rgba(255, 255, 255, 0.3);
    }
    .hud-btn:active:not(:disabled) {
      transform: scale(0.94);
    }
    .hud-btn:disabled {
      opacity: 0.5;
      cursor: not-allowed;
    }
    .hud-btn-close {
      width: 34px;
      padding: 0;
      border-color: rgba(248, 113, 113, 0.38);
      background: rgba(127, 29, 29, 0.35);
      color: #fecaca;
    }
    .hud-btn-close:hover:not(:disabled) {
      background: rgba(185, 28, 28, 0.55);
      border-color: rgba(248, 113, 113, 0.65);
    }
    .hud-btn-likes.has-likes {
      border-color: rgba(251, 113, 133, 0.5);
      background: rgba(136, 19, 55, 0.38);
      color: #ffe4e6;
    }
    .hud-btn-likes.has-likes svg {
      fill: #fb7185;
      stroke: #fb7185;
    }
    .hidden {
      display: none !important;
    }
    .feed {
      width: 100vw;
      height: 100vh;
      height: 100dvh;
      overflow-y: scroll;
      scroll-snap-type: y mandatory;
      scrollbar-width: none;
      outline: none;
      -webkit-overflow-scrolling: touch;
      overscroll-behavior-y: contain;
    }
    .feed::-webkit-scrollbar {
      display: none;
    }
    .card {
      position: relative;
      width: 100vw;
      height: 100vh;
      height: 100dvh;
      scroll-snap-align: start;
      scroll-snap-stop: always;
      overflow: hidden;
      background: #000;
      display: flex;
      align-items: center;
      justify-content: center;
      contain: layout paint;
      content-visibility: auto;
      contain-intrinsic-size: 100vw 100dvh;
    }
    .media-video {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      object-fit: contain;
      background: #000;
      z-index: 2;
    }
    .feed[data-aspect="fill"] .media-video,
    .feed[data-aspect="fill"] .thumb,
    .feed[data-aspect="fill"] .gallery-img {
      object-fit: cover;
    }
    .thumb {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      object-fit: contain;
      background: #000;
      z-index: 3;
      pointer-events: none;
      transition: opacity 160ms ease;
    }
    .card.is-video-ready .thumb {
      opacity: 0;
    }
    .status-pill {
      position: absolute;
      top: 62px;
      left: 50%;
      transform: translateX(-50%);
      z-index: 25;
      font-size: 12px;
      font-weight: 600;
      padding: 4px 12px;
      border-radius: 999px;
      background: rgba(0, 0, 0, 0.78);
      border: 1px solid rgba(255, 255, 255, 0.16);
      color: #e2e8f0;
    }
    .status-pill.is-err {
      border-color: rgba(248, 113, 113, 0.5);
      color: #fecaca;
    }
    .status-pill.is-clickable {
      cursor: pointer;
    }
    .status-pill.is-clickable:hover {
      background: rgba(30, 18, 22, 0.92);
      border-color: rgba(248, 113, 113, 0.8);
    }
    .toast {
      position: fixed;
      top: 58px;
      left: 50%;
      transform: translateX(-50%) translateY(-6px);
      z-index: 60;
      font-size: 12px;
      font-weight: 600;
      padding: 6px 14px;
      border-radius: 999px;
      background: rgba(12, 16, 24, 0.94);
      border: 1px solid rgba(255, 255, 255, 0.2);
      color: #f8fafc;
      opacity: 0;
      pointer-events: none;
      transition: opacity 180ms ease, transform 180ms ease;
    }
    .toast.is-visible {
      opacity: 1;
      transform: translateX(-50%) translateY(0);
    }
    .toast.is-ok {
      border-color: rgba(251, 113, 133, 0.65);
      color: #ffe4e6;
    }
    .toast.is-local {
      border-color: rgba(251, 191, 36, 0.65);
      color: #fef3c7;
    }
    .toast.is-err {
      border-color: rgba(248, 113, 113, 0.65);
      color: #fecaca;
    }
    .hud-btn-retry {
      border-color: rgba(251, 191, 36, 0.55);
      color: #fde68a;
    }
    .resume-pill {
      position: fixed;
      top: calc(54px + env(safe-area-inset-top, 0px));
      left: 50%;
      transform: translateX(-50%);
      z-index: 42;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      max-width: calc(100vw - 24px);
      padding: 6px 8px 6px 12px;
      border-radius: 999px;
      background: rgba(15, 23, 42, 0.88);
      border: 1px solid rgba(56, 189, 248, 0.5);
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
      color: #e0f2fe;
      font-size: 11.5px;
      font-weight: 600;
    }
    .resume-pill-btn {
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      border: none;
      background: transparent;
      color: inherit;
      font: inherit;
      min-width: 0;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      max-width: 72vw;
    }
    .resume-pill-dismiss {
      cursor: pointer;
      width: 22px;
      height: 22px;
      border-radius: 50%;
      border: none;
      background: rgba(255, 255, 255, 0.12);
      color: #cbd5e1;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 13px;
      line-height: 1;
      flex: 0 0 auto;
    }
    .tag-last-seen {
      background: rgba(56, 189, 248, 0.24);
      border: 1px solid rgba(56, 189, 248, 0.55);
      color: #bae6fd;
    }
    .hud-btn-back {
      border-color: rgba(56, 189, 248, 0.5);
      background: rgba(14, 116, 144, 0.35);
      color: #e0f2fe;
    }
    .overview-grid-overlay {
      position: fixed;
      inset: 0;
      z-index: 65;
      background: rgba(7, 9, 13, 0.94);
      display: flex;
      flex-direction: column;
      padding: calc(12px + env(safe-area-inset-top, 0px)) 14px calc(16px + env(safe-area-inset-bottom, 0px));
    }
    .overview-grid-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding-bottom: 12px;
      border-bottom: 1px solid rgba(255, 255, 255, 0.12);
      font-size: 14px;
      font-weight: 700;
      color: #f8fafc;
    }
    .overview-grid-body {
      flex: 1;
      overflow-y: auto;
      padding-top: 12px;
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(96px, 1fr));
      gap: 8px;
      align-content: start;
    }
    .ov-tile {
      position: relative;
      aspect-ratio: 3 / 4;
      border-radius: 10px;
      overflow: hidden;
      background: #0f172a;
      border: 2px solid rgba(255, 255, 255, 0.1);
      cursor: pointer;
      padding: 0;
    }
    .ov-tile.is-active {
      border-color: #38bdf8;
      box-shadow: 0 0 14px rgba(56, 189, 248, 0.45);
    }
    .ov-tile img {
      width: 100%;
      height: 100%;
      object-fit: cover;
      display: block;
    }
    .ov-tile-idx {
      position: absolute;
      left: 5px;
      top: 5px;
      font-size: 10px;
      font-weight: 700;
      padding: 2px 5px;
      border-radius: 5px;
      background: rgba(0, 0, 0, 0.72);
      color: #f8fafc;
    }
    .ov-tile-kind {
      position: absolute;
      right: 5px;
      bottom: 5px;
      font-size: 9px;
      font-weight: 700;
      padding: 2px 5px;
      border-radius: 5px;
      background: rgba(0, 0, 0, 0.72);
      color: #bae6fd;
    }
    .ov-tile-kind.is-locked {
      color: #cbd5e1;
    }
    .ov-tile-kind.is-gal {
      color: #86efac;
    }
    .infinite-sentinel {
      width: 100vw;
      min-height: 110px;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 10px;
      padding: 24px 16px 36px;
      background: #07090d;
      color: #94a3b8;
      font-size: 13px;
      font-weight: 600;
      scroll-snap-align: none;
    }
    .infinite-sentinel button {
      cursor: pointer;
      border: 1px solid rgba(251, 191, 36, 0.55);
      background: rgba(251, 191, 36, 0.14);
      color: #fde68a;
      font-size: 12px;
      font-weight: 600;
      padding: 6px 12px;
      border-radius: 8px;
    }
    .ctrl-btn-tg {
      font-size: 16px;
      color: #7dd3fc;
      border-color: rgba(56, 189, 248, 0.4);
    }
    .ctrl-btn-tg:hover:not(:disabled) {
      background: rgba(14, 116, 144, 0.42);
      border-color: rgba(56, 189, 248, 0.75);
    }
    .overlay {
      position: absolute;
      left: 0;
      right: 0;
      bottom: 0;
      z-index: 20;
      padding: 48px 18px calc(32px + env(safe-area-inset-bottom, 0px));
      background: linear-gradient(to top, rgba(0, 0, 0, 0.84), transparent);
      display: flex;
      align-items: flex-end;
      justify-content: space-between;
      gap: 14px;
      pointer-events: none;
    }
    .card.kind-gallery .overlay {
      padding-bottom: calc(24px + env(safe-area-inset-bottom, 0px));
    }
    .video-hitarea {
      position: absolute;
      inset: 0;
      z-index: 6;
      background: transparent;
      touch-action: pan-y;
      user-select: none;
      -webkit-tap-highlight-color: transparent;
    }
    .tap-indicator {
      position: absolute;
      left: 50%;
      top: 50%;
      transform: translate(-50%, -50%) scale(0.7);
      z-index: 28;
      width: 64px;
      height: 64px;
      border-radius: 50%;
      background: rgba(15, 23, 42, 0.62);
      -webkit-backdrop-filter: blur(12px);
      backdrop-filter: blur(12px);
      border: 1px solid rgba(255, 255, 255, 0.22);
      color: #fff;
      display: flex;
      align-items: center;
      justify-content: center;
      pointer-events: none;
      opacity: 0;
      animation: scrollfp-tap-pop 520ms cubic-bezier(0.22, 1, 0.36, 1) forwards;
    }
    .tap-indicator svg {
      width: 28px;
      height: 28px;
    }
    @keyframes scrollfp-tap-pop {
      0% { opacity: 0; transform: translate(-50%, -50%) scale(0.65); }
      25% { opacity: 1; transform: translate(-50%, -50%) scale(1.04); }
      70% { opacity: 0.9; transform: translate(-50%, -50%) scale(1); }
      100% { opacity: 0; transform: translate(-50%, -50%) scale(1.18); }
    }
    .video-progress-wrap {
      position: absolute;
      left: 12px;
      right: 12px;
      bottom: calc(8px + env(safe-area-inset-bottom, 0px));
      z-index: 26;
      display: flex;
      align-items: center;
      gap: 8px;
      pointer-events: auto;
      padding: 6px 0;
      touch-action: none;
    }
    .video-progress-track {
      position: relative;
      flex: 1;
      height: 4px;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.24);
      overflow: hidden;
      cursor: pointer;
      transition: height 140ms ease;
    }
    .video-progress-wrap:hover .video-progress-track,
    .video-progress-wrap.is-scrubbing .video-progress-track {
      height: 6px;
    }
    .video-progress-fill {
      position: absolute;
      left: 0;
      top: 0;
      bottom: 0;
      width: 0%;
      border-radius: 999px;
      background: linear-gradient(90deg, #38bdf8, #34d399);
    }
    .video-time {
      font-size: 10px;
      font-weight: 700;
      font-variant-numeric: tabular-nums;
      color: rgba(241, 245, 249, 0.9);
      text-shadow: 0 1px 3px rgba(0, 0, 0, 0.9);
      white-space: nowrap;
      flex: 0 0 auto;
    }
    .meta {
      max-width: 74%;
      pointer-events: auto;
    }
    .tags {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin-bottom: 6px;
    }
    .tag {
      font-size: 11px;
      font-weight: 700;
      padding: 2px 8px;
      border-radius: 6px;
      background: rgba(255, 255, 255, 0.14);
      color: #f8fafc;
    }
    .tag-mp4 { background: rgba(56, 189, 248, 0.24); color: #bae6fd; }
    .tag-hls { background: rgba(168, 85, 247, 0.26); color: #e9d5ff; }
    .tag-gallery { background: rgba(52, 211, 153, 0.24); color: #a7f3d0; }
    .tag-lazy { background: rgba(251, 191, 36, 0.22); color: #fde68a; }
    .tag-loading { background: rgba(56, 189, 248, 0.22); color: #7dd3fc; }
    .tag-err { background: rgba(248, 113, 113, 0.26); color: #fecaca; }
    .tag-locked { background: rgba(148, 163, 184, 0.24); color: #cbd5e1; border: 1px solid rgba(148, 163, 184, 0.35); }
    .post-tags {
      display: flex;
      flex-wrap: wrap;
      gap: 4px;
      margin-bottom: 6px;
      max-height: 46px;
      overflow-y: auto;
      scrollbar-width: none;
    }
    .post-tags::-webkit-scrollbar { display: none; }
    .post-tag {
      display: inline-flex;
      align-items: center;
      font-size: 9.5px;
      font-weight: 700;
      letter-spacing: 0.03em;
      text-transform: uppercase;
      padding: 2px 7px;
      border-radius: 5px;
      background: rgba(110, 56, 74, 0.56);
      border: 1px solid rgba(251, 113, 133, 0.34);
      color: #f8fafc;
      text-decoration: none;
      line-height: 1.3;
      white-space: nowrap;
    }
    .post-tag:hover {
      background: rgba(148, 64, 92, 0.78);
      border-color: rgba(251, 113, 133, 0.65);
    }
    .post-tag-author {
      border-color: rgba(250, 204, 21, 0.85);
      background: rgba(102, 62, 42, 0.65);
      color: #fef3c7;
    }
    .title {
      font-size: 18px;
      font-weight: 700;
      line-height: 1.25;
      margin-bottom: 4px;
      color: #fff;
    }
    .sub {
      font-size: 12px;
      color: #cbd5e1;
    }
    .sub a {
      display: inline-flex;
      align-items: center;
      gap: 3px;
      color: #7dd3fc;
      text-decoration: none;
    }
    .sub a svg {
      width: 11px;
      height: 11px;
    }
    .sub a:hover {
      text-decoration: underline;
    }
    .side-ctrls {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 12px;
      pointer-events: auto;
      padding-bottom: 4px;
    }
    .like-wrap {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 3px;
    }
    .ctrl-btn {
      width: 44px;
      height: 44px;
      border-radius: 50%;
      border: 1px solid rgba(255, 255, 255, 0.18);
      background: rgba(15, 23, 42, 0.58);
      -webkit-backdrop-filter: blur(14px);
      backdrop-filter: blur(14px);
      box-shadow: 0 6px 20px rgba(0, 0, 0, 0.38);
      color: #f8fafc;
      font-size: 15px;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      transition: transform 140ms ease, background 140ms ease, border-color 140ms ease, box-shadow 140ms ease;
    }
    .ctrl-btn svg {
      width: 20px;
      height: 20px;
      display: block;
    }
    .ctrl-btn:hover:not(:disabled) {
      background: rgba(30, 41, 59, 0.85);
      border-color: rgba(255, 255, 255, 0.32);
    }
    .ctrl-btn:active:not(:disabled) {
      transform: scale(0.9);
    }
    .ctrl-btn:disabled {
      opacity: 0.55;
      cursor: wait;
    }
    .ctrl-btn-like svg {
      width: 21px;
      height: 21px;
    }
    .ctrl-btn-like.is-liked-remote {
      color: #fb7185;
      border-color: rgba(251, 113, 133, 0.65);
      background: rgba(136, 19, 55, 0.52);
      box-shadow: 0 0 22px rgba(251, 113, 133, 0.42);
      animation: scrollfp-pop 240ms cubic-bezier(0.22, 1, 0.36, 1);
    }
    .ctrl-btn-like.is-liked-remote svg {
      fill: #fb7185;
      stroke: #fb7185;
    }
    .ctrl-btn-like.is-liked-local {
      color: #fbbf24;
      border-color: rgba(251, 191, 36, 0.65);
      background: rgba(120, 53, 15, 0.52);
      animation: scrollfp-pop 240ms cubic-bezier(0.22, 1, 0.36, 1);
    }
    .ctrl-btn-like.is-liked-local svg {
      fill: #fbbf24;
      stroke: #fbbf24;
    }
    .ctrl-btn-tg {
      color: #38bdf8;
      border-color: rgba(56, 189, 248, 0.42);
    }
    .ctrl-btn-tg:hover:not(:disabled) {
      background: rgba(14, 116, 144, 0.48);
      border-color: rgba(56, 189, 248, 0.8);
    }
    .like-count {
      font-size: 11px;
      font-weight: 700;
      font-variant-numeric: tabular-nums;
      color: #f1f5f9;
      text-shadow: 0 1px 4px rgba(0, 0, 0, 0.9);
      min-height: 13px;
    }
    @keyframes scrollfp-pop {
      0% { transform: scale(1); }
      50% { transform: scale(1.22); }
      100% { transform: scale(1); }
    }
    .heart-burst {
      position: absolute;
      z-index: 45;
      pointer-events: none;
      font-size: 92px;
      line-height: 1;
      color: #fb7185;
      text-shadow: 0 0 28px rgba(251, 113, 133, 0.75), 0 8px 24px rgba(0, 0, 0, 0.55);
      transform: translate(-50%, -50%) scale(0.35);
      animation: scrollfp-heart-burst 680ms cubic-bezier(0.22, 1, 0.36, 1) forwards;
    }
    @keyframes scrollfp-heart-burst {
      0% { opacity: 0; transform: translate(-50%, -50%) scale(0.35) rotate(-8deg); }
      22% { opacity: 1; transform: translate(-50%, -54%) scale(1.18) rotate(4deg); }
      52% { opacity: 0.96; transform: translate(-50%, -58%) scale(1.02) rotate(0deg); }
      100% { opacity: 0; transform: translate(-50%, -82%) scale(1.42) rotate(0deg); }
    }
    .gallery-stage {
      position: absolute;
      inset: 0;
      z-index: 4;
      overflow: hidden;
      background: #07090d;
      touch-action: pan-y;
    }
    .gallery-track {
      display: flex;
      width: 100%;
      height: 100%;
      transition: transform 480ms cubic-bezier(0.22, 1, 0.36, 1);
    }
    .gallery-track.is-dragging {
      transition: none;
      will-change: transform;
    }
    .gallery-slide {
      flex: 0 0 100%;
      width: 100%;
      height: 100%;
      display: flex;
      align-items: center;
      justify-content: center;
      overflow: hidden;
    }
    .gallery-img {
      width: 100%;
      height: 100%;
      object-fit: contain;
      user-select: none;
      -webkit-user-drag: none;
      transition: opacity 280ms ease;
    }
    .gallery-counter {
      position: absolute;
      top: 62px;
      left: 50%;
      transform: translateX(-50%);
      z-index: 26;
      font-size: 12px;
      font-weight: 700;
      padding: 4px 12px;
      border-radius: 999px;
      background: rgba(0, 0, 0, 0.78);
      border: 1px solid rgba(255, 255, 255, 0.16);
    }
    .gallery-nav {
      position: absolute;
      top: 50%;
      transform: translateY(-50%);
      z-index: 26;
      width: 44px;
      height: 64px;
      border-radius: 10px;
      border: 1px solid rgba(255, 255, 255, 0.2);
      background: rgba(10, 14, 22, 0.84);
      color: #fff;
      font-size: 28px;
      line-height: 1;
      cursor: pointer;
    }
    .gallery-nav:hover {
      background: rgba(28, 36, 54, 0.95);
    }
    .gallery-prev { left: 16px; }
    .gallery-next { right: 16px; }
    .gallery-strip {
      position: absolute;
      left: 50%;
      bottom: 84px;
      transform: translateX(-50%);
      z-index: 26;
      display: flex;
      align-items: center;
      gap: 6px;
      max-width: min(88vw, 720px);
      padding: 6px 8px;
      border-radius: 12px;
      background: rgba(8, 12, 18, 0.9);
      border: 1px solid rgba(255, 255, 255, 0.14);
      overflow-x: auto;
      scrollbar-width: none;
    }
    .gallery-strip::-webkit-scrollbar { display: none; }
    .g-thumb {
      width: 44px;
      height: 58px;
      object-fit: cover;
      border-radius: 6px;
      border: 2px solid transparent;
      opacity: 0.6;
      cursor: pointer;
      flex: 0 0 auto;
    }
    .g-thumb:hover { opacity: 0.9; }
    .g-thumb.is-current {
      opacity: 1;
      border-color: #38bdf8;
    }
    @media (max-width: 640px) {
      .badge,
      .hud-btn,
      .ctrl-btn,
      .tap-indicator {
        -webkit-backdrop-filter: none;
        backdrop-filter: none;
        background: rgba(15, 23, 42, 0.78);
      }
      .hud-btn-close {
        background: rgba(127, 29, 29, 0.58);
      }
      .hud-btn-likes.has-likes {
        background: rgba(136, 19, 55, 0.58);
      }
      .hud-top {
        padding: calc(8px + env(safe-area-inset-top, 0px)) 10px 10px;
        gap: 6px;
      }
      .brand-title {
        display: none;
      }
      .badge {
        font-size: 10.5px;
        padding: 4px 9px;
      }
      .hud-btn {
        height: 32px;
        font-size: 11px;
        padding: 0 9px;
      }
      .hud-btn-label {
        display: none;
      }
      .hud-btn-icon-only-mobile {
        width: 32px;
        padding: 0;
      }
      .hud-btn-close {
        width: 32px;
        padding: 0;
      }
      .overlay {
        padding: 44px 12px calc(36px + env(safe-area-inset-bottom, 0px));
        gap: 10px;
      }
      .card.kind-gallery .overlay {
        padding-bottom: calc(18px + env(safe-area-inset-bottom, 0px));
      }
      .meta {
        max-width: calc(100% - 60px);
      }
      .title {
        font-size: 15px;
      }
      .sub {
        font-size: 11px;
      }
      .side-ctrls {
        gap: 11px;
      }
      .ctrl-btn {
        width: 46px;
        height: 46px;
      }
      .ctrl-btn svg {
        width: 21px;
        height: 21px;
      }
      .ctrl-btn-like svg {
        width: 22px;
        height: 22px;
      }
      .gallery-nav {
        width: 34px;
        height: 52px;
        font-size: 24px;
      }
      .gallery-prev { left: 8px; }
      .gallery-next { right: 8px; }
      .gallery-strip {
        bottom: calc(76px + env(safe-area-inset-bottom, 0px));
        max-width: 92vw;
      }
      .g-thumb {
        width: 36px;
        height: 48px;
      }
    }
  `;

  function absolutize(raw, baseUrl) {
    if (!raw || typeof raw !== "string") return "";
    const trimmed = raw.trim().replace(/\\\//g, "/").replace(/&amp;/g, "&");
    if (!trimmed || /^javascript:/i.test(trimmed) || /^blob:/i.test(trimmed)) return "";
    if (/^data:image\//i.test(trimmed)) return trimmed;
    try {
      const u = new URL(trimmed, baseUrl).href;
      return /^https?:\/\//i.test(u) ? u : "";
    } catch {
      return "";
    }
  }

  function pickImgAttr(img) {
    if (!img) return "";
    const srcset = img.getAttribute("data-srcset") || img.getAttribute("srcset") || "";
    const firstSet = srcset ? srcset.split(",")[0].trim().split(/\s+/)[0] : "";
    return (
      img.getAttribute("data-src") ||
      img.getAttribute("data-original") ||
      img.getAttribute("data-lazy-src") ||
      img.getAttribute("data-full-url") ||
      img.getAttribute("data-thumb") ||
      firstSet ||
      img.getAttribute("src") ||
      ""
    );
  }

  function detectCurrentPage(urlStr) {
    try {
      const u = new URL(urlStr);
      const pm = u.pathname.match(/\/(?:page|p)\/(\d+)\/?/i);
      if (pm) return Math.max(1, Number(pm[1]));
      for (const k of ["page", "paged", "p"]) {
        const v = u.searchParams.get(k);
        if (v && /^\d+$/.test(v)) return Math.max(1, Number(v));
      }
    } catch {
      // ignore
    }
    return 1;
  }

  function normalizePageUrl(urlStr) {
    try {
      const u = new URL(urlStr);
      u.hash = "";
      return u.href.replace(/\/$/, "");
    } catch {
      return String(urlStr || "").replace(/\/$/, "");
    }
  }

  function inferPagePathTemplate(urlStr) {
    if (!urlStr) return null;
    try {
      const u = new URL(urlStr);
      if (/\/page\/\d+\/?/i.test(u.pathname)) {
        return u.pathname.replace(/\/page\/\d+\/?/i, "/page/{page}/") + u.search;
      }
      if (/\/p\/\d+\/?/i.test(u.pathname)) {
        return u.pathname.replace(/\/p\/\d+\/?/i, "/p/{page}/") + u.search;
      }
      for (const k of ["page", "paged", "p"]) {
        if (u.searchParams.has(k)) {
          const copy = new URLSearchParams(u.search);
          copy.set(k, "{page}");
          return `${u.pathname}?${copy.toString().replace("%7Bpage%7D", "{page}")}`;
        }
      }
    } catch {
      // ignore
    }
    return null;
  }

  function detectPageTemplateInDoc(doc, baseUrl, nextUrl) {
    const direct = inferPagePathTemplate(baseUrl) || inferPagePathTemplate(nextUrl || "");
    if (direct) return direct;
    let origin = "";
    try {
      origin = new URL(baseUrl).origin;
    } catch {
      // ignore
    }
    const links = doc.querySelectorAll(
      '.pagination a[href], .pager a[href], .pages a[href], nav a[href], a[href*="/page/"], a[href*="?page="], a[href*="paged="]',
    );
    for (const a of links) {
      const h = absolutize(a.getAttribute("href"), baseUrl);
      if (!h || (origin && !h.startsWith(origin))) continue;
      const tpl = inferPagePathTemplate(h);
      if (tpl) return tpl;
    }
    return null;
  }

  function detectNextPageInDoc(doc, baseUrl, visitedNorm) {
    const curNum = detectCurrentPage(baseUrl);
    const nextNum = curNum + 1;
    const isBlocked = (h) => {
      if (!h) return true;
      const norm = normalizePageUrl(h);
      return norm === normalizePageUrl(baseUrl) || (visitedNorm && visitedNorm.has(norm));
    };
    const hasExplicitPageNum = (h) => {
      try {
        const u = new URL(h);
        const pm = u.pathname.match(/\/(?:page|p)\/(\d+)\/?/i);
        if (pm) return Number(pm[1]);
        for (const k of ["page", "paged", "p"]) {
          const v = u.searchParams.get(k);
          if (v && /^\d+$/.test(v)) return Number(v);
        }
      } catch {
        // ignore
      }
      return null;
    };
    // Tolak lonjakan jauh seperti tombol "Last page" (» -> /page/8838/) saat masih di Hal 1!
    const isWrongJump = (h) => {
      const p = hasExplicitPageNum(h);
      return p !== null && p !== nextNum;
    };

    const relNext = doc.querySelector('link[rel="next"]');
    if (relNext) {
      const h = absolutize(relNext.getAttribute("href"), baseUrl);
      if (!isBlocked(h) && !isWrongJump(h)) return h;
    }
    const candidates = doc.querySelectorAll(
      'a[rel="next"], .pagination a.next, .pager a.next, a.next, a.page-next, a[data-next-url], a[aria-label*="next" i], a[aria-label*="berikutnya" i], a[aria-label*="selanjutnya" i]',
    );
    for (const a of candidates) {
      const h = absolutize(a.getAttribute("data-next-url") || a.getAttribute("href"), baseUrl);
      if (!isBlocked(h) && !isWrongJump(h)) return h;
    }
    let origin = "";
    try {
      origin = new URL(baseUrl).origin;
    } catch {
      // ignore
    }
    const links = Array.from(doc.querySelectorAll("a[href]"));
    // Prioritas utama: cocokkan URL tepat ke halaman curNum + 1 (/page/2/, ?page=2, dll.)
    for (const a of links) {
      const h = absolutize(a.getAttribute("href"), baseUrl);
      if (isBlocked(h) || (origin && !h.startsWith(origin))) continue;
      if (hasExplicitPageNum(h) === nextNum) {
        return h;
      }
    }
    // Prioritas berikutnya: angka halaman exact (curNum + 1) di dalam blok paginasi.
    for (const a of links) {
      const h = absolutize(a.getAttribute("href"), baseUrl);
      if (isBlocked(h) || isWrongJump(h) || (origin && !h.startsWith(origin))) continue;
      const txt = (a.textContent || "").replace(/\s+/g, " ").trim();
      const inPager = Boolean(a.closest('.pagination, .pager, .pages, .nav-links, [class*="paginat" i], nav'));
      if (inPager && txt === String(nextNum)) {
        return h;
      }
    }
    // Fallback teks satu-langkah (TANPA "»" / ">>" / "more" karena sering menunjuk ke halaman terakhir!).
    for (const a of links) {
      const h = absolutize(a.getAttribute("href"), baseUrl);
      if (isBlocked(h) || isWrongJump(h) || (origin && !h.startsWith(origin))) continue;
      const txt = (a.textContent || "").replace(/\s+/g, " ").trim();
      if (/^(next|next page|load more|berikutnya|selanjutnya|›|→|>)$/i.test(txt)) {
        return h;
      }
    }
    return null;
  }

  function readCookieValue(name) {
    try {
      const match = document.cookie.match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`));
      return match ? decodeURIComponent(match[1]) : "";
    } catch {
      return "";
    }
  }

  function extractCsrfToken(doc) {
    const meta = doc.querySelector(
      'meta[name="csrf-token"], meta[name="xsrf-token"], meta[name="_token"], meta[name="csrf"]',
    );
    if (meta && meta.getAttribute("content")) return meta.getAttribute("content").trim();
    const input = doc.querySelector('input[name="_token"], input[name="csrf_token"], input[name="csrfmiddlewaretoken"]');
    if (input && input.getAttribute("value")) return input.getAttribute("value").trim();
    return readCookieValue("XSRF-TOKEN");
  }

  function parseLikeCountText(raw) {
    const txt = String(raw || "").trim();
    const m = txt.match(/(\d+(?:[.,]\d+)?)\s*([kKmM])?/);
    if (!m) return null;
    let num = Number(m[1].replace(/,/g, ""));
    if (!Number.isFinite(num)) return null;
    if (m[2]) {
      num = Math.round(num * (m[2].toLowerCase() === "k" ? 1000 : 1000000));
    }
    return num;
  }

  function isSameOriginUrl(urlStr) {
    try {
      return new URL(urlStr).origin === location.origin;
    } catch {
      return false;
    }
  }

  const LIKE_POSITIVE_RE = /(?:like|liked|unlike|fav(?!icon)|fave|favorite|favourite|favorited|unfav|upvote|heart|love|bookmark|post-like|btn-like|like-btn|post-fav|btn-fav|fav-btn|icon-heart|icon-like|icon-fav|icon-thumbs-up|thumb-up|♥|❤)/i;
  const LIKE_NEGATIVE_RE = /\b(favicon|dislike|downvote|report|delete|remove-post|share|comment|download|login|register|signup|follow|subscribe|search|category|unlike-modal)\b/i;

  const BUILTIN_LIKE_TEMPLATES = {
    "idolfap.com": {
      urlTemplate: "https://idolfap.com/api/",
      method: "POST",
      bodyType: "form",
      bodyTemplate: {
        id: "{id}",
        action: "like",
        json: "true",
      },
      contentType: "application/x-www-form-urlencoded; charset=UTF-8",
      headers: {
        "X-Requested-With": "XMLHttpRequest",
      },
      csrfHeaderName: null,
      builtin: true,
    },
    "idolfake.org": {
      urlTemplate: "https://idolfake.org/api/",
      method: "POST",
      bodyType: "form",
      bodyTemplate: {
        id: "{id}",
        action: "like",
        json: "true",
      },
      contentType: "application/x-www-form-urlencoded; charset=UTF-8",
      headers: {
        "X-Requested-With": "XMLHttpRequest",
      },
      csrfHeaderName: null,
      builtin: true,
    },
  };

  function getBuiltinLikeTemplate(hostname) {
    const base = String(hostname || "").replace(/^www\./i, "").toLowerCase();
    return BUILTIN_LIKE_TEMPLATES[base] || null;
  }

  function resolveToggleAction(rawAction, wantLiked) {
    const val = String(rawAction || "").trim().toLowerCase();
    if (val === "like" || val === "unlike") return wantLiked ? "like" : "unlike";
    if (val === "fav" || val === "unfav") return wantLiked ? "fav" : "unfav";
    if (val === "favorite" || val === "unfavorite") return wantLiked ? "favorite" : "unfavorite";
    if (val === "favourite" || val === "unfavourite") return wantLiked ? "favourite" : "unfavourite";
    return rawAction;
  }

  function getElClassString(el) {
    if (!el) return "";
    if (typeof el.className === "string") return el.className;
    if (el.className && typeof el.className.baseVal === "string") return el.className.baseVal;
    return String(el.getAttribute?.("class") || "");
  }

  function extSendMessage(payload) {
    return new Promise((resolve) => {
      try {
        if (typeof window !== "undefined" && typeof window.__scrollFpBridge === "function") {
          Promise.resolve(window.__scrollFpBridge(payload))
            .then((resp) => resolve(resp || null))
            .catch(() => resolve(null));
          return;
        }
        if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.sendMessage) {
          chrome.runtime.sendMessage(payload, (resp) => {
            if (chrome.runtime.lastError) resolve(null);
            else resolve(resp || null);
          });
          return;
        }
      } catch {
        // ignore
      }
      resolve(null);
    });
  }

  function applyPlaceholder(val, postId) {
    if (val === null || val === undefined) return val;
    if (typeof val === "string") return val.replace(/\{id\}/g, String(postId));
    if (Array.isArray(val)) return val.map((v) => applyPlaceholder(v, postId));
    if (typeof val === "object") {
      const out = {};
      for (const [k, v] of Object.entries(val)) {
        out[k] = applyPlaceholder(v, postId);
      }
      return out;
    }
    return val;
  }

  const externalScriptScanCache = new Map();

  async function scanExternalScriptsForLikeEndpoint(doc, detailUrl, itemId, fnNameHint) {
    if (externalScriptScanCache.has(location.origin)) {
      const cached = externalScriptScanCache.get(location.origin);
      if (!cached) return null;
      const endpoint = itemId
        ? cached.endpointTemplate.replace(/\{id\}/g, String(itemId))
        : cached.endpointTemplate;
      return { ...cached, endpoint };
    }

    const scriptEls = Array.from(doc.querySelectorAll("script[src]"));
    const urls = [];
    for (const s of scriptEls) {
      const abs = absolutize(s.getAttribute("src"), detailUrl);
      if (!abs || !isSameOriginUrl(abs)) continue;
      if (/jquery|bootstrap|popper|swiper|video\.js|hls\.js|analytics|gtag|cloudflare|ads/i.test(abs)) continue;
      urls.push(abs);
      if (urls.length >= 6) break;
    }

    let found = null;
    for (const scriptUrl of urls) {
      try {
        const resp = await fetch(scriptUrl, { credentials: "include" });
        if (!resp.ok) continue;
        const text = await resp.text();
        if (text.length > 600000) continue;
        const match = extractEndpointFromScriptText(text, detailUrl, "{id}", fnNameHint);
        if (match && match.endpoint && match.endpoint.includes("{id}")) {
          found = {
            mode: "script",
            endpointTemplate: match.endpoint,
            endpoint: match.endpoint.replace(/\{id\}/g, String(itemId || "")),
            method: match.method,
            needsJson: match.needsJson,
            bodyParams: itemId ? { id: String(itemId) } : {},
          };
          break;
        }
      } catch {
        // skip
      }
    }
    externalScriptScanCache.set(location.origin, found);
    return found;
  }

  function detectLikedStateFromEl(el) {
    if (!el) return false;
    const cls = getElClassString(el);
    const text = String(el.textContent || "");
    const aria = el.getAttribute("aria-pressed");
    if (aria === "true") return true;
    if (/\b(is-liked|liked|is-favorited|favorited|favourited|is-faved|faved|has-liked|user-liked|is-active)\b/i.test(cls)) return true;
    if (/\b(active|selected|on)\b/i.test(cls) && LIKE_POSITIVE_RE.test(cls)) return true;
    if (/\b(unlike|unfav|unfavorite|unfavourite|remove favorite|remove from fav)/i.test(text)) return true;
    return false;
  }

  function extractCountNearEl(el) {
    if (!el) return null;
    const innerCount = el.querySelector('.count, [class*="count" i], [data-count], .num, .score');
    if (innerCount) {
      const val = parseLikeCountText(innerCount.getAttribute("data-count") || innerCount.textContent);
      if (val !== null) return val;
    }
    if (el.getAttribute("data-count")) {
      const val = parseLikeCountText(el.getAttribute("data-count"));
      if (val !== null) return val;
    }
    const selfDigits = String(el.textContent || "").trim();
    if (/^\d[\d.,]*[kKmM]?$/.test(selfDigits)) {
      return parseLikeCountText(selfDigits);
    }
    const sibling = el.nextElementSibling;
    if (sibling && /count|num|like|score/i.test(String(sibling.className || ""))) {
      const val = parseLikeCountText(sibling.textContent);
      if (val !== null) return val;
    }
    return null;
  }

  function isFullHtmlPage(text) {
    const s = String(text || "").trim().slice(0, 300).toLowerCase();
    return s.startsWith("<!doctype html") || s.startsWith("<html") || s.includes("<head>") || s.includes("<body");
  }

  function isLikelyListingUrl(urlStr) {
    try {
      const p = new URL(urlStr).pathname.toLowerCase();
      return /^\/(?:favorites|favourites|likes|bookmarks|liked|favs|saved|account|profile|user)(?:\/|$)/.test(p) && !/\d{3,}/.test(p);
    } catch {
      return false;
    }
  }

  function findLiveDomLikeButton(itemId) {
    if (!itemId) return null;
    const safeId = String(itemId).replace(/"/g, "");
    const container = document.querySelector(
      `article[data-id="${safeId}"], .post[data-id="${safeId}"], #post-${safeId}, [data-post-id="${safeId}"]`,
    );
    if (!container) return null;
    const controls = container.querySelectorAll("button, a, [role='button']");
    for (const el of controls) {
      // Jangan pernah salah klik link menuju halaman detail post itu sendiri.
      const rawHref = (el.getAttribute("href") || "").trim();
      if (rawHref && new RegExp(`/(?:post|p|video|gallery)/${safeId}/?$`, "i").test(rawHref)) {
        continue;
      }
      const iconCls = Array.from(el.querySelectorAll("i, svg, span")).map(getElClassString).join(" ");
      // Jangan masukkan textContent umum agar judul seperti "I Love You" tidak salah terdeteksi.
      const sig = [
        getElClassString(el),
        el.id || "",
        el.getAttribute("aria-label") || "",
        el.getAttribute("title") || "",
        el.getAttribute("data-action") || "",
        el.getAttribute("onclick") || "",
        iconCls,
      ].join(" ");
      if (!LIKE_POSITIVE_RE.test(sig) || LIKE_NEGATIVE_RE.test(sig)) continue;
      return el;
    }
    return null;
  }

  function extractEndpointFromScriptText(scriptText, baseUrl, itemId, fnNameHint) {
    const text = String(scriptText || "").replace(/\\\//g, "/");
    let scope = text;
    if (fnNameHint) {
      const idx = text.indexOf(`function ${fnNameHint}`);
      if (idx >= 0) scope = text.slice(idx, idx + 2200);
    }

    // Normalisasi string concatenation seperti "/post/" + id + "/fav" menjadi "/post/{id}/fav"
    const normalizedScope = scope.replace(
      /["'`]([^"'`]*)\s*["'`]\s*\+\s*(?:encodeURIComponent\s*\(\s*)?[a-zA-Z_$][\w$.]*(?:\s*\))?\s*\+\s*["'`]([^"'`]*)["'`]/g,
      '"$1{id}$2"',
    );

    // Hanya tangkap URL dari panggilan jaringan sungguhan (bukan string route statis acak).
    const patterns = [
      /(?:fetch|axios\.(?:post|get)|(?:\$|jQuery)\.(?:post|get|ajax)|\.open)\s*\(\s*(?:["'`](?:POST|GET)["'`]\s*,\s*)?(?:{[^}]*url\s*:\s*)?["'`]([^"'`]*(?:like|fav(?!icon)|fave|favorite|favourite|heart|bookmark|upvote|reaction)[^"'`]*)["'`]/gi,
    ];
    for (const re of patterns) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(normalizedScope)) !== null) {
        let rawUrl = m[1];
        if (!rawUrl || LIKE_NEGATIVE_RE.test(rawUrl)) continue;
        if (/\.(?:css|js|png|jpg|jpeg|svg|webp|woff2?|ico)(?:[?#]|$)/i.test(rawUrl)) continue;
        if (isLikelyListingUrl(absolutize(rawUrl, baseUrl))) continue;
        if (itemId) {
          rawUrl = rawUrl.replace(/\$\{[^}]+\}/g, itemId).replace(/\{id\}/gi, itemId);
        }
        const abs = absolutize(rawUrl, baseUrl);
        if (!abs || !isSameOriginUrl(abs)) continue;
        const snippet = normalizedScope.slice(Math.max(0, m.index - 100), m.index + 280);
        const method = /\bGET\b|(?:\$|jQuery)\.get\b|axios\.get\b/i.test(snippet) ? "GET" : "POST";
        const needsJson = /application\/json|JSON\.stringify|\/api\//i.test(snippet);
        return { endpoint: abs, method, needsJson };
      }
    }
    return null;
  }

  function extractLikeInfoFromDoc(doc, html, detailUrl, itemId) {
    const csrfToken = extractCsrfToken(doc);
    let bestLiked = false;
    let bestCount = null;

    // 1. Cek <form> like/fav/vote
    for (const form of doc.querySelectorAll("form")) {
      const action = form.getAttribute("action") || "";
      const sig = `${action} ${form.className || ""} ${form.id || ""}`;
      if (!LIKE_POSITIVE_RE.test(sig) || LIKE_NEGATIVE_RE.test(sig)) continue;
      const endpoint = absolutize(action || detailUrl, detailUrl);
      if (!endpoint || !isSameOriginUrl(endpoint)) continue;
      const bodyParams = {};
      for (const inp of form.querySelectorAll("input[name]")) {
        const name = inp.getAttribute("name");
        if (name) bodyParams[name] = inp.getAttribute("value") || "";
      }
      const btn = form.querySelector("button, input[type='submit']");
      return {
        mode: "form",
        endpoint,
        method: (form.getAttribute("method") || "POST").toUpperCase() === "GET" ? "GET" : "POST",
        bodyParams,
        csrfToken: bodyParams._token || csrfToken,
        liked: detectLikedStateFromEl(btn || form),
        count: extractCountNearEl(btn || form),
        needsJson: false,
      };
    }

    // 2. Cek button / link like/fav/vote
    const candidates = doc.querySelectorAll("button, a, [role='button']");
    let fnHint = null;
    for (const el of candidates) {
      const iconCls = Array.from(el.querySelectorAll("i, svg, span")).map(getElClassString).join(" ");
      const sig = [
        getElClassString(el),
        el.id || "",
        el.getAttribute("aria-label") || "",
        el.getAttribute("title") || "",
        el.getAttribute("data-action") || "",
        el.getAttribute("data-like-url") || "",
        el.getAttribute("data-fav-url") || "",
        el.getAttribute("data-url") || "",
        el.getAttribute("data-href") || "",
        el.getAttribute("onclick") || "",
        el.getAttribute("href") || "",
        el.textContent || "",
        iconCls,
      ].join(" ");
      if (!LIKE_POSITIVE_RE.test(sig)) continue;
      if (LIKE_NEGATIVE_RE.test(sig)) continue;

      bestLiked = bestLiked || detectLikedStateFromEl(el);
      if (bestCount === null) bestCount = extractCountNearEl(el);

      const dataUrl =
        el.getAttribute("data-like-url") ||
        el.getAttribute("data-fav-url") ||
        el.getAttribute("data-endpoint") ||
        el.getAttribute("data-url") ||
        el.getAttribute("data-href") ||
        "";
      const rawHref = el.getAttribute("href") || "";
      const rawUrl = dataUrl || (rawHref && !/^(#|javascript:)/i.test(rawHref.trim()) ? rawHref : "");

      if (rawUrl) {
        const endpoint = absolutize(rawUrl, detailUrl);
        if (
          endpoint &&
          isSameOriginUrl(endpoint) &&
          !isLikelyListingUrl(endpoint) &&
          normalizePageUrl(endpoint) !== normalizePageUrl(detailUrl)
        ) {
          const explicitMethod = (el.getAttribute("data-method") || "").toUpperCase();
          const method = explicitMethod === "GET" || explicitMethod === "POST"
            ? explicitMethod
            : dataUrl
              ? "POST"
              : "GET";
          return {
            mode: "url",
            endpoint,
            method,
            bodyParams: itemId ? { id: String(itemId) } : {},
            csrfToken,
            liked: detectLikedStateFromEl(el),
            count: extractCountNearEl(el),
            needsJson: /\/api\//i.test(endpoint),
          };
        }
      }

      const onclick = el.getAttribute("onclick") || "";
      if (onclick) {
        const directCall = extractEndpointFromScriptText(onclick, detailUrl, itemId, null);
        if (directCall) {
          return {
            mode: "script",
            ...directCall,
            bodyParams: itemId ? { id: String(itemId) } : {},
            csrfToken,
            liked: detectLikedStateFromEl(el),
            count: extractCountNearEl(el),
          };
        }
        const fnMatch = onclick.match(/([a-zA-Z_$][\w$]*)\s*\(/);
        if (fnMatch) fnHint = fnMatch[1];
      }
    }

    // 3. Cek inline <script> untuk endpoint AJAX like/fav (mis. /post/12345/like)
    if (fnHint) {
      const fromFn = extractEndpointFromScriptText(html, detailUrl, itemId, fnHint);
      if (fromFn) {
        return {
          mode: "script",
          ...fromFn,
          bodyParams: itemId ? { id: String(itemId) } : {},
          csrfToken,
          liked: bestLiked,
          count: bestCount,
        };
      }
    }
    const inlineScripts = Array.from(doc.querySelectorAll("script:not([src])")).map((s) => s.textContent || "").join("\n");
    if (inlineScripts) {
      const fromScripts = extractEndpointFromScriptText(inlineScripts, detailUrl, itemId, null);
      if (fromScripts) {
        return {
          mode: "script",
          ...fromScripts,
          bodyParams: itemId ? { id: String(itemId) } : {},
          csrfToken,
          liked: bestLiked,
          count: bestCount,
        };
      }
    }

    return {
      mode: "local",
      endpoint: null,
      method: "POST",
      bodyParams: {},
      csrfToken,
      liked: bestLiked,
      count: bestCount,
      needsJson: false,
      fnHint,
    };
  }

  const TAG_NOISE_RE = /^(?:report|upload|terms|contacts?|home|news|follow|gallery|idols?|japanese|account|login|register|signup|help|en|id|next|prev|back|more|share|like|unlike|fav|save|comment|comments|video|videos|photo|photos|image|images|all|new|top|hot|best|exclusive content)$/i;

  function extractTagsFromEl(root, baseUrl) {
    if (!root || !root.querySelectorAll) return [];
    const seen = new Set();
    const authorTags = [];
    const otherTags = [];
    const candidates = root.querySelectorAll(
      '.post-tags a, .tags a, .tag-list a, [class*="post-tag" i] a, [class*="tag" i] a, a[href*="/tag/"], a[href*="/tags/"], a[href*="/idol/"], a[href*="/group/"], a[href*="/author/"], a[href*="/creator/"], a[href*="/user/"], a[href*="/u/"], a[href*="/category/"], a[href*="/genre/"], a[href*="/model/"], a[href*="/label/"]',
    );
    for (const a of candidates) {
      if (a.closest && a.closest("header, nav, footer, .pagination, .pager, .comments")) continue;
      const rawText = (a.textContent || "").replace(/\s+/g, " ").trim();
      if (!rawText || rawText.length < 2 || rawText.length > 36) continue;
      if (/^\d+$/.test(rawText) || TAG_NOISE_RE.test(rawText)) continue;
      const key = rawText.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);

      const href = absolutize(a.getAttribute("href"), baseUrl);
      const cls = String(a.className || "") + " " + String(a.getAttribute("style") || "");
      const isAuthor =
        /\/(?:user|author|creator|profile|u|uploader|member|channel)\//i.test(href) ||
        /\b(author|creator|owner|uploader|verified|gold|yellow|vip|highlight|is-author)\b/i.test(cls) ||
        /#(?:f59e0b|fbbf24|eab308|facc15|ffd|ff0)|yellow|gold/i.test(cls);

      const entry = { label: rawText, url: href || "", isAuthor };
      if (isAuthor) authorTags.push(entry);
      else otherTags.push(entry);
    }
    return [...authorTags, ...otherTags];
  }

  function mergeTags(existing, incoming) {
    const seen = new Set();
    const authors = [];
    const others = [];
    const push = (t) => {
      if (!t || !t.label) return;
      const label = String(t.label).trim();
      if (!label) return;
      const key = label.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      const entry = { label, url: t.url || "", isAuthor: Boolean(t.isAuthor) };
      if (entry.isAuthor) authors.push(entry);
      else others.push(entry);
    };
    (Array.isArray(existing) ? existing : []).forEach(push);
    (Array.isArray(incoming) ? incoming : []).forEach(push);
    return [...authors, ...others];
  }

  function parsePostCardsFromDoc(doc, baseUrl) {
    const articles = Array.from(
      doc.querySelectorAll(
        "article.post, article[data-id], .post[data-id], .posts article, .post-list article, .post-item, .gallery-item, .video-item",
      ),
    );
    const seen = new Set();
    const items = [];
    for (const article of articles) {
      const titleAnchor =
        article.querySelector('.post-details-left a, a[href*="/post/"], a[href*="/video/"], a[href*="/gallery/"], a[href]') ||
        article.closest("a[href]");
      const rawHref = titleAnchor ? titleAnchor.getAttribute("href") || "" : "";
      const detailUrl = rawHref ? absolutize(rawHref, baseUrl) : "";
      const img = article.querySelector("img.lazy, img[data-src], img[data-original], img");
      const videoEl = article.querySelector("video[poster]");
      let thumb = absolutize(pickImgAttr(img), baseUrl);
      if (/^data:image\/gif;base64,R0lGOD/i.test(thumb)) thumb = "";
      if (!thumb && videoEl) thumb = absolutize(videoEl.getAttribute("poster"), baseUrl);

      let id = (article.getAttribute("data-id") || "").trim();
      if (!id) {
        const m = (article.getAttribute("id") || "").match(/(\d{2,})/);
        if (m) id = m[1];
      }
      if (!id) {
        const m = rawHref.match(/\/(?:post|p|video|gallery)\/(\d+)/i) || rawHref.match(/(\d{2,})/);
        if (m) id = m[1];
      }
      if (!id && thumb) {
        const m = thumb.match(/\/(\d{3,})[-_.]/);
        if (m) id = m[1];
      }
      if (!id && detailUrl) {
        id = detailUrl;
      }
      if (!id || seen.has(id)) continue;
      // Jangan buang card yang punya detailUrl valid walau thumbnail lazy-nya belum terisi.
      if (!thumb && !detailUrl) continue;

      const isVideo = Boolean(article.querySelector('i.icon-video, [class*="icon-video"], [class*="video-icon"], [class*="fa-video"], [class*="fa-play"], [data-type="video"], .video-badge'));
      const isPicture = Boolean(article.querySelector('i.icon-picture, [class*="icon-picture"], [class*="icon-image"], [class*="icon-photo"], [class*="icon-gallery"], [class*="fa-image"], [class*="fa-photo"], [class*="fa-camera"], [data-type="gallery"], [data-type="photo"], [data-type="image"]'));
      const countEl = article.querySelector(".post-details-right .post-details-set, .post-details-set");
      const countDigits = countEl ? (countEl.textContent || "").replace(/\D+/g, "") : "";
      const parsedCount = countDigits ? Number(countDigits) : undefined;

      let mediaKind = "video";
      if (isPicture || (!isVideo && parsedCount && parsedCount > 1)) {
        mediaKind = "gallery";
      } else if (!isVideo && /gallery|album|photo|pic|set/i.test(rawHref)) {
        mediaKind = "gallery";
      } else if (!isVideo && !isPicture && !detailUrl) {
        continue;
      }

      const title =
        (titleAnchor && titleAnchor.textContent && titleAnchor.textContent.trim()) ||
        (img && img.getAttribute("alt") && img.getAttribute("alt").trim()) ||
        id;
      const tags = extractTagsFromEl(article, baseUrl);
      seen.add(id);
      items.push({
        id,
        title,
        media_kind: mediaKind,
        thumbnail_url: thumb,
        video_url: "",
        image_urls: [],
        media_count: mediaKind === "gallery" ? parsedCount : 1,
        tags,
        detail_url: detailUrl || absolutize(`/post/${id}/`, baseUrl),
        source_url: baseUrl,
      });
    }
    return items;
  }

  function enrichTitleFromTags(rawTitle, tags, id) {
    const title = String(rawTitle || "").trim();
    const list = Array.isArray(tags) ? tags : [];
    const nonAuthor = list
      .filter((t) => t && t.label && !t.isAuthor)
      .map((t) => String(t.label).trim())
      .filter(Boolean);
    if (nonAuthor.length === 0) return title || String(id || "");

    const lowerTitle = title.toLowerCase();
    const isGeneric =
      !title ||
      title === String(id || "") ||
      /^(?:nude|sex|hot|fake|solo|selfie|cute|video|photo|gallery|pic|pics|set|fucking|blowjob|titjob|boobs|tits|ass|pussy|shows? (?:boobs|tits|ass|pussy)|no title|untitled)$/i.test(
        title,
      ) ||
      (title.length <= 12 && !title.includes("-") && !title.includes(" "));

    if (!isGeneric) return title;

    // Ambil maksimal 4 tag utama yang bukan sama persis dengan judul saat ini.
    const primary = nonAuthor.filter(
      (lbl) =>
        lbl.toLowerCase() !== lowerTitle &&
        !/^(?:singer|actor|actress|model|idol|kpop|japanese|korean|group|female|male)$/i.test(lbl),
    );
    const chosen = (primary.length > 0 ? primary : nonAuthor).slice(0, 4);
    if (chosen.length === 0) return title;
    const prefix = chosen.join(", ");
    return title && title !== String(id || "") ? `${prefix} - ${title}` : prefix;
  }

  function resolveDetailFromDoc(doc, html, detailUrl, item) {
    const extractVideo = () => {
      const selectors = [
        ".post-media-item video source[src]",
        ".post-media-item video source[data-src]",
        ".post-media-item video[src]",
        ".post-media-item video[data-src]",
        "video.post-video source[src]",
        "video.post-video source[data-src]",
        "video source[src]",
        "video source[data-src]",
        "video[src]",
        "video[data-src]",
      ];
      for (const sel of selectors) {
        for (const el of doc.querySelectorAll(sel)) {
          const raw = el.getAttribute("src") || el.getAttribute("data-src");
          const abs = absolutize(raw, detailUrl);
          if (abs && /\.(?:mp4|webm|m4v|m3u8)(?:[?#]|$)/i.test(abs)) return abs;
        }
      }
      const og = doc.querySelector('meta[property="og:video"], meta[property="og:video:url"], meta[property="og:video:secure_url"], meta[name="twitter:player:stream"]');
      if (og) {
        const abs = absolutize(og.getAttribute("content"), detailUrl);
        if (abs && /\.(?:mp4|webm|m4v|m3u8)(?:[?#]|$)/i.test(abs)) return abs;
      }
      const unescaped = html.replace(/\\\//g, "/").replace(/&amp;/g, "&");
      const matches = unescaped.match(/(?:https?:)?\/\/[^"'\s<>\\]+\.(?:mp4|webm|m4v|m3u8)(?:\?[^"'\s<>\\]*)?|\/[^"'\s<>\\]+\.(?:mp4|webm|m4v|m3u8)(?:\?[^"'\s<>\\]*)?/gi) || [];
      for (const raw of matches) {
        const abs = absolutize(raw, detailUrl);
        if (abs && !/preview|thumb|sprite/i.test(abs)) return abs;
      }
      return "";
    };

    const extractGallery = () => {
      const seen = new Set();
      const urls = [];
      const expectedCount = Number(item.media_count) || 0;
      const add = (raw) => {
        const abs = absolutize(raw, detailUrl);
        if (!abs || seen.has(abs)) return;
        if (/\/thumb\/|avatar|emoji|icon|sprite|logo|pixel|spacer|1x1/i.test(abs)) return;
        seen.add(abs);
        urls.push(abs);
      };
      const addFromImg = (el) => {
        if (!el) return;
        const parentA = el.closest && el.closest("a[href]");
        const pHref = parentA ? parentA.getAttribute("href") || "" : "";
        if (pHref && /\.(?:jpg|jpeg|png|webp|gif|avif)(?:[?#]|$)/i.test(pHref)) {
          add(pHref);
        }
        for (const attr of ["data-full-url", "data-full", "data-big", "data-image", "data-original", "data-src", "data-lazy-src", "data-href", "src"]) {
          const v = el.getAttribute && el.getAttribute(attr);
          if (v && !/\/thumb\//i.test(v)) add(v);
        }
        const ss = (el.getAttribute && (el.getAttribute("data-srcset") || el.getAttribute("srcset"))) || "";
        if (ss) {
          const first = ss.split(",")[0]?.trim().split(/\s+/)[0];
          if (first && !/\/thumb\//i.test(first)) add(first);
        }
      };

      const scoped = doc.querySelectorAll(
        ".post-media-item img, .post-media-item a[href], .post-media img, .post-media a[href], .post-gallery img, .post-gallery a[href], .swiper-slide img, .carousel-item img, .slider-item img",
      );
      if (scoped.length > 0) {
        for (const el of scoped) {
          if (el.tagName === "A") {
            const href = el.getAttribute("href") || "";
            if (href && /\.(?:jpg|jpeg|png|webp|gif|avif)(?:[?#]|$)/i.test(href)) {
              add(href);
            }
          } else {
            addFromImg(el);
          }
        }
      }

      // Bila jumlah foto masih kurang dari expectedCount (atau scoped kosong), pindai seluruh HTML (/files/src/... dan <noscript>).
      const unescaped = html.replace(/\\\//g, "/").replace(/&amp;/g, "&");
      if (urls.length === 0 || (expectedCount > 1 && urls.length < expectedCount)) {
        const srcMatches =
          unescaped.match(
            /(?:https?:)?\/\/[^"'\s<>\\]+\/files\/src\/[^"'\s<>\\]+\.(?:jpg|jpeg|png|webp|gif|avif)(?:\?[^"'\s<>\\]*)?|\/files\/src\/[^"'\s<>\\]+\.(?:jpg|jpeg|png|webp|gif|avif)(?:\?[^"'\s<>\\]*)?/gi,
          ) || [];
        for (const raw of srcMatches) add(raw);
      }

      // Cek isi <noscript> yang tidak otomatis diparse DOMParser sebagai elemen <img>.
      if (urls.length === 0 || (expectedCount > 1 && urls.length < expectedCount)) {
        for (const ns of doc.querySelectorAll("noscript")) {
          const nsText = ns.textContent || "";
          const matches = nsText.match(/(?:src|data-src)\s*=\s*["']([^"']+\.(?:jpg|jpeg|png|webp|gif|avif)(?:\?[^"']*)?)["']/gi) || [];
          for (const entry of matches) {
            const m = entry.match(/["']([^"']+)["']/);
            if (m) add(m[1]);
          }
        }
      }

      if (urls.length > 0) return urls;
      for (const img of doc.querySelectorAll("main img, article img, img")) {
        const raw = pickImgAttr(img);
        if (raw && /\.(?:jpg|jpeg|png|webp|gif|avif)(?:[?#]|$)/i.test(raw)) add(raw);
      }
      return urls;
    };

    const updated = { ...item };
    const tryVideo = () => {
      const v = extractVideo();
      if (v) {
        updated.media_kind = "video";
        updated.video_url = v;
        updated.media_count = 1;
        return true;
      }
      return false;
    };
    const tryGallery = () => {
      const imgs = extractGallery();
      if (imgs.length > 0) {
        updated.media_kind = "gallery";
        updated.image_urls = imgs;
        updated.media_count = imgs.length;
        return true;
      }
      return false;
    };

    const ok = item.media_kind === "gallery" ? tryGallery() || tryVideo() : tryVideo() || tryGallery();
    const likeInfo = extractLikeInfoFromDoc(doc, html, detailUrl, item.id);
    const detailTags = extractTagsFromEl(doc, detailUrl);
    if (detailTags.length > 0) {
      updated.tags = mergeTags(item.tags, detailTags);
    }
    if (Array.isArray(updated.tags) && updated.tags.length > 0) {
      updated.title = enrichTitleFromTags(updated.title, updated.tags, updated.id);
    }
    if (!ok) {
      const pageText = String((doc.body && doc.body.textContent) || "").toLowerCase();
      const isExclusive =
        /exclusive content|hides this (?:image|video|post) from public view|access to hidden materials|members[- ]only|private content/i.test(
          pageText,
        );
      if (isExclusive) {
        return {
          _locked: true,
          _reason: "Konten eksklusif kreator (tidak publik)",
          _tags: updated.tags || item.tags || [],
          _title: updated.title || item.title || "",
        };
      }
      return null;
    }
    updated._likeInfo = likeInfo;
    return updated;
  }

  function destroyExisting() {
    const existing = document.getElementById(HOST_ID);
    if (existing) {
      if (typeof existing.__scrollFpCleanup === "function") existing.__scrollFpCleanup();
      existing.remove();
    }
  }

  window.__scrollFpOpenViewer = function (initialData) {
    if (!initialData || !Array.isArray(initialData.items) || initialData.items.length === 0) {
      return { ok: false, error: "Tidak ada item media untuk ditampilkan." };
    }

    destroyExisting();

    const prevHtmlOverflow = document.documentElement.style.overflow;
    const prevBodyOverflow = document.body.style.overflow;
    document.documentElement.style.overflow = "hidden";
    document.body.style.overflow = "hidden";

    const host = document.createElement("div");
    host.id = HOST_ID;
    const shadow = host.attachShadow({ mode: "open" });

    const style = document.createElement("style");
    style.textContent = VIEWER_CSS;
    shadow.appendChild(style);

    const app = document.createElement("div");
    app.className = "app";
    shadow.appendChild(app);

    const items = initialData.items.map((it) => ({ ...it, image_urls: Array.isArray(it.image_urls) ? [...it.image_urls] : [] }));
    const gallerySlideById = new Map();
    const resolvePromises = new Map();
    const failedErrors = new Map();
    const lockedReasons = new Map();
    const likeInfoById = new Map();
    const likeInFlight = new Set();
    const likeStorageKey = `scrollfp:liked:${location.hostname}`;
    const lastSeenStorageKey = `scrollfp:lastSeen:${location.hostname}`;
    const autoOpenSessionKey = `scrollfp:autoOpen:${location.hostname}`;
    const focusTagLabel = initialData.focusTagLabel || "";
    const parentSnapshot = initialData.parentSnapshot || null;
    try {
      sessionStorage.setItem(autoOpenSessionKey, "1");
    } catch {
      // ignore
    }
    // Simpan sangat ringan: hanya ID -> "r" (remote) | "l" (lokal), tanpa thumbnail/judul agar tidak berat.
    const loadLocalLikes = () => {
      try {
        const raw = localStorage.getItem(likeStorageKey);
        const parsed = raw ? JSON.parse(raw) : {};
        if (!parsed || typeof parsed !== "object") return {};
        const compact = {};
        for (const [k, v] of Object.entries(parsed)) {
          if (v === "r" || v === "l") compact[k] = v;
          else if (v && typeof v === "object") compact[k] = v.remote ? "r" : "l";
        }
        return compact;
      } catch {
        return {};
      }
    };
    const saveLocalLikes = () => {
      try {
        localStorage.setItem(likeStorageKey, JSON.stringify(localLikes));
      } catch {
        // ignore storage quota / privacy mode
      }
    };
    const localLikes = loadLocalLikes();
    const loadLastSeen = () => {
      try {
        const raw = localStorage.getItem(lastSeenStorageKey);
        const parsed = raw ? JSON.parse(raw) : null;
        return parsed && typeof parsed === "object" && parsed.id ? parsed : null;
      } catch {
        return null;
      }
    };
    const saveLastSeen = (item) => {
      if (!item || !item.id) return;
      try {
        localStorage.setItem(
          lastSeenStorageKey,
          JSON.stringify({
            id: String(item.id),
            title: String(item.title || item.id).slice(0, 80),
            savedAt: Date.now(),
          }),
        );
      } catch {
        // ignore
      }
    };
    let previousLastSeen = loadLastSeen();
    let allowTrackLastSeen = !previousLastSeen && !focusTagLabel;
    let isResumingLastSeen = false;
    let tgSyncMsgId = null;
    let tgSyncTimer = null;
    const loadedPageUrls = new Set([normalizePageUrl(initialData.source_url || location.href)]);

    let activeIndex = 0;
    let activateTimer = null;
    let prefetchTimer = null;
    let aspectMode = "fit";
    let isMuted = false;
    let currentPage = initialData.current_page || detectCurrentPage(initialData.source_url || location.href);
    const rawInitialNext = initialData.next_page_url || null;
    const rawInitialNextNum = rawInitialNext ? detectCurrentPage(rawInitialNext) : null;
    let nextPageUrl =
      (rawInitialNext && rawInitialNextNum === currentPage + 1 ? rawInitialNext : null) ||
      detectNextPageInDoc(document, location.href, loadedPageUrls);
    let pagePathTemplate = initialData.page_path_template || detectPageTemplateInDoc(document, location.href, nextPageUrl || rawInitialNext);
    let isLoadingPage = false;
    let pageLoadError = "";
    let reachedEnd = !nextPageUrl && !pagePathTemplate;
    let toastTimer = null;

    const ICONS = {
      heart: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>',
      send: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m22 2-7 20-4-9-9-4Z"/><path d="M22 2 11 13"/></svg>',
      pause: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16" rx="1.5"/><rect x="14" y="4" width="4" height="16" rx="1.5"/></svg>',
      play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 4.7a1 1 0 0 1 1.52-.85l11.2 7.3a1 1 0 0 1 0 1.7l-11.2 7.3A1 1 0 0 1 7 19.3V4.7z"/></svg>',
      fit: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"/></svg>',
      fill: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7"/></svg>',
      volOn: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>',
      volOff: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>',
      close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>',
      refresh: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/></svg>',
      ext: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>',
      grid: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>',
      back: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"/></svg>',
    };

    const hud = document.createElement("header");
    hud.className = "hud-top";
    hud.innerHTML = `
      <div class="hud-brand">
        <button class="hud-btn hud-btn-back hud-btn-icon-only-mobile ${parentSnapshot ? "" : "hidden"}" data-role="back-feed" type="button" title="Kembali ke Feed Utama">${ICONS.back}<span class="hud-btn-label">Kembali</span></button>
        <span class="dot"></span>
        <span class="brand-title">ScrollFp</span>
        <span class="badge" data-role="badge"></span>
      </div>
      <div class="hud-actions">
        <button class="hud-btn hud-btn-retry hud-btn-icon-only-mobile hidden" data-role="retry-page" type="button" title="Muat ulang halaman berikutnya"></button>
        <button class="hud-btn hud-btn-icon-only-mobile" data-role="grid-toggle" type="button" title="Overview Grid (G)">${ICONS.grid}</button>
        <button class="hud-btn hud-btn-icon-only-mobile" data-role="aspect" type="button" title="Ganti Fit / Fill (F)">${ICONS.fit}<span class="hud-btn-label js-aspect-txt">Fit</span></button>
        <button class="hud-btn hud-btn-icon-only-mobile" data-role="mute" type="button" title="Mute / Unmute (M)">${ICONS.volOn}<span class="hud-btn-label js-mute-txt">ON</span></button>
        <button class="hud-btn hud-btn-close" data-role="close" type="button" title="Tutup (Esc)">${ICONS.close}</button>
      </div>
    `;
    app.appendChild(hud);

    const gridOverlay = document.createElement("div");
    gridOverlay.className = "overview-grid-overlay hidden";
    gridOverlay.innerHTML = `
      <div class="overview-grid-head">
        <span data-role="grid-title">Overview Feed</span>
        <button class="hud-btn hud-btn-close" data-role="grid-close" type="button" title="Tutup Grid">${ICONS.close}</button>
      </div>
      <div class="overview-grid-body" data-role="grid-body"></div>
    `;
    app.appendChild(gridOverlay);

    const toastEl = document.createElement("div");
    toastEl.className = "toast";
    app.appendChild(toastEl);

    const resumePill = document.createElement("div");
    resumePill.className = "resume-pill hidden";
    const resumeBtn = document.createElement("button");
    resumeBtn.type = "button";
    resumeBtn.className = "resume-pill-btn";
    const resumeDismissBtn = document.createElement("button");
    resumeDismissBtn.type = "button";
    resumeDismissBtn.className = "resume-pill-dismiss";
    resumeDismissBtn.title = "Tutup";
    resumeDismissBtn.textContent = "×";
    resumePill.append(resumeBtn, resumeDismissBtn);
    app.appendChild(resumePill);

    const feed = document.createElement("main");
    feed.className = "feed";
    feed.dataset.aspect = aspectMode;
    feed.tabIndex = 0;
    app.appendChild(feed);

    const sentinel = document.createElement("div");
    sentinel.className = "infinite-sentinel";

    const badgeEl = hud.querySelector('[data-role="badge"]');
    const backFeedBtn = hud.querySelector('[data-role="back-feed"]');
    const retryPageBtn = hud.querySelector('[data-role="retry-page"]');
    const gridToggleBtn = hud.querySelector('[data-role="grid-toggle"]');
    const aspectBtn = hud.querySelector('[data-role="aspect"]');
    const muteBtn = hud.querySelector('[data-role="mute"]');
    const closeBtn = hud.querySelector('[data-role="close"]');
    const gridTitleEl = gridOverlay.querySelector('[data-role="grid-title"]');
    const gridBodyEl = gridOverlay.querySelector('[data-role="grid-body"]');
    const gridCloseBtn = gridOverlay.querySelector('[data-role="grid-close"]');
    let learnedTemplate = null;
    let tgState = { configured: false, autoOnLike: false };
    const tgInFlight = new Set();

    async function refreshTelegramState() {
      const resp = await extSendMessage({ type: "get_telegram_state" });
      if (resp && resp.ok) {
        tgState = {
          configured: Boolean(resp.configured),
          autoOnLike: Boolean(resp.autoOnLike),
        };
      }
      return tgState;
    }

    async function sendItemToTelegram(idx, reason = "save", silentIfUnconfigured = false) {
      let item = items[idx];
      if (!item || tgInFlight.has(item.id)) return;
      const st = await refreshTelegramState();
      if (!st.configured) {
        if (!silentIfUnconfigured) {
          showToast("Atur Bot Token & Chat ID di Pengaturan Telegram dulu", "local");
        }
        return;
      }
      tgInFlight.add(item.id);
      const card = getCard(idx);
      const btn = card && card.querySelector(".js-tg-btn");
      if (btn) btn.disabled = true;
      try {
        // Resolve dulu jika media asli (video_url / image_urls) belum dimuat.
        if (!isResolved(item) && item.detail_url && !lockedReasons.has(item.id)) {
          if (!silentIfUnconfigured) showToast("Menyiapkan media untuk Telegram...", "info");
          const resolved = await ensureResolved(idx);
          if (resolved) item = resolved;
        }
        if (!silentIfUnconfigured) {
          if (item.media_kind === "gallery" && item.image_urls.length > 1) {
            showToast(`Mengirim album (${item.image_urls.length} foto) ke Telegram...`, "info");
          } else if (item.video_url) {
            showToast("Mengirim video ke Telegram...", "info");
          } else {
            showToast("Mengirim ke Telegram...", "info");
          }
        }
        const resp = await extSendMessage({
          type: "send_telegram",
          item: {
            id: item.id,
            title: item.title,
            media_kind: item.media_kind,
            media_count: item.media_count,
            thumbnail_url: item.thumbnail_url,
            video_url: item.video_url || "",
            detail_url: item.detail_url,
            source_url: item.source_url,
            image_urls: item.image_urls || [],
            tags: Array.isArray(item.tags) ? item.tags : [],
          },
          reason,
        });
        if (resp && resp.ok) {
          if (resp.mode === "video") {
            showToast("Video terkirim ke Telegram", "ok");
          } else if (resp.mode === "album") {
            showToast(`Album ${resp.sentCount || item.image_urls.length} foto terkirim ke Telegram`, "ok");
          } else if (resp.mode === "photo") {
            showToast("Foto terkirim ke Telegram", "ok");
          } else if (resp.note) {
            showToast(resp.note, "local");
          } else {
            showToast("Terkirim ke Telegram", "ok");
          }
        } else {
          showToast((resp && resp.error) || "Gagal mengirim ke Telegram", "err");
        }
      } finally {
        tgInFlight.delete(item.id);
        if (btn) btn.disabled = false;
      }
    }

    async function maybeAutoSendTelegramOnLike(idx, reason) {
      const st = await refreshTelegramState();
      if (st.configured && st.autoOnLike) {
        void sendItemToTelegram(idx, reason, false);
      }
    }

    function createTelegramControl(idx) {
      const tgBtn = document.createElement("button");
      tgBtn.className = "ctrl-btn ctrl-btn-tg js-tg-btn";
      tgBtn.type = "button";
      tgBtn.innerHTML = ICONS.send;
      tgBtn.title = "Kirim ke Telegram (T)";
      tgBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        void sendItemToTelegram(idx, "save", false);
      });
      return tgBtn;
    }

    async function refreshLearnedTemplate() {
      const resp = await extSendMessage({ type: "get_like_template", hostname: location.hostname });
      const stored = resp && resp.ok && resp.template ? resp.template : null;
      learnedTemplate = stored || getBuiltinLikeTemplate(location.hostname);
      return learnedTemplate;
    }

    function showToast(text, tone = "info") {
      toastEl.textContent = text;
      toastEl.className = `toast is-visible${tone === "ok" ? " is-ok" : tone === "local" ? " is-local" : tone === "err" ? " is-err" : ""}`;
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = setTimeout(() => {
        toastEl.classList.remove("is-visible");
      }, 2600);
    }

    function updateSentinelUI() {
      sentinel.textContent = "";
      if (isLoadingPage) {
        sentinel.textContent = `Memuat halaman ${currentPage + 1}...`;
      } else if (pageLoadError) {
        const msg = document.createElement("span");
        msg.textContent = `Gagal memuat hal ${currentPage + 1}: ${pageLoadError}`;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.textContent = "Coba lagi";
        btn.addEventListener("click", () => {
          pageLoadError = "";
          void loadNextPage();
        });
        sentinel.append(msg, btn);
      } else if (reachedEnd) {
        sentinel.textContent = `Akhir feed · ${items.length} item dimuat`;
      } else {
        sentinel.textContent = `∞ Scroll otomatis aktif · menyiapkan halaman ${currentPage + 1}`;
      }
    }

    function showResumePillIfNeeded() {
      if (focusTagLabel) return;
      if (previousLastSeen && previousLastSeen.id && String(items[0]?.id) !== String(previousLastSeen.id)) {
        const label = previousLastSeen.title || previousLastSeen.id;
        resumeBtn.textContent = `Lanjut dari: ${label.slice(0, 28)}${label.length > 28 ? "…" : ""} ⤵`;
        resumePill.classList.remove("hidden");
      }
    }

    async function pullRemoteLastSeen() {
      if (focusTagLabel) return;
      const resp = await extSendMessage({ type: "tg_sync_get", host: location.hostname });
      if (!resp || !resp.ok) {
        if (resp && resp.error && resp.error !== "not_configured") {
          console.warn("[ScrollFp] tg_sync_get gagal:", resp.error);
        }
        return;
      }
      if (resp.messageId) tgSyncMsgId = resp.messageId;
      const st = resp.state;
      if (!st || !st.id) return;
      const baseHost = location.hostname.replace(/^www\./i, "");
      if (st.host && st.host.replace(/^www\./i, "") !== baseHost) return;
      const localTs = (previousLastSeen && Number(previousLastSeen.savedAt)) || 0;
      if (!previousLastSeen || Number(st.savedAt) > localTs) {
        previousLastSeen = { id: st.id, title: st.title || st.id, savedAt: Number(st.savedAt || Date.now()) };
        saveLastSeen(previousLastSeen);
        // Tandai card bila sudah ada di DOM.
        feed.querySelectorAll(".tag-last-seen").forEach((el) => el.remove());
        const idx = items.findIndex((it) => String(it.id) === String(st.id));
        if (idx >= 0) {
          const tagsEl = getCard(idx)?.querySelector(".tags");
          if (tagsEl) {
            const lsTag = document.createElement("span");
            lsTag.className = "tag tag-last-seen";
            lsTag.textContent = "TERAKHIR DILIHAT";
            tagsEl.appendChild(lsTag);
          }
        }
        showResumePillIfNeeded();
      }
    }

    function pushRemoteLastSeen(item, immediate = false) {
      if (focusTagLabel || !item || !item.id) return;
      const doSend = () => {
        tgSyncTimer = null;
        void extSendMessage({
          type: "tg_sync_set",
          host: location.hostname.replace(/^www\./i, ""),
          id: String(item.id),
          title: String(item.title || item.id).slice(0, 80),
          detail_url: String(item.detail_url || `https://${location.hostname}/post/${item.id}/`),
          media_kind: item.media_kind || "video",
          savedAt: Date.now(),
          messageId: tgSyncMsgId,
        }).then((resp) => {
          if (resp && resp.ok) {
            if (resp.messageId) tgSyncMsgId = resp.messageId;
            console.log("[ScrollFp] sync lastSeen OK:", resp.mode, item.id);
          } else if (resp && resp.error && resp.error !== "not_configured") {
            console.warn("[ScrollFp] sync lastSeen gagal:", resp.error);
            if (!immediate && document.getElementById(HOST_ID)) {
              showToast(`Sync terakhir dilihat gagal: ${resp.error}`, "err");
            }
          }
        });
      };
      if (tgSyncTimer) clearTimeout(tgSyncTimer);
      if (immediate) doSend();
      else tgSyncTimer = setTimeout(doSend, 5000);
    }

    async function openTagFocusFeed(tagObj) {
      if (!tagObj || !tagObj.url) return;
      if (!isSameOriginUrl(tagObj.url)) {
        window.open(tagObj.url, "_blank", "noopener,noreferrer");
        return;
      }
      showToast(`Membuka fokus: ${tagObj.label}...`, "info");
      try {
        const resp = await fetch(tagObj.url, { credentials: "include" });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const html = await resp.text();
        const doc = new DOMParser().parseFromString(html, "text/html");
        const parsed = parsePostCardsFromDoc(doc, resp.url || tagObj.url);
        if (parsed.length === 0) {
          showToast(`Tidak ada postingan ditemukan untuk tag ${tagObj.label}`, "local");
          return;
        }
        const snap = {
          ...initialData,
          items: items.map((it) => ({ ...it })),
          current_page: currentPage,
          next_page_url: nextPageUrl,
          page_path_template: pagePathTemplate,
          restoreIndex: activeIndex,
        };
        const nextUrl = detectNextPageInDoc(doc, resp.url || tagObj.url, new Set([normalizePageUrl(resp.url || tagObj.url)]));
        const tpl = detectPageTemplateInDoc(doc, resp.url || tagObj.url, nextUrl);
        window.__scrollFpOpenViewer({
          source_url: resp.url || tagObj.url,
          page_title: tagObj.label,
          current_page: detectCurrentPage(resp.url || tagObj.url),
          next_page_url: nextUrl,
          page_path_template: tpl,
          items: parsed,
          focusTagLabel: tagObj.label,
          parentSnapshot: snap,
        });
      } catch (err) {
        showToast(`Gagal membuka tag ${tagObj.label}: ${err && err.message ? err.message : err}`, "err");
      }
    }

    function renderOverviewGrid() {
      gridTitleEl.textContent = `Overview (${items.length} item)${focusTagLabel ? ` · ${focusTagLabel}` : ""}`;
      gridBodyEl.textContent = "";
      items.forEach((it, idx) => {
        const tile = document.createElement("button");
        tile.type = "button";
        tile.className = `ov-tile${idx === activeIndex ? " is-active" : ""}`;
        if (it.thumbnail_url) {
          const im = document.createElement("img");
          im.src = it.thumbnail_url;
          im.loading = "lazy";
          im.decoding = "async";
          im.alt = it.title || "";
          tile.appendChild(im);
        }
        const idxEl = document.createElement("span");
        idxEl.className = "ov-tile-idx";
        idxEl.textContent = `#${idx + 1}`;
        const kindEl = document.createElement("span");
        if (lockedReasons.has(it.id)) {
          kindEl.className = "ov-tile-kind is-locked";
          kindEl.textContent = "LOCK";
        } else if (it.media_kind === "gallery") {
          kindEl.className = "ov-tile-kind is-gal";
          kindEl.textContent = `${it.media_count || it.image_urls.length || 1}F`;
        } else {
          kindEl.className = "ov-tile-kind";
          kindEl.textContent = "VID";
        }
        tile.append(idxEl, kindEl);
        tile.addEventListener("click", () => {
          gridOverlay.classList.add("hidden");
          scrollToCard(idx);
        });
        gridBodyEl.appendChild(tile);
      });
    }

    function updateHud() {
      const hostLabel = focusTagLabel
        ? `#${focusTagLabel}`
        : location.hostname.replace(/^www\./i, "");
      const isNarrow = window.innerWidth <= 640;
      const modeSuffix = isLoadingPage
        ? ` · +Hal ${currentPage + 1}`
        : reachedEnd
          ? " · akhir"
          : " · ∞";
      badgeEl.textContent = isNarrow
        ? `${focusTagLabel ? `#${focusTagLabel}` : `Hal ${currentPage}`} · ${items.length}${modeSuffix}`
        : `${hostLabel} · Hal ${currentPage} · ${items.length} item${modeSuffix}`;
      badgeEl.title = `${hostLabel} · Halaman ${currentPage} · ${items.length} item`;
      const showRetry = Boolean(pageLoadError && !isLoadingPage);
      retryPageBtn.classList.toggle("hidden", !showRetry);
      if (showRetry) {
        retryPageBtn.innerHTML = `${ICONS.refresh}<span class="hud-btn-label">Hal ${currentPage + 1}</span>`;
      }
      aspectBtn.innerHTML = `${aspectMode === "fit" ? ICONS.fit : ICONS.fill}<span class="hud-btn-label">${aspectMode === "fit" ? "Fit" : "Fill"}</span>`;
      muteBtn.innerHTML = `${isMuted ? ICONS.volOff : ICONS.volOn}<span class="hud-btn-label">${isMuted ? "Mute" : "ON"}</span>`;
      updateSentinelUI();
    }

    function isResolved(item) {
      return item.media_kind === "gallery" ? item.image_urls.length > 0 : Boolean(item.video_url);
    }

    function getCard(idx) {
      return feed.querySelector(`.card[data-index="${idx}"]`);
    }

    function syncKindTag(card, item) {
      if (!card || !item) return;
      const kt = card.querySelector(".js-kind-tag");
      if (!kt) return;
      if (lockedReasons.has(item.id)) {
        kt.className = "tag js-kind-tag tag-locked";
        kt.textContent = "TERKUNCI";
      } else if (failedErrors.has(item.id)) {
        kt.className = "tag js-kind-tag tag-err";
        kt.textContent = "GAGAL";
      } else if (item.media_kind === "gallery") {
        if (item.image_urls.length === 0 && resolvePromises.has(item.id)) {
          kt.className = "tag js-kind-tag tag-loading";
          kt.textContent = "MEMUAT";
        } else {
          kt.className = "tag js-kind-tag tag-gallery";
          const got = item.image_urls.length;
          const total = item.media_count || got || 1;
          kt.textContent = got > 0 && got < total ? `${got}/${total} FOTO` : `${total} FOTO`;
        }
      } else if (item.video_url) {
        const isHls = /\.m3u8/i.test(item.video_url);
        kt.className = `tag js-kind-tag ${isHls ? "tag-hls" : "tag-mp4"}`;
        kt.textContent = isHls ? "HLS" : "VIDEO";
      } else if (resolvePromises.has(item.id)) {
        kt.className = "tag js-kind-tag tag-loading";
        kt.textContent = "MEMUAT";
      } else {
        kt.className = "tag js-kind-tag tag-lazy";
        kt.textContent = "LAZY";
      }
    }

    function formatLikeCount(num) {
      if (num === null || num === undefined || !Number.isFinite(num)) return "";
      if (num >= 1000000) return `${(num / 1000000).toFixed(1).replace(/\.0$/, "")}M`;
      if (num >= 1000) return `${(num / 1000).toFixed(1).replace(/\.0$/, "")}K`;
      return String(num);
    }

    function getLikeState(itemId) {
      const info = likeInfoById.get(itemId);
      const local = localLikes[itemId];
      const liveBtn = findLiveDomLikeButton(itemId);
      const remoteLiked = Boolean(info && info.liked) || Boolean(liveBtn && detectLikedStateFromEl(liveBtn));
      const liked = remoteLiked || Boolean(local);
      const isRemote = remoteLiked || local === "r";
      const count = info && info.count !== null && info.count !== undefined
        ? info.count
        : liveBtn
          ? extractCountNearEl(liveBtn)
          : null;
      return { liked, isRemote, count, info, liveBtn };
    }

    function syncLikeUI(card, itemId) {
      if (!card) return;
      const btn = card.querySelector(".js-like-btn");
      const countEl = card.querySelector(".js-like-count");
      if (!btn) return;
      const state = getLikeState(itemId);
      btn.disabled = likeInFlight.has(itemId);
      btn.classList.toggle("is-liked-remote", state.liked && state.isRemote);
      btn.classList.toggle("is-liked-local", state.liked && !state.isRemote);
      if (!btn.querySelector("svg")) btn.innerHTML = ICONS.heart;
      btn.title = state.liked
        ? state.isRemote
          ? "Disukai di web — klik/tekan L untuk batal"
          : "Disimpan lokal — klik/tekan L untuk hapus"
        : "Sukai postingan ini (L)";
      if (countEl) {
        countEl.textContent = formatLikeCount(state.count);
      }
    }

    function createLikeControl(item, idx) {
      const wrap = document.createElement("div");
      wrap.className = "like-wrap";
      const likeBtn = document.createElement("button");
      likeBtn.className = "ctrl-btn ctrl-btn-like js-like-btn";
      likeBtn.type = "button";
      likeBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        void toggleLike(idx);
      });
      const countEl = document.createElement("span");
      countEl.className = "like-count js-like-count";
      wrap.append(likeBtn, countEl);
      return wrap;
    }

    function renderPostTags(card, item) {
      if (!card || !item) return;
      const box = card.querySelector(".js-post-tags");
      if (!box) return;
      const list = Array.isArray(item.tags) ? item.tags : [];
      box.textContent = "";
      if (list.length === 0) {
        box.classList.add("hidden");
        return;
      }
      box.classList.remove("hidden");
      list.forEach((t) => {
        if (!t || !t.label) return;
        const el = t.url ? document.createElement("a") : document.createElement("span");
        el.className = `post-tag${t.isAuthor ? " post-tag-author" : ""}`;
        el.textContent = t.label;
        if (t.url) {
          el.href = t.url;
          el.title = `Fokus tag: ${t.label}`;
          el.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            void openTagFocusFeed(t);
          });
        }
        box.appendChild(el);
      });
    }

    function refreshIndexTags() {
      feed.querySelectorAll(".card").forEach((c) => {
        const idx = Number(c.dataset.index);
        const tag = c.querySelector(".js-idx");
        if (tag) tag.textContent = `#${idx + 1}/${items.length}`;
      });
      updateHud();
    }

    function showHeartBurst(card, clientX, clientY) {
      if (!card) return;
      const rect = card.getBoundingClientRect();
      const x = Number.isFinite(clientX) ? clientX - rect.left : rect.width / 2;
      const y = Number.isFinite(clientY) ? clientY - rect.top : rect.height / 2;
      const el = document.createElement("div");
      el.className = "heart-burst";
      el.textContent = "♥";
      el.style.left = `${x}px`;
      el.style.top = `${y}px`;
      card.appendChild(el);
      setTimeout(() => el.remove(), 700);
    }

    function isInteractiveTarget(target) {
      if (!target || !target.closest) return false;
      return Boolean(
        target.closest("button, a, .side-ctrls, .gallery-nav, .gallery-strip, .status-pill, .hud-top, .likes-drawer, .video-progress-wrap"),
      );
    }

    function showTapIndicator(card, iconSvg) {
      if (!card) return;
      card.querySelector(".tap-indicator")?.remove();
      const el = document.createElement("div");
      el.className = "tap-indicator";
      el.innerHTML = iconSvg;
      card.appendChild(el);
      setTimeout(() => el.remove(), 540);
    }

    function formatClock(secs) {
      if (!Number.isFinite(secs) || secs < 0) return "0:00";
      const s = Math.floor(secs);
      const m = Math.floor(s / 60);
      const r = s % 60;
      return `${m}:${String(r).padStart(2, "0")}`;
    }

    function triggerDoubleTapLike(card, idx, clientX, clientY) {
      const item = items[idx];
      if (!item) return;
      showHeartBurst(card, clientX, clientY);
      const st = getLikeState(item.id);
      // Double-tap/click hanya untuk LIKE (tidak membatalkan like bila sudah di-like).
      if (!st.liked && !likeInFlight.has(item.id)) {
        void toggleLike(idx);
      }
    }

    function attachDoubleTapLike(card, idx, onSingleTap = null) {
      let clickTimer = null;
      let lastTouchHandledAt = 0;

      card.addEventListener("click", (e) => {
        if (isInteractiveTarget(e.target)) return;
        // Abaikan synthetic click segera sesudah touchend di HP agar tidak dobel.
        if (Date.now() - lastTouchHandledAt < 500) return;
        if (typeof onSingleTap === "function") {
          if (clickTimer) {
            clearTimeout(clickTimer);
            clickTimer = null;
            return;
          }
          clickTimer = setTimeout(() => {
            clickTimer = null;
            onSingleTap();
          }, 240);
        }
      });

      card.addEventListener("dblclick", (e) => {
        if (isInteractiveTarget(e.target)) return;
        if (clickTimer) {
          clearTimeout(clickTimer);
          clickTimer = null;
        }
        e.preventDefault();
        e.stopPropagation();
        triggerDoubleTapLike(card, idx, e.clientX, e.clientY);
      });

      let lastTapTime = 0;
      let lastTapX = 0;
      let lastTapY = 0;
      let startX = 0;
      let startY = 0;
      let singleTapTimer = null;
      card.addEventListener("touchstart", (e) => {
        if (e.touches.length !== 1) return;
        startX = e.touches[0].clientX;
        startY = e.touches[0].clientY;
      }, { passive: true });
      card.addEventListener("touchend", (e) => {
        if (!e.changedTouches.length || isInteractiveTarget(e.target)) return;
        const touch = e.changedTouches[0];
        const moveDist = Math.hypot(touch.clientX - startX, touch.clientY - startY);
        // Abaikan jika ini adalah swipe/scroll, bukan tap.
        if (moveDist > 22) {
          lastTapTime = 0;
          if (singleTapTimer) {
            clearTimeout(singleTapTimer);
            singleTapTimer = null;
          }
          return;
        }
        lastTouchHandledAt = Date.now();
        const now = Date.now();
        const gap = now - lastTapTime;
        const tapDist = Math.hypot(touch.clientX - lastTapX, touch.clientY - lastTapY);
        if (gap > 40 && gap < 300 && tapDist < 48) {
          lastTapTime = 0;
          if (singleTapTimer) {
            clearTimeout(singleTapTimer);
            singleTapTimer = null;
          }
          triggerDoubleTapLike(card, idx, touch.clientX, touch.clientY);
        } else {
          lastTapTime = now;
          lastTapX = touch.clientX;
          lastTapY = touch.clientY;
          if (typeof onSingleTap === "function") {
            if (singleTapTimer) clearTimeout(singleTapTimer);
            singleTapTimer = setTimeout(() => {
              singleTapTimer = null;
              lastTapTime = 0;
              onSingleTap();
            }, 260);
          }
        }
      }, { passive: true });
    }

    function renderGallerySlide(card, item, slideIdx) {
      const imgs = (item.image_urls.length > 0 ? item.image_urls : [item.thumbnail_url]).filter(Boolean);
      if (!imgs.length) return;
      const clamped = ((slideIdx % imgs.length) + imgs.length) % imgs.length;
      gallerySlideById.set(item.id, clamped);

      const track = card.querySelector(".gallery-track");
      if (track) {
        const sig = imgs.join("|");
        if (track.dataset.sig !== sig) {
          track.dataset.sig = sig;
          track.textContent = "";
          imgs.forEach((src, i) => {
            const slide = document.createElement("div");
            slide.className = "gallery-slide";
            const im = document.createElement("img");
            im.className = "gallery-img";
            im.src = src;
            im.alt = `${item.title || "Foto"} (${i + 1})`;
            im.decoding = "async";
            im.loading = Math.abs(i - clamped) <= 1 ? "eager" : "lazy";
            im.draggable = false;
            slide.appendChild(im);
            track.appendChild(slide);
          });
        } else {
          // Preload slide tetangga agar transisi terasa mulus tanpa kedip.
          const slideImgs = track.querySelectorAll(".gallery-img");
          [clamped - 1, clamped, clamped + 1].forEach((n) => {
            const target = slideImgs[n];
            if (target) target.loading = "eager";
          });
        }
        track.classList.remove("is-dragging");
        track.style.transform = `translate3d(-${clamped * 100}%, 0, 0)`;
      }

      const counter = card.querySelector(".gallery-counter");
      const total = item.image_urls.length > 0 ? imgs.length : item.media_count || imgs.length;
      if (counter) counter.textContent = `${clamped + 1} / ${total}`;

      const strip = card.querySelector(".gallery-strip");
      if (strip) {
        const sig = imgs.join("|");
        if (strip.dataset.sig !== sig) {
          strip.dataset.sig = sig;
          strip.textContent = "";
          imgs.forEach((src, i) => {
            const t = document.createElement("img");
            t.className = `g-thumb${i === clamped ? " is-current" : ""}`;
            t.src = src;
            t.alt = `Foto ${i + 1}`;
            t.loading = "lazy";
            t.decoding = "async";
            t.addEventListener("click", (e) => {
              e.stopPropagation();
              renderGallerySlide(card, item, i);
            });
            strip.appendChild(t);
          });
        } else {
          strip.querySelectorAll(".g-thumb").forEach((t, i) => {
            t.classList.toggle("is-current", i === clamped);
          });
        }
        const activeThumb = strip.children[clamped];
        if (activeThumb) {
          const left = activeThumb.offsetLeft - strip.clientWidth / 2 + activeThumb.clientWidth / 2;
          strip.scrollTo({ left: Math.max(0, left), behavior: "smooth" });
        }
      }
    }

    function stepGallery(delta) {
      const item = items[activeIndex];
      if (!item || item.media_kind !== "gallery") return;
      const card = getCard(activeIndex);
      if (!card) return;
      const cur = gallerySlideById.get(item.id) || 0;
      renderGallerySlide(card, item, cur + delta);
    }

    function buildCard(item, idx) {
      const card = document.createElement("section");
      const isGal = item.media_kind === "gallery";
      card.className = `card ${isGal ? "kind-gallery" : "kind-video"}`;
      card.dataset.index = String(idx);
      card.dataset.itemId = item.id;

      const meta = document.createElement("div");
      meta.className = "meta";

      const tags = document.createElement("div");
      tags.className = "tags";
      const idxTag = document.createElement("span");
      idxTag.className = "tag js-idx";
      idxTag.textContent = `#${idx + 1}/${items.length}`;
      const kindTag = document.createElement("span");
      kindTag.className = "tag js-kind-tag";
      tags.append(idxTag, kindTag);
      if (previousLastSeen && String(previousLastSeen.id) === String(item.id)) {
        const lsTag = document.createElement("span");
        lsTag.className = "tag tag-last-seen";
        lsTag.textContent = "TERAKHIR DILIHAT";
        tags.appendChild(lsTag);
      }

      const postTagsEl = document.createElement("div");
      postTagsEl.className = "post-tags js-post-tags";

      const titleEl = document.createElement("h2");
      titleEl.className = "title";
      titleEl.textContent = item.title || item.id;

      const subEl = document.createElement("div");
      subEl.className = "sub";
      subEl.textContent = isGal ? "Geser ←/→ atau klik thumbnail · " : `ID: ${item.id} · `;
      if (item.detail_url) {
        const a = document.createElement("a");
        a.href = item.detail_url;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        a.innerHTML = `Buka asli ${ICONS.ext}`;
        a.addEventListener("click", (e) => e.stopPropagation());
        subEl.appendChild(a);
      }
      meta.append(tags, postTagsEl, titleEl, subEl);
      renderPostTags(card, item);

      const overlay = document.createElement("div");
      overlay.className = "overlay";
      overlay.appendChild(meta);

      if (isGal) {
        const stage = document.createElement("div");
        stage.className = "gallery-stage";
        const track = document.createElement("div");
        track.className = "gallery-track";
        stage.appendChild(track);

        const counter = document.createElement("div");
        counter.className = "gallery-counter";
        const prevBtn = document.createElement("button");
        prevBtn.className = "gallery-nav gallery-prev";
        prevBtn.type = "button";
        prevBtn.textContent = "‹";
        prevBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          stepGallery(-1);
        });
        const nextBtn = document.createElement("button");
        nextBtn.className = "gallery-nav gallery-next";
        nextBtn.type = "button";
        nextBtn.textContent = "›";
        nextBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          stepGallery(1);
        });
        const strip = document.createElement("div");
        strip.className = "gallery-strip";

        const side = document.createElement("div");
        side.className = "side-ctrls";
        side.appendChild(createLikeControl(item, idx));
        side.appendChild(createTelegramControl(idx));
        overlay.appendChild(side);

        // Gestur touch swipe kiri/kanan halus (mengikuti jari) untuk layar HP.
        let touchStartX = 0;
        let touchStartY = 0;
        let isHorizontalDrag = false;
        stage.addEventListener("touchstart", (e) => {
          if (e.touches.length !== 1) return;
          touchStartX = e.touches[0].clientX;
          touchStartY = e.touches[0].clientY;
          isHorizontalDrag = false;
        }, { passive: true });
        stage.addEventListener("touchmove", (e) => {
          if (e.touches.length !== 1) return;
          const dx = e.touches[0].clientX - touchStartX;
          const dy = e.touches[0].clientY - touchStartY;
          if (!isHorizontalDrag && Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy) * 1.2) {
            isHorizontalDrag = true;
            track.classList.add("is-dragging");
          }
          if (isHorizontalDrag) {
            const cur = gallerySlideById.get(item.id) || 0;
            const width = stage.clientWidth || window.innerWidth || 1;
            const pct = (dx / width) * 100;
            track.style.transform = `translate3d(${-(cur * 100) + pct}%, 0, 0)`;
          }
        }, { passive: true });
        stage.addEventListener("touchend", (e) => {
          if (!e.changedTouches.length) return;
          const dx = e.changedTouches[0].clientX - touchStartX;
          const dy = e.changedTouches[0].clientY - touchStartY;
          track.classList.remove("is-dragging");
          if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.3) {
            stepGallery(dx < 0 ? 1 : -1);
          } else if (isHorizontalDrag) {
            const cur = gallerySlideById.get(item.id) || 0;
            track.style.transform = `translate3d(-${cur * 100}%, 0, 0)`;
          }
          isHorizontalDrag = false;
        }, { passive: true });

        card.append(stage, counter, prevBtn, nextBtn, strip, overlay);
        syncKindTag(card, item);
        syncLikeUI(card, item.id);
        renderGallerySlide(card, item, gallerySlideById.get(item.id) || 0);
        attachDoubleTapLike(card, idx);
      } else {
        const thumb = document.createElement("img");
        thumb.className = "thumb";
        thumb.src = item.thumbnail_url || "";
        thumb.alt = item.title || "";
        thumb.loading = idx <= 2 ? "eager" : "lazy";
        thumb.decoding = "async";

        const video = document.createElement("video");
        video.className = "media-video";
        video.controls = false;
        video.loop = true;
        video.playsInline = true;
        video.muted = isMuted;
        video.preload = "none";

        const hitArea = document.createElement("div");
        hitArea.className = "video-hitarea";

        const progWrap = document.createElement("div");
        progWrap.className = "video-progress-wrap";
        const progTrack = document.createElement("div");
        progTrack.className = "video-progress-track";
        const progFill = document.createElement("div");
        progFill.className = "video-progress-fill";
        progTrack.appendChild(progFill);
        const timeEl = document.createElement("span");
        timeEl.className = "video-time";
        timeEl.textContent = "0:00 / 0:00";
        progWrap.append(progTrack, timeEl);

        const updateProgress = () => {
          const dur = video.duration || 0;
          const cur = video.currentTime || 0;
          const pct = dur > 0 ? Math.max(0, Math.min(100, (cur / dur) * 100)) : 0;
          progFill.style.width = `${pct}%`;
          timeEl.textContent = `${formatClock(cur)} / ${formatClock(dur)}`;
        };

        let scrubbing = false;
        const seekFromClientX = (clientX) => {
          const dur = video.duration || 0;
          if (!dur) return;
          const rect = progTrack.getBoundingClientRect();
          if (rect.width <= 0) return;
          const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
          video.currentTime = ratio * dur;
          updateProgress();
        };
        progWrap.addEventListener("pointerdown", (e) => {
          e.stopPropagation();
          scrubbing = true;
          progWrap.classList.add("is-scrubbing");
          progWrap.setPointerCapture?.(e.pointerId);
          seekFromClientX(e.clientX);
        });
        progWrap.addEventListener("pointermove", (e) => {
          if (!scrubbing) return;
          e.stopPropagation();
          seekFromClientX(e.clientX);
        });
        const stopScrub = (e) => {
          if (!scrubbing) return;
          e.stopPropagation();
          scrubbing = false;
          progWrap.classList.remove("is-scrubbing");
        };
        progWrap.addEventListener("pointerup", stopScrub);
        progWrap.addEventListener("pointercancel", stopScrub);

        const syncPauseBtnIcon = () => {
          const pBtn = card.querySelector(".js-pause-btn");
          if (pBtn) pBtn.innerHTML = video.paused ? ICONS.play : ICONS.pause;
        };

        video.addEventListener("loadeddata", () => {
          card.classList.add("is-video-ready");
          card.querySelector(".status-pill")?.remove();
          updateProgress();
          syncPauseBtnIcon();
        });
        video.addEventListener("loadedmetadata", updateProgress);
        video.addEventListener("timeupdate", updateProgress);
        video.addEventListener("play", syncPauseBtnIcon);
        video.addEventListener("pause", syncPauseBtnIcon);
        video.addEventListener("error", () => {
          if (!video.getAttribute("src")) return;
          const isHls = /\.m3u8/i.test(video.getAttribute("src") || "");
          setStatusPill(
            card,
            isHls
              ? "Format HLS (.m3u8) tidak didukung native browser · Klik coba lagi"
              : "Video gagal diputar di browser · Klik coba lagi",
            true,
            () => {
              const cur = items[idx];
              if (cur && cur.video_url) {
                video.removeAttribute("src");
                video.load();
                video.setAttribute("src", cur.video_url);
                video.play().catch(() => {});
              } else {
                failedErrors.delete(item.id);
                void ensureResolved(idx, true);
              }
            },
          );
        });

        const side = document.createElement("div");
        side.className = "side-ctrls";
        side.appendChild(createLikeControl(item, idx));
        side.appendChild(createTelegramControl(idx));
        const pauseBtn = document.createElement("button");
        pauseBtn.className = "ctrl-btn js-pause-btn";
        pauseBtn.type = "button";
        pauseBtn.innerHTML = ICONS.pause;
        pauseBtn.title = "Play / Pause (Space)";
        pauseBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          toggleActivePause();
        });
        side.appendChild(pauseBtn);
        overlay.appendChild(side);

        card.append(video, thumb, hitArea, progWrap, overlay);
        syncKindTag(card, item);
        syncLikeUI(card, item.id);
        attachDoubleTapLike(card, idx, () => {
          if (!video.getAttribute("src")) return;
          if (video.paused) {
            video.play().catch(() => {});
            showTapIndicator(card, ICONS.play);
          } else {
            video.pause();
            showTapIndicator(card, ICONS.pause);
          }
        });
      }

      return card;
    }

    function setStatusPill(card, text, isErr = false, onClick = null) {
      let pill = card.querySelector(".status-pill");
      if (!pill) {
        pill = document.createElement("div");
        pill.className = "status-pill";
        card.appendChild(pill);
      }
      pill.textContent = text;
      pill.classList.toggle("is-err", isErr);
      pill.classList.toggle("is-clickable", typeof onClick === "function");
      pill.onclick = typeof onClick === "function"
        ? (e) => {
            e.stopPropagation();
            onClick();
          }
        : null;
    }

    async function ensureResolved(idx, forceRetry = false) {
      const item = items[idx];
      if (!item || !item.detail_url) return item;
      if (forceRetry) {
        failedErrors.delete(item.id);
      }
      if (isResolved(item) || failedErrors.has(item.id) || lockedReasons.has(item.id)) return item;
      if (resolvePromises.has(item.id)) return resolvePromises.get(item.id);

      const p = (async () => {
        const preCard = getCard(idx);
        if (preCard) syncKindTag(preCard, item);
        try {
          const resp = await fetch(item.detail_url, { credentials: "include" });
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          const html = await resp.text();
          const doc = new DOMParser().parseFromString(html, "text/html");
          const resolved = resolveDetailFromDoc(doc, html, item.detail_url, item);
          if (!resolved) throw new Error("Media tidak ditemukan di halaman detail");
          if (resolved._locked) {
            if (Array.isArray(resolved._tags) && resolved._tags.length > 0) {
              item.tags = mergeTags(item.tags, resolved._tags);
            }
            if (resolved._title) item.title = resolved._title;
            lockedReasons.set(item.id, resolved._reason || "Konten eksklusif / terkunci");
            const lockCard = getCard(idx);
            if (lockCard) {
              const tEl = lockCard.querySelector(".title");
              if (tEl && item.title) tEl.textContent = item.title;
              renderPostTags(lockCard, item);
              syncKindTag(lockCard, item);
              if (idx === activeIndex) {
                setStatusPill(lockCard, `🔒 ${lockedReasons.get(item.id)}`, false);
              }
            }
            return item;
          }

          if (resolved._likeInfo) {
            likeInfoById.set(item.id, resolved._likeInfo);
            delete resolved._likeInfo;
          }

          const prevKind = item.media_kind;
          items[idx] = resolved;
          failedErrors.delete(item.id);

          const oldCard = getCard(idx);
          if (oldCard) {
            if (prevKind !== resolved.media_kind) {
              const rep = buildCard(resolved, idx);
              oldCard.replaceWith(rep);
              observer.observe(rep);
            } else if (resolved.media_kind === "gallery") {
              const tEl = oldCard.querySelector(".title");
              if (tEl && resolved.title) tEl.textContent = resolved.title;
              renderGallerySlide(oldCard, resolved, gallerySlideById.get(resolved.id) || 0);
              syncKindTag(oldCard, resolved);
              syncLikeUI(oldCard, resolved.id);
              renderPostTags(oldCard, resolved);
            } else {
              const tEl = oldCard.querySelector(".title");
              if (tEl && resolved.title) tEl.textContent = resolved.title;
              syncKindTag(oldCard, resolved);
              syncLikeUI(oldCard, resolved.id);
              renderPostTags(oldCard, resolved);
            }
          }
          if (idx === activeIndex) {
            syncCardPlayback(idx);
          }
          return resolved;
        } catch (err) {
          const reason = err && err.message ? err.message : String(err);
          failedErrors.set(item.id, reason);
          const card = getCard(idx);
          if (card) {
            syncKindTag(card, item);
            if (idx === activeIndex) {
              setStatusPill(card, `Gagal memuat: ${reason} · Klik coba lagi`, true, () => {
                setStatusPill(card, "Memuat ulang detail...");
                void ensureResolved(idx, true);
              });
            }
          }
          return item;
        } finally {
          resolvePromises.delete(item.id);
          const curCard = getCard(idx);
          if (curCard) syncKindTag(curCard, items[idx]);
        }
      })();

      resolvePromises.set(item.id, p);
      return p;
    }

    async function toggleLike(idx) {
      const item = items[idx];
      if (!item || likeInFlight.has(item.id)) return;
      const card = getCard(idx);
      likeInFlight.add(item.id);
      syncLikeUI(card, item.id);

      try {
        const currentLocal = localLikes[item.id];
        const liveBtn = findLiveDomLikeButton(item.id);

        // 1. Jika ada tombol like asli di DOM halaman daftar (di belakang overlay), klik langsung!
        if (liveBtn) {
          const beforeLiked = detectLikedStateFromEl(liveBtn);
          liveBtn.click();
          await new Promise((r) => setTimeout(r, 180));
          const nowLiked = !beforeLiked;
          if (nowLiked) {
            localLikes[item.id] = "r";
            showToast("Disukai di web ♥", "ok");
            void maybeAutoSendTelegramOnLike(idx, "like_remote");
          } else {
            delete localLikes[item.id];
            showToast("Like dibatalkan di web", "info");
          }
          saveLocalLikes();
          return;
        }

        // 2. Cek template endpoint like (rekaman otomatis atau preset bawaan domain)
        const tpl = await refreshLearnedTemplate();
        if (tpl && tpl.urlTemplate && isSameOriginUrl(tpl.urlTemplate.replace(/\{id\}/g, String(item.id)))) {
          const infoObj = likeInfoById.get(item.id) || {
            mode: tpl.builtin ? "builtin" : "learned",
            liked: currentLocal === "r",
            count: null,
          };
          const currentlyLiked = Boolean(infoObj.liked || currentLocal === "r");
          const wantLiked = !currentlyLiked;
          const url = tpl.urlTemplate.replace(/\{id\}/g, String(item.id));
          const headers = { ...(tpl.headers || {}), Accept: "application/json, text/html;q=0.9, */*;q=0.8" };
          if (tpl.csrfHeaderName) {
            const freshCsrf = (infoObj && infoObj.csrfToken) || extractCsrfToken(document);
            if (freshCsrf) headers[tpl.csrfHeaderName] = freshCsrf;
          }
          let body;
          if (tpl.method !== "GET" && tpl.bodyType !== "none") {
            if (tpl.bodyType === "form" && tpl.bodyTemplate && typeof tpl.bodyTemplate === "object") {
              const fd = new URLSearchParams();
              const resolvedBody = applyPlaceholder(tpl.bodyTemplate, item.id);
              Object.entries(resolvedBody).forEach(([k, v]) => {
                const finalVal = k.toLowerCase() === "action" ? resolveToggleAction(v, wantLiked) : v;
                fd.append(k, String(finalVal ?? ""));
              });
              headers["Content-Type"] = "application/x-www-form-urlencoded; charset=UTF-8";
              body = fd.toString();
            } else if (tpl.bodyType === "json" && tpl.bodyTemplate !== null) {
              const resolvedBody = applyPlaceholder(tpl.bodyTemplate, item.id);
              if (resolvedBody && typeof resolvedBody === "object" && "action" in resolvedBody) {
                resolvedBody.action = resolveToggleAction(resolvedBody.action, wantLiked);
              }
              headers["Content-Type"] = "application/json";
              body = JSON.stringify(resolvedBody);
            } else if (tpl.bodyType === "raw" && typeof tpl.bodyTemplate === "string") {
              if (tpl.contentType) headers["Content-Type"] = tpl.contentType;
              body = applyPlaceholder(tpl.bodyTemplate, item.id);
            }
          }

          const resp = await fetch(url, {
            method: tpl.method || "POST",
            credentials: "include",
            headers,
            body,
          });
          if (resp.status === 401 || resp.status === 403 || /\/(?:login|signin|sign-in|auth)\b/i.test(resp.url || "")) {
            showToast("Login dulu di web untuk like", "err");
            return;
          }
          if (!resp.ok) {
            throw new Error(`HTTP ${resp.status}`);
          }

          const ct = (resp.headers.get("content-type") || "").toLowerCase();
          const rawText = await resp.text().catch(() => "");
          console.log("[ScrollFp] like replay:", { url, method: tpl.method, wantLiked, status: resp.status, ct, body: rawText.slice(0, 300) });

          if (ct.includes("text/html") && isFullHtmlPage(rawText)) {
            showToast("Endpoint like salah (mengembalikan halaman HTML)", "err");
            return;
          }

          let nextLiked = wantLiked;
          let nextCount = infoObj.count;
          if (ct.includes("application/json") || rawText.trim().startsWith("{")) {
            let data = null;
            try {
              data = JSON.parse(rawText);
            } catch {
              data = null;
            }
            if (data && (data.ok === false || data.success === false || data.error)) {
              const msg = String(data.error || data.message || "Gagal memproses like");
              showToast(/login|auth|guest|sign in/i.test(msg) ? "Login dulu di web untuk like" : msg, "err");
              return;
            }
            if (data) {
              if (typeof data.liked === "boolean") nextLiked = data.liked;
              else if (typeof data.is_liked === "boolean") nextLiked = data.is_liked;
              else if (typeof data.favorited === "boolean") nextLiked = data.favorited;
              else if (typeof data.status === "string" && /unlik|remov|off|false/i.test(data.status)) nextLiked = false;
              else if (typeof data.status === "string" && /lik|add|fav|on|true/i.test(data.status)) nextLiked = true;
              const serverCount = data.likes ?? data.like_count ?? data.likes_count ?? data.count ?? data.favorites ?? data.favs ?? data.total;
              if (typeof serverCount === "number" && Number.isFinite(serverCount)) {
                nextCount = serverCount;
              } else if (nextCount !== null && nextCount !== undefined) {
                nextCount = Math.max(0, nextCount + (nextLiked ? 1 : -1));
              }
            }
          } else if (nextCount !== null && nextCount !== undefined) {
            nextCount = Math.max(0, nextCount + (nextLiked ? 1 : -1));
          }

          infoObj.liked = nextLiked;
          infoObj.count = nextCount;
          likeInfoById.set(item.id, infoObj);
          if (nextLiked) {
            localLikes[item.id] = "r";
            showToast("Disukai di web ♥", "ok");
            void maybeAutoSendTelegramOnLike(idx, "like_remote");
          } else {
            delete localLikes[item.id];
            showToast("Like dibatalkan di web", "info");
          }
          saveLocalLikes();
          return;
        }

        // 3. Pastikan metadata detail page (dan info like/CSRF) sudah diambil bila memungkinkan.
        let info = likeInfoById.get(item.id);
        let detailDoc = null;
        if ((!info || info.mode === "local") && item.detail_url) {
          if (resolvePromises.has(item.id)) {
            await resolvePromises.get(item.id);
            info = likeInfoById.get(item.id);
          }
          if (!info || info.mode === "local") {
            try {
              const resp = await fetch(item.detail_url, { credentials: "include" });
              if (resp.ok) {
                const html = await resp.text();
                detailDoc = new DOMParser().parseFromString(html, "text/html");
                info = extractLikeInfoFromDoc(detailDoc, html, item.detail_url, item.id);
                if (info.mode === "local") {
                  const extHit = await scanExternalScriptsForLikeEndpoint(
                    detailDoc,
                    item.detail_url,
                    item.id,
                    info.fnHint || null,
                  );
                  if (extHit) {
                    info = { ...info, ...extHit };
                  }
                }
                likeInfoById.set(item.id, info);
              }
            } catch {
              // fallback ke simpan lokal di bawah
            }
          }
        }

        // 4. Jika detail page / external JS punya endpoint/form like same-origin, kirim langsung via fetch + cookie!
        if (info && info.endpoint && info.mode !== "local") {
          const sendRequest = async (method) => {
            const headers = {
              "X-Requested-With": "XMLHttpRequest",
              Accept: "application/json, text/html;q=0.9, */*;q=0.8",
            };
            if (info.csrfToken) {
              headers["X-CSRF-TOKEN"] = info.csrfToken;
              headers["X-XSRF-TOKEN"] = info.csrfToken;
            }
            let url = info.endpoint;
            let body;
            if (method === "POST") {
              if (info.needsJson) {
                headers["Content-Type"] = "application/json";
                body = JSON.stringify(info.bodyParams || { id: item.id });
              } else {
                const fd = new URLSearchParams();
                Object.entries(info.bodyParams || {}).forEach(([k, v]) => fd.append(k, String(v)));
                if (!fd.has("id") && item.id) fd.append("id", String(item.id));
                headers["Content-Type"] = "application/x-www-form-urlencoded; charset=UTF-8";
                body = fd.toString();
              }
            }
            return fetch(url, { method, credentials: "include", headers, body });
          };

          let resp = await sendRequest(info.method || "POST");
          if (resp.status === 405) {
            resp = await sendRequest((info.method || "POST") === "POST" ? "GET" : "POST");
          }

          if (resp.status === 401 || resp.status === 403 || /\/(?:login|signin|sign-in|auth)\b/i.test(resp.url || "")) {
            showToast("Login dulu di web untuk like", "err");
            return;
          }
          if (!resp.ok) {
            throw new Error(`HTTP ${resp.status}`);
          }

          const ct = (resp.headers.get("content-type") || "").toLowerCase();
          const rawText = await resp.text().catch(() => "");
          console.log("[ScrollFp] like request:", { mode: info.mode, endpoint: info.endpoint, method: info.method, status: resp.status, ct, body: rawText.slice(0, 300) });

          // Jangan pernah anggap sukses palsu bila server mengembalikan halaman HTML penuh!
          if (ct.includes("text/html") && isFullHtmlPage(rawText)) {
            showToast("Endpoint terdeteksi mengembalikan HTML (bukan API like) — disimpan lokal", "local");
            localLikes[item.id] = "l";
            saveLocalLikes();
            return;
          }

          let nextLiked = !info.liked;
          let nextCount = info.count;
          if (ct.includes("application/json") || rawText.trim().startsWith("{")) {
            let data = null;
            try {
              data = JSON.parse(rawText);
            } catch {
              data = null;
            }
            if (data && (data.ok === false || data.success === false || data.error)) {
              const msg = String(data.error || data.message || "Gagal memproses like");
              showToast(/login|auth|guest|sign in/i.test(msg) ? "Login dulu di web untuk like" : msg, "err");
              return;
            }
            if (data) {
              if (typeof data.liked === "boolean") nextLiked = data.liked;
              else if (typeof data.is_liked === "boolean") nextLiked = data.is_liked;
              else if (typeof data.favorited === "boolean") nextLiked = data.favorited;
              else if (typeof data.status === "string" && /unlik|remov|off|false/i.test(data.status)) nextLiked = false;
              else if (typeof data.status === "string" && /lik|add|fav|on|true/i.test(data.status)) nextLiked = true;

              const serverCount = data.likes ?? data.like_count ?? data.likes_count ?? data.count ?? data.favorites ?? data.favs ?? data.total;
              if (typeof serverCount === "number" && Number.isFinite(serverCount)) {
                nextCount = serverCount;
              } else if (nextCount !== null && nextCount !== undefined) {
                nextCount = Math.max(0, nextCount + (nextLiked ? 1 : -1));
              }
            }
          } else if (nextCount !== null && nextCount !== undefined) {
            nextCount = Math.max(0, nextCount + (nextLiked ? 1 : -1));
          }

          info.liked = nextLiked;
          info.count = nextCount;
          likeInfoById.set(item.id, info);

          if (nextLiked) {
            localLikes[item.id] = "r";
            showToast("Disukai di web ♥", "ok");
            void maybeAutoSendTelegramOnLike(idx, "like_remote");
          } else {
            delete localLikes[item.id];
            showToast("Like dibatalkan di web", "info");
          }
          saveLocalLikes();
          return;
        }

        // 5. Fallback jujur: simpan sebagai like lokal + panduan 1-klik agar auto-rekam aktif.
        if (currentLocal) {
          delete localLikes[item.id];
          showToast("Like lokal dibatalkan", "info");
        } else {
          localLikes[item.id] = "l";
          showToast("Tersimpan lokal · Klik ♥ 1x di halaman post asli agar auto-like aktif", "local");
        }
        saveLocalLikes();
      } catch (err) {
        showToast(`Gagal like: ${err && err.message ? err.message : err}`, "err");
      } finally {
        likeInFlight.delete(item.id);
        syncLikeUI(getCard(idx), item.id);
      }
    }

    function syncCardPlayback(targetIdx) {
      feed.querySelectorAll(".card").forEach((card) => {
        const idx = Number(card.dataset.index);
        const item = items[idx];
        if (!item) return;
        const video = card.querySelector("video.media-video");
        const dist = Math.abs(idx - targetIdx);

        syncKindTag(card, item);

        // Tangani card GALERI: aktif resolve + Auto-Clean DOM saat jauh di luar layar (hemat RAM HP!).
        if (!video) {
          if (idx === targetIdx) {
            if (isResolved(item)) {
              card.querySelector(".status-pill")?.remove();
            } else if (lockedReasons.has(item.id)) {
              setStatusPill(card, `🔒 ${lockedReasons.get(item.id)}`, false);
            } else if (failedErrors.has(item.id)) {
              const reason = failedErrors.get(item.id);
              setStatusPill(card, `Gagal memuat: ${reason} · Klik coba lagi`, true, () => {
                setStatusPill(card, "Memuat ulang galeri...");
                void ensureResolved(idx, true);
              });
            } else if (item.detail_url) {
              setStatusPill(card, "Memuat galeri...");
              void ensureResolved(idx);
            }
          }
          if (dist <= 12) {
            const tr = card.querySelector(".gallery-track");
            if (tr && !tr.children.length) {
              renderGallerySlide(card, item, gallerySlideById.get(item.id) || 0);
            }
          } else {
            // Lepas node <img> galeri yang jauh dari layar agar RAM tetap ringan saat scroll 100+ post.
            const tr = card.querySelector(".gallery-track");
            if (tr && tr.children.length) {
              tr.textContent = "";
              delete tr.dataset.sig;
            }
            const st = card.querySelector(".gallery-strip");
            if (st && st.children.length) {
              st.textContent = "";
              delete st.dataset.sig;
            }
          }
          return;
        }

        if (idx === targetIdx) {
          if (item && item.video_url) {
            if (video.getAttribute("src") !== item.video_url) {
              video.setAttribute("src", item.video_url);
            }
            video.muted = isMuted;
            video.preload = "auto";
            video.play().catch(() => {});
          } else if (item && lockedReasons.has(item.id)) {
            setStatusPill(card, `🔒 ${lockedReasons.get(item.id)}`, false);
          } else if (item && failedErrors.has(item.id)) {
            const reason = failedErrors.get(item.id);
            setStatusPill(card, `Gagal memuat: ${reason} · Klik coba lagi`, true, () => {
              setStatusPill(card, "Memuat ulang detail...");
              void ensureResolved(idx, true);
            });
          } else if (item && item.detail_url) {
            setStatusPill(card, "Memuat video...");
            void ensureResolved(idx);
          }
        } else if (dist === 1) {
          video.pause();
          // Jangan agresif preload di jaringan lambat/hemat data agar video aktif tetap lancar.
          const conn = navigator.connection;
          const isSlow = Boolean(conn && (conn.saveData || /2g|3g/i.test(conn.effectiveType || "")));
          if (!isSlow && item && item.video_url && !video.getAttribute("src")) {
            video.setAttribute("src", item.video_url);
            video.preload = "metadata";
          }
        } else {
          // Hemat RAM/GPU laptop: lepas src video yang jauh di luar viewport aktif.
          video.pause();
          if (video.getAttribute("src")) {
            video.removeAttribute("src");
            video.load();
            card.classList.remove("is-video-ready");
          }
        }
      });
    }

    function activateIndex(idx) {
      const clamped = Math.max(0, Math.min(items.length - 1, idx));
      const prevIdx = activeIndex;
      activeIndex = clamped;

      // Simpan posisi terakhir dilihat hanya setelah user benar-benar mulai scroll (agar tidak menimpa bookmark saat baru buka).
      if (clamped > 0 && !isResumingLastSeen && !focusTagLabel) {
        allowTrackLastSeen = true;
      }
      if (allowTrackLastSeen && !isResumingLastSeen && !focusTagLabel && items[clamped]) {
        saveLastSeen(items[clamped]);
        pushRemoteLastSeen(items[clamped], false);
      }

      // Hentikan video lama seketika agar tidak beradu decode/bandwidth saat swipe.
      if (prevIdx !== clamped) {
        const prevVideo = getCard(prevIdx)?.querySelector("video.media-video");
        if (prevVideo && !prevVideo.paused) prevVideo.pause();
      }

      if (activateTimer) clearTimeout(activateTimer);
      if (prefetchTimer) clearTimeout(prefetchTimer);

      // Tunda sedikit load/play video agar momentum scroll tetap mulus 60/120fps di HP.
      activateTimer = setTimeout(() => {
        activateTimer = null;
        if (activeIndex !== clamped) return;
        syncCardPlayback(clamped);

        // Prefetch ringan setelah frame scroll tenang agar tidak rebutan bandwidth Wi-Fi.
        prefetchTimer = setTimeout(() => {
          prefetchTimer = null;
          if (activeIndex !== clamped) return;
          for (let off = 1; off <= PREFETCH_AHEAD; off++) {
            const n = clamped + off;
            if (n < items.length && !isResolved(items[n]) && !failedErrors.has(items[n].id) && !lockedReasons.has(items[n].id)) {
              void ensureResolved(n);
            }
          }
        }, 280);
      }, 90);

      if (clamped >= items.length - 4 && !reachedEnd && !pageLoadError) {
        void loadNextPage();
      }
    }

    function toggleActivePause() {
      const card = getCard(activeIndex);
      const video = card && card.querySelector("video.media-video");
      if (!video) return;
      const btn = card.querySelector(".js-pause-btn");
      if (video.paused) {
        video.play().catch(() => {});
        if (btn) btn.innerHTML = ICONS.pause;
      } else {
        video.pause();
        if (btn) btn.innerHTML = ICONS.play;
      }
    }

    async function loadNextPage() {
      if (isLoadingPage || reachedEnd) return;
      const expectedNext = currentPage + 1;
      let targetUrl = nextPageUrl;
      if (targetUrl) {
        const targetNum = detectCurrentPage(targetUrl);
        if (targetNum > expectedNext && pagePathTemplate) {
          targetUrl = absolutize(pagePathTemplate.replace("{page}", String(expectedNext)), location.href);
        }
      }
      if (!targetUrl && pagePathTemplate) {
        targetUrl = absolutize(pagePathTemplate.replace("{page}", String(expectedNext)), location.href);
      }
      if (!targetUrl || loadedPageUrls.has(normalizePageUrl(targetUrl))) {
        reachedEnd = true;
        updateHud();
        return;
      }

      isLoadingPage = true;
      pageLoadError = "";
      updateHud();
      try {
        const resp = await fetch(targetUrl, { credentials: "include" });
        if (resp.status === 404) {
          reachedEnd = true;
          nextPageUrl = null;
          pagePathTemplate = null;
          return;
        }
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const html = await resp.text();
        const doc = new DOMParser().parseFromString(html, "text/html");
        loadedPageUrls.add(normalizePageUrl(targetUrl));
        if (resp.url) loadedPageUrls.add(normalizePageUrl(resp.url));

        const parsed = parsePostCardsFromDoc(doc, resp.url || targetUrl);
        const existingIds = new Set(items.map((i) => i.id));
        const fresh = parsed.filter((i) => !existingIds.has(i.id));
        if (fresh.length === 0) {
          reachedEnd = true;
          nextPageUrl = null;
          pagePathTemplate = null;
          return;
        }

        const detectedPage = detectCurrentPage(resp.url || targetUrl);
        currentPage = detectedPage > currentPage ? detectedPage : currentPage + 1;
        nextPageUrl = detectNextPageInDoc(doc, resp.url || targetUrl, loadedPageUrls);
        if (!pagePathTemplate) {
          pagePathTemplate = detectPageTemplateInDoc(doc, resp.url || targetUrl, nextPageUrl);
        } else if (nextPageUrl) {
          pagePathTemplate = inferPagePathTemplate(nextPageUrl) || pagePathTemplate;
        }
        if (!nextPageUrl && !pagePathTemplate) {
          reachedEnd = true;
        }

        const startIdx = items.length;
        items.push(...fresh);
        fresh.forEach((item, off) => {
          const c = buildCard(item, startIdx + off);
          feed.insertBefore(c, sentinel);
          observer.observe(c);
        });
        refreshIndexTags();
        showToast(`Halaman ${currentPage} dimuat (+${fresh.length} item)`, "info");

        // Bila user sudah berada di dekat akhir halaman baru (mis. halaman pendek), otomatis lanjut prefetch halaman berikutnya.
        if (!reachedEnd && activeIndex >= items.length - 4) {
          setTimeout(() => {
            if (!isLoadingPage && !reachedEnd && !pageLoadError) {
              void loadNextPage();
            }
          }, 150);
        }
      } catch (err) {
        pageLoadError = err && err.message ? err.message : String(err);
        console.warn("[ScrollFp] gagal memuat halaman berikutnya:", err);
      } finally {
        isLoadingPage = false;
        updateHud();
      }
    }

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting && entry.intersectionRatio >= 0.65) {
            const idx = Number(entry.target.dataset.index);
            if (!Number.isNaN(idx) && idx !== activeIndex) {
              activateIndex(idx);
            }
          }
        }
      },
      { root: feed, threshold: [0.65] },
    );

    const sentinelObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting && !isLoadingPage && !reachedEnd && !pageLoadError) {
            void loadNextPage();
          }
        }
      },
      { root: feed, rootMargin: "450px 0px", threshold: 0.01 },
    );

    items.forEach((item, idx) => {
      const card = buildCard(item, idx);
      feed.appendChild(card);
      observer.observe(card);
    });
    feed.appendChild(sentinel);
    sentinelObserver.observe(sentinel);

    function scrollToCard(idx) {
      const target = getCard(Math.max(0, Math.min(items.length - 1, idx)));
      if (target) target.scrollIntoView({ behavior: "smooth", block: "start" });
    }

    async function resumeToLastSeen() {
      if (!previousLastSeen || !previousLastSeen.id || isResumingLastSeen) return;
      isResumingLastSeen = true;
      resumeBtn.disabled = true;
      const targetId = String(previousLastSeen.id);
      try {
        let foundIdx = items.findIndex((it) => String(it.id) === targetId);
        let tries = 0;
        const MAX_PAGES = 15;
        while (foundIdx < 0 && !reachedEnd && tries < MAX_PAGES) {
          resumeBtn.textContent = `Mencari terakhir dilihat... (Hal ${currentPage + 1})`;
          await loadNextPage();
          tries += 1;
          foundIdx = items.findIndex((it) => String(it.id) === targetId);
          if (pageLoadError) break;
        }
        if (foundIdx >= 0) {
          resumePill.classList.add("hidden");
          allowTrackLastSeen = true;
          scrollToCard(foundIdx);
          showToast(`Melanjutkan dari #${foundIdx + 1}`, "ok");
        } else {
          showToast(`Post #${targetId} belum ketemu di ${tries + 1} halaman pertama`, "local");
          resumePill.classList.add("hidden");
          allowTrackLastSeen = true;
        }
      } finally {
        isResumingLastSeen = false;
        resumeBtn.disabled = false;
      }
    }

    function onKeyDown(e) {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "Escape") {
        e.preventDefault();
        if (!gridOverlay.classList.contains("hidden")) {
          gridOverlay.classList.add("hidden");
        } else {
          closeViewer();
        }
      } else if (e.key.toLowerCase() === "g") {
        e.preventDefault();
        if (gridOverlay.classList.contains("hidden")) {
          renderOverviewGrid();
          gridOverlay.classList.remove("hidden");
        } else {
          gridOverlay.classList.add("hidden");
        }
      } else if (e.key === "ArrowDown" || e.key.toLowerCase() === "j") {
        e.preventDefault();
        scrollToCard(activeIndex + 1);
      } else if (e.key === "ArrowUp" || e.key.toLowerCase() === "k") {
        e.preventDefault();
        scrollToCard(activeIndex - 1);
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        stepGallery(-1);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        stepGallery(1);
      } else if (e.key === " ") {
        e.preventDefault();
        toggleActivePause();
      } else if (e.key.toLowerCase() === "f") {
        aspectMode = aspectMode === "fit" ? "fill" : "fit";
        feed.dataset.aspect = aspectMode;
        updateHud();
      } else if (e.key.toLowerCase() === "m") {
        isMuted = !isMuted;
        const activeVideo = getCard(activeIndex)?.querySelector("video.media-video");
        if (activeVideo) activeVideo.muted = isMuted;
        updateHud();
      } else if (e.key.toLowerCase() === "l") {
        e.preventDefault();
        void toggleLike(activeIndex);
      } else if (e.key.toLowerCase() === "t") {
        e.preventDefault();
        void sendItemToTelegram(activeIndex, "save", false);
      } else if (e.key.toLowerCase() === "n") {
        pageLoadError = "";
        void loadNextPage();
      }
    }

    function cleanup() {
      observer.disconnect();
      sentinelObserver.disconnect();
      if (toastTimer) clearTimeout(toastTimer);
      if (activateTimer) clearTimeout(activateTimer);
      if (prefetchTimer) clearTimeout(prefetchTimer);
      if (tgSyncTimer) clearTimeout(tgSyncTimer);
      window.removeEventListener("keydown", onKeyDown, true);
      feed.querySelectorAll("video").forEach((v) => {
        v.pause();
        v.removeAttribute("src");
        v.load();
      });
      document.documentElement.style.overflow = prevHtmlOverflow;
      document.body.style.overflow = prevBodyOverflow;
    }

    function closeViewer() {
      try {
        sessionStorage.removeItem(autoOpenSessionKey);
      } catch {
        // ignore
      }
      if (allowTrackLastSeen && !focusTagLabel && items[activeIndex]) {
        saveLastSeen(items[activeIndex]);
        pushRemoteLastSeen(items[activeIndex], true);
      }
      cleanup();
      host.remove();
    }

    host.__scrollFpCleanup = cleanup;
    if (backFeedBtn && parentSnapshot) {
      backFeedBtn.addEventListener("click", () => {
        window.__scrollFpOpenViewer(parentSnapshot);
      });
    }
    gridToggleBtn.addEventListener("click", () => {
      renderOverviewGrid();
      gridOverlay.classList.remove("hidden");
    });
    gridCloseBtn.addEventListener("click", () => {
      gridOverlay.classList.add("hidden");
    });
    retryPageBtn.addEventListener("click", () => {
      pageLoadError = "";
      void loadNextPage();
    });
    resumeBtn.addEventListener("click", () => void resumeToLastSeen());
    resumeDismissBtn.addEventListener("click", () => {
      resumePill.classList.add("hidden");
      allowTrackLastSeen = true;
    });
    aspectBtn.addEventListener("click", () => {
      aspectMode = aspectMode === "fit" ? "fill" : "fit";
      feed.dataset.aspect = aspectMode;
      updateHud();
    });
    muteBtn.addEventListener("click", () => {
      isMuted = !isMuted;
      const activeVideo = getCard(activeIndex)?.querySelector("video.media-video");
      if (activeVideo) activeVideo.muted = isMuted;
      updateHud();
    });
    closeBtn.addEventListener("click", closeViewer);
    window.addEventListener("keydown", onKeyDown, true);

    document.body.appendChild(host);
    updateHud();
    void refreshLearnedTemplate();
    void refreshTelegramState().then(() => void pullRemoteLastSeen());
    const startIdx = Number.isInteger(initialData.restoreIndex)
      ? Math.max(0, Math.min(items.length - 1, initialData.restoreIndex))
      : 0;
    activateIndex(startIdx);
    if (startIdx > 0) {
      setTimeout(() => getCard(startIdx)?.scrollIntoView({ behavior: "instant", block: "start" }), 30);
    } else {
      showResumePillIfNeeded();
    }
    feed.focus();

    return { ok: true, count: items.length, page: currentPage, has_next: Boolean(nextPageUrl || pagePathTemplate) };
  };
})();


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
          .replace(/\s+/g, "")
          .replace(/^https?:\/\/api\.telegram\.org\/bot/i, "")
          .replace(/^bot(?=\d+:)/i, "");
        const cleanChat = chatId.trim().replace(/\s+/g, "");
        if (!cleanToken || !cleanChat) {
          setJson(TG_KEY, { token: "", chatId: "", autoOnLike: false });
          alert("Konfigurasi Telegram dihapus.");
          return;
        }
        const autoOnLike = confirm("Auto-kirim ke Telegram setiap kali Like berhasil?\nOK = Ya (disarankan), Cancel = Tidak");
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
              "\nToken terbaca: " +
              ((testRes && testRes.preview) || "-") +
              "\nChat ID: " +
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
              "\nToken terbaca: " +
              ((testRes && testRes.preview) || "-") +
              "\nChat ID: " +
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
        const workerUrl = rawUrl.trim().replace(//+$/, "");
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
                  "Sinkron berhasil ✅\nMode: " +
                    (data.mode || "all") +
                    "\nWatchlist (" +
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
          "\nWatchlist (" +
          wl.length +
          "): " +
          (wl.length ? wl.join(", ") : "(kosong)") +
          (cur.updatedAt ? "\nTerakhir sync: " + cur.updatedAt : ""),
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
    const LIKE_IGNORE_RE = /(?:favicon|dislike|downvote|report|comment|share|delete|login|logout|register|signup|analytics|gtag|doubleclick|clarity|hotjar|cloudflare|ads?\/|metrics|track|\.(?:js|css|png|jpg|jpeg|webp|gif|svg|ico|woff2?|mp4|m3u8|webm|ts|m4s)(?:[?#]|$))/i;

    function isDomainEnabled() {
      const domains = getJson(DOMAINS_KEY, []);
      return Array.isArray(domains) && domains.includes(location.hostname);
    }

    function extractPostId(urlStr) {
      if (!urlStr || typeof urlStr !== "string") return "";
      const m = urlStr.match(/\/(?:post|posts|video|videos|gallery|galleries|photo|p)\/(\d{3,})/i);
      if (m) return m[1];
      try {
        const u = new URL(urlStr, location.href);
        for (const k of ["id", "post_id", "postId", "video_id", "item_id"]) {
          const v = u.searchParams.get(k);
          if (v && /^\d{3,}$/.test(v)) return v;
        }
      } catch {
        // ignore
      }
      return "";
    }

    function replaceId(str, postId) {
      if (!str || !postId || postId.length < 3) return str;
      const escaped = postId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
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
