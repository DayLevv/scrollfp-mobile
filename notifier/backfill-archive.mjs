#!/usr/bin/env node
/**
 * Scroll Fap Old Media — Safe paginated archive backfill for idolfap.com & idolfake.org.
 * Sends older pages directly to TG_OLDMEDIA_CHAT_ID (keeps IF/FK/SR clean),
 * deduplicates via state.json (`sentIdsByChat`), respects `/unpublic off` & watchlist,
 * and muxes silent AAC audio via ffmpeg so short/silent videos stay VIDEO (not GIF).
 *
 * Usage (GitHub Actions):
 *   TG_RADAR_BOT_TOKEN=... TG_OLDMEDIA_CHAT_ID=-100... node notifier/backfill-archive.mjs \
 *     --state state/state.json --site both --page-from 2 --page-to 5 --max-posts 60
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  buildPostMessage,
  buildPostReplyMarkup,
  enrichPostFromDetail,
  matchWatchlist,
  parseListingHtml,
  recordChannelStat,
  sendAlbumActionBar,
  shouldNotifyPost,
} from "./check-posts.mjs";

const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function parseArgs(argv) {
  const args = {
    config: "notifier/config.json",
    state: "notifier/state.json",
    site: String(process.env.ARCHIVE_SITE || "both").trim().toLowerCase(),
    pageFrom: Math.max(1, Number(process.env.PAGE_FROM || 2) || 2),
    pageTo: Math.max(1, Number(process.env.PAGE_TO || 5) || 5),
    maxPosts: Math.max(1, Number(process.env.MAX_POSTS || 60) || 60),
    delayMs: Math.max(800, Number(process.env.DELAY_MS || 1500) || 1500),
    resetChannel: process.env.RESET_CHANNEL === "true",
    reportChatId: String(process.env.REPORT_CHAT_ID || "").trim().replace(/\s+/g, ""),
    progressMsgId: Number(process.env.PROGRESS_MSG_ID || 0) || 0,
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--config" && argv[i + 1]) args.config = argv[++i];
    else if (a === "--state" && argv[i + 1]) args.state = argv[++i];
    else if (a === "--site" && argv[i + 1]) args.site = String(argv[++i]).trim().toLowerCase();
    else if (a === "--page-from" && argv[i + 1]) args.pageFrom = Math.max(1, Number(argv[++i]) || 2);
    else if (a === "--page-to" && argv[i + 1]) args.pageTo = Math.max(1, Number(argv[++i]) || 5);
    else if (a === "--max-posts" && argv[i + 1]) args.maxPosts = Math.max(1, Number(argv[++i]) || 60);
    else if (a === "--delay-ms" && argv[i + 1]) args.delayMs = Math.max(800, Number(argv[++i]) || 1500);
    else if (a === "--reset-channel") args.resetChannel = true;
    else if (a === "--report-chat-id" && argv[i + 1]) args.reportChatId = argv[++i];
    else if (a === "--progress-msg-id" && argv[i + 1]) args.progressMsgId = Number(argv[++i]) || 0;
    else if (a === "--dry-run") args.dryRun = true;
  }
  if (args.pageTo < args.pageFrom) args.pageTo = args.pageFrom;
  return args;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readJson(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + "\n", "utf8");
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

let _ffmpegOk = null;
function hasFfmpeg() {
  if (_ffmpegOk !== null) return _ffmpegOk;
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    execFileSync("ffprobe", ["-version"], { stdio: "ignore" });
    _ffmpegOk = true;
  } catch {
    _ffmpegOk = false;
  }
  return _ffmpegOk;
}

function ensureVideoAsRealVideo(buf, origExt = "mp4") {
  if (!hasFfmpeg()) return { buf, ext: origExt, contentType: origExt === "webm" ? "video/webm" : "video/mp4", meta: {} };
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sfp-old-"));
  const inFile = path.join(tmpDir, `in.${origExt}`);
  const outFile = path.join(tmpDir, "out.mp4");
  try {
    fs.writeFileSync(inFile, Buffer.from(buf));
    let hasAudio = false;
    let width = 0;
    let height = 0;
    let duration = 0;
    try {
      const probe = execFileSync(
        "ffprobe",
        ["-v", "error", "-print_format", "json", "-show_streams", "-show_format", inFile],
        { encoding: "utf8", timeout: 15000 },
      );
      const info = JSON.parse(probe || "{}");
      const streams = Array.isArray(info.streams) ? info.streams : [];
      hasAudio = streams.some((s) => s.codec_type === "audio");
      const vs = streams.find((s) => s.codec_type === "video");
      if (vs) {
        width = Math.round(Number(vs.width || 0));
        height = Math.round(Number(vs.height || 0));
      }
      duration = Math.ceil(Number(info.format?.duration || vs?.duration || 0));
    } catch {
      // continue
    }
    const meta = {};
    if (width > 0) meta.width = width;
    if (height > 0) meta.height = height;
    if (duration > 0) meta.duration = duration;
    if (hasAudio && origExt === "mp4") {
      return { buf, ext: "mp4", contentType: "video/mp4", meta };
    }
    const args = ["-y", "-i", inFile];
    if (!hasAudio) args.push("-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=44100");
    args.push("-map", "0:v:0", "-map", hasAudio ? "0:a:0" : "1:a:0");
    if (origExt === "mp4") args.push("-c:v", "copy");
    else args.push("-c:v", "libx264", "-preset", "veryfast", "-crf", "24", "-pix_fmt", "yuv420p");
    args.push("-c:a", hasAudio ? "copy" : "aac", "-b:a", "64k", "-shortest", "-movflags", "+faststart", outFile);
    execFileSync("ffmpeg", args, { stdio: "ignore", timeout: 45000 });
    const outBuf = fs.readFileSync(outFile);
    if (outBuf.byteLength > 0 && outBuf.byteLength <= 49 * 1024 * 1024) {
      return { buf: outBuf, ext: "mp4", contentType: "video/mp4", meta };
    }
    return { buf, ext: origExt, contentType: origExt === "webm" ? "video/webm" : "video/mp4", meta };
  } catch {
    return { buf, ext: origExt, contentType: origExt === "webm" ? "video/webm" : "video/mp4", meta: {} };
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

async function fetchPage(url, { cookie = "", referer = "" } = {}) {
  const headers = {
    "User-Agent": DEFAULT_UA,
    Accept: "text/html,application/xhtml+xml,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9,id;q=0.8",
  };
  if (cookie) headers.Cookie = cookie;
  if (referer) headers.Referer = referer;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    const res = await fetch(url, { headers, redirect: "follow", signal: ctrl.signal });
    const html = await res.text();
    return { ok: res.ok, status: res.status, html, finalUrl: res.url || url };
  } finally {
    clearTimeout(timer);
  }
}

function buildCaptionSafe(post, matchedTags, opts) {
  for (const maxTags of [12, 8, 5, 3, 0]) {
    const t = buildPostMessage(post, matchedTags, { ...opts, maxTags });
    if (t.length <= 1024) return t;
  }
  return buildPostMessage({ ...post, title: String(post.title || post.id).slice(0, 120) }, matchedTags, {
    ...opts,
    maxTags: 0,
  }).slice(0, 1024);
}

async function tgCall(baseApi, method, body, attempt = 0) {
  const res = await fetch(`${baseApi}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  let data = {};
  try {
    data = await res.json();
  } catch {
    data = {};
  }
  if (res.status === 429 && attempt < 4) {
    const waitSec = Number(data?.parameters?.retry_after || 10);
    await sleep(Math.min(waitSec + 1, 45) * 1000);
    return tgCall(baseApi, method, body, attempt + 1);
  }
  return { ok: res.ok && data.ok !== false, status: res.status, data };
}

async function tgSendForm(baseApi, method, formData, attempt = 0) {
  const res = await fetch(`${baseApi}/${method}`, { method: "POST", body: formData });
  let data = {};
  try {
    data = await res.json();
  } catch {
    data = {};
  }
  if (res.status === 429 && attempt < 4) {
    const waitSec = Number(data?.parameters?.retry_after || 10);
    await sleep(Math.min(waitSec + 1, 45) * 1000);
    return tgSendForm(baseApi, method, formData, attempt + 1);
  }
  return { ok: res.ok && data.ok !== false, status: res.status, data };
}

async function downloadBuffer(url, referer, cookie, maxBytes) {
  const res = await fetch(url, {
    headers: {
      "User-Agent": DEFAULT_UA,
      ...(referer ? { Referer: referer } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
    },
  });
  if (!res.ok) return { ok: false };
  const cl = Number(res.headers.get("content-length") || 0);
  if (cl > maxBytes) return { ok: false, tooLarge: true };
  const buf = await res.arrayBuffer();
  if (!buf || buf.byteLength === 0) return { ok: false };
  if (buf.byteLength > maxBytes) return { ok: false, tooLarge: true };
  return { ok: true, buf, contentType: res.headers.get("content-type") || "" };
}

export function buildCandidatePageUrls(host, page) {
  if (page <= 1) return [`https://${host}/`];
  return [
    `https://${host}/?page=${page}`,
    `https://${host}/page/${page}/`,
    `https://${host}/${page}/`,
  ];
}

async function fetchArchiveListing(host, page, cookie) {
  for (const url of buildCandidatePageUrls(host, page)) {
    try {
      const r = await fetchPage(url, { cookie, referer: `https://${host}/` });
      if (!r.ok) continue;
      const posts = parseListingHtml(r.html, r.finalUrl);
      if (posts.length > 0) {
        return { ok: true, url: r.finalUrl, posts };
      }
    } catch {
      // try next URL pattern
    }
  }
  return { ok: false, url: "", posts: [] };
}

async function sendArchivePost(baseApi, chatId, post, matchedTags, cookie) {
  const hasButton = /^https?:\/\//i.test(post.detail_url || "");
  const replyMarkup = buildPostReplyMarkup(post, { includeActions: true });
  const referer = post.detail_url || `https://${post.host}/`;
  const videoUrl = String(post.video_url || "").trim();
  const nonHlsVideos = (
    Array.isArray(post.video_urls) && post.video_urls.length > 0
      ? post.video_urls
      : videoUrl
        ? [videoUrl]
        : []
  ).filter((u) => /^https?:\/\//i.test(u) && !/\.m3u8(?:[?#]|$)/i.test(u));
  const imageUrls = Array.isArray(post.image_urls) ? post.image_urls.filter((u) => /^https?:\/\//i.test(u)) : [];
  let extraNote = "";

  // 0. Multi-video or mixed (photo + video) -> 1 single Telegram album!
  const combinedEntries = [
    ...nonHlsVideos.map((url) => ({ kind: "video", url })),
    ...imageUrls.map((url) => ({ kind: "photo", url })),
  ];
  if (combinedEntries.length >= 2 && (nonHlsVideos.length >= 2 || (nonHlsVideos.length >= 1 && imageUrls.length >= 1))) {
    const albumCaption = buildCaptionSafe(post, matchedTags, { includeLink: true, extraNote });
    let sentTotal = 0;
    let firstMsgId = 0;
    for (let i = 0; i < combinedEntries.length; i += 10) {
      const chunk = combinedEntries.slice(i, i + 10);
      const fd = new FormData();
      const mediaItems = [];
      for (let idx = 0; idx < chunk.length; idx++) {
        const entry = chunk[idx];
        const field = `media${idx}`;
        const withCaption = i === 0 && mediaItems.length === 0 ? { caption: albumCaption, parse_mode: "HTML" } : {};
        if (entry.kind === "video") {
          const dl = await downloadBuffer(entry.url, referer, cookie, 49 * 1024 * 1024).catch(() => ({ ok: false }));
          if (!dl.ok) continue;
          const origExt = (dl.contentType || "").includes("webm") || /\.webm(?:[?#]|$)/i.test(entry.url) ? "webm" : "mp4";
          const prep = ensureVideoAsRealVideo(dl.buf, origExt);
          fd.append(field, new Blob([prep.buf], { type: prep.contentType }), `${post.id}_${i + idx}.${prep.ext}`);
          mediaItems.push({
            type: "video",
            media: `attach://${field}`,
            supports_streaming: true,
            ...(prep.meta?.duration ? { duration: prep.meta.duration } : {}),
            ...(prep.meta?.width ? { width: prep.meta.width } : {}),
            ...(prep.meta?.height ? { height: prep.meta.height } : {}),
            ...withCaption,
          });
        } else {
          const dl = await downloadBuffer(entry.url, referer, cookie, 9 * 1024 * 1024).catch(() => ({ ok: false }));
          if (!dl.ok) continue;
          const ct = dl.contentType || "image/jpeg";
          const ext = ct.includes("png") ? "png" : ct.includes("webp") ? "webp" : "jpg";
          fd.append(field, new Blob([dl.buf], { type: ct }), `${post.id}_${i + idx}.${ext}`);
          mediaItems.push({ type: "photo", media: `attach://${field}`, ...withCaption });
        }
      }
      if (mediaItems.length >= 2) {
        fd.append("chat_id", chatId);
        fd.append("media", JSON.stringify(mediaItems));
        const upGroup = await tgSendForm(baseApi, "sendMediaGroup", fd);
        if (upGroup.ok) {
          if (!firstMsgId) firstMsgId = Number(upGroup.result?.[0]?.message_id || 0);
          sentTotal += mediaItems.length;
          if (i + 10 < combinedEntries.length) await sleep(1200);
        }
      }
    }
    if (sentTotal > 0) {
      await sendAlbumActionBar(baseApi, chatId, post, firstMsgId, sentTotal, "Album Media");
      return { ok: true, mode: `mixed_album:${sentTotal}` };
    }
  }

  // 1. Video (download + ffmpeg silent AAC mux to prevent GIF conversion)
  if (post.media_kind !== "gallery" && /^https?:\/\//i.test(videoUrl)) {
    if (/\.m3u8(?:[?#]|$)/i.test(videoUrl)) {
      extraNote = "Format HLS (.m3u8) — tonton lewat tombol di bawah";
    } else {
      const caption = buildCaptionSafe(post, matchedTags, { includeLink: !hasButton });
      const dl = await downloadBuffer(videoUrl, referer, cookie, 49 * 1024 * 1024).catch(() => ({ ok: false }));
      if (dl.tooLarge) {
        extraNote = "Video >50MB (batas Telegram Bot) — tonton lewat tombol di bawah";
      } else if (dl.ok) {
        const origExt = (dl.contentType || "").includes("webm") || /\.webm(?:[?#]|$)/i.test(videoUrl) ? "webm" : "mp4";
        const prep = ensureVideoAsRealVideo(dl.buf, origExt);
        const fd = new FormData();
        fd.append("chat_id", chatId);
        fd.append("caption", caption);
        fd.append("parse_mode", "HTML");
        fd.append("supports_streaming", "true");
        if (prep.meta?.duration) fd.append("duration", String(prep.meta.duration));
        if (prep.meta?.width) fd.append("width", String(prep.meta.width));
        if (prep.meta?.height) fd.append("height", String(prep.meta.height));
        if (replyMarkup) fd.append("reply_markup", JSON.stringify(replyMarkup));
        fd.append("video", new Blob([prep.buf], { type: prep.contentType }), `${post.id}.${prep.ext}`);
        const up = await tgSendForm(baseApi, "sendVideo", fd);
        if (up.ok) return { ok: true, mode: "video" };
      } else {
        const direct = await tgCall(baseApi, "sendVideo", {
          chat_id: chatId,
          video: videoUrl,
          caption,
          parse_mode: "HTML",
          supports_streaming: true,
          ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
        });
        if (direct.ok) return { ok: true, mode: "video_url" };
      }
    }
  }

  // 2. Gallery album (per 10 photos)
  if (imageUrls.length >= 2) {
    const albumCaption = buildCaptionSafe(post, matchedTags, { includeLink: true, extraNote });
    let sentTotal = 0;
    let firstMsgId = 0;
    for (let i = 0; i < imageUrls.length; i += 10) {
      const chunk = imageUrls.slice(i, i + 10);
      if (chunk.length >= 2) {
        const mediaItems = chunk.map((u, idx) => ({
          type: "photo",
          media: u,
          ...(i === 0 && idx === 0 ? { caption: albumCaption, parse_mode: "HTML" } : {}),
        }));
        const directGroup = await tgCall(baseApi, "sendMediaGroup", { chat_id: chatId, media: mediaItems });
        if (directGroup.ok) {
          if (!firstMsgId) firstMsgId = Number(directGroup.result?.[0]?.message_id || 0);
          sentTotal += chunk.length;
          if (i + 10 < imageUrls.length) await sleep(1200);
          continue;
        }
        const fd = new FormData();
        const attachItems = [];
        for (let idx = 0; idx < chunk.length; idx++) {
          const dl = await downloadBuffer(chunk[idx], referer, cookie, 9 * 1024 * 1024).catch(() => ({ ok: false }));
          if (!dl.ok) continue;
          const field = `photo${idx}`;
          const ct = dl.contentType || "image/jpeg";
          const ext = ct.includes("png") ? "png" : ct.includes("webp") ? "webp" : "jpg";
          fd.append(field, new Blob([dl.buf], { type: ct }), `${post.id}_${i + idx}.${ext}`);
          attachItems.push({
            type: "photo",
            media: `attach://${field}`,
            ...(i === 0 && attachItems.length === 0 ? { caption: albumCaption, parse_mode: "HTML" } : {}),
          });
        }
        if (attachItems.length >= 2) {
          fd.append("chat_id", chatId);
          fd.append("media", JSON.stringify(attachItems));
          const upGroup = await tgSendForm(baseApi, "sendMediaGroup", fd);
          if (upGroup.ok) {
            if (!firstMsgId) firstMsgId = Number(upGroup.result?.[0]?.message_id || 0);
            sentTotal += attachItems.length;
            if (i + 10 < imageUrls.length) await sleep(1200);
          }
        }
      }
    }
    if (sentTotal > 0) {
      await sendAlbumActionBar(baseApi, chatId, post, firstMsgId, sentTotal, "Galeri Foto");
      return { ok: true, mode: `album:${sentTotal}` };
    }
  }

  // 3. Single photo / thumbnail fallback
  const caption = buildCaptionSafe(post, matchedTags, { includeLink: !hasButton, extraNote });
  const photoCandidates = [];
  if (imageUrls[0]) photoCandidates.push(imageUrls[0]);
  if (post.thumbnail_url && !photoCandidates.includes(post.thumbnail_url)) photoCandidates.push(post.thumbnail_url);
  for (const photoUrl of photoCandidates) {
    const direct = await tgCall(baseApi, "sendPhoto", {
      chat_id: chatId,
      photo: photoUrl,
      caption,
      parse_mode: "HTML",
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    });
    if (direct.ok) return { ok: true, mode: "photo" };
    const dl = await downloadBuffer(photoUrl, referer, cookie, 9 * 1024 * 1024).catch(() => ({ ok: false }));
    if (dl.ok) {
      const ct = dl.contentType || "image/jpeg";
      const ext = ct.includes("png") ? "png" : ct.includes("webp") ? "webp" : "jpg";
      const fd = new FormData();
      fd.append("chat_id", chatId);
      fd.append("caption", caption);
      fd.append("parse_mode", "HTML");
      if (replyMarkup) fd.append("reply_markup", JSON.stringify(replyMarkup));
      fd.append("photo", new Blob([dl.buf], { type: ct }), `${post.id}.${ext}`);
      const up = await tgSendForm(baseApi, "sendPhoto", fd);
      if (up.ok) return { ok: true, mode: "photo_upload" };
    }
  }

  // 4. Text fallback
  const msg = await tgCall(baseApi, "sendMessage", {
    chat_id: chatId,
    text: buildPostMessage(post, matchedTags, { includeLink: !hasButton, extraNote }),
    parse_mode: "HTML",
    disable_web_page_preview: false,
    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
  });
  return { ok: msg.ok, mode: "message" };
}

async function run() {
  const args = parseArgs(process.argv.slice(2));
  const config = readJson(args.config, null);
  if (!config || !Array.isArray(config.sites)) {
    throw new Error(`Config tidak valid: ${args.config}`);
  }

  const state = readJson(args.state, { version: 1, mode: "all", watchlist: [], sites: {}, sentIdsByChat: {} });
  if (!state.sentIdsByChat || typeof state.sentIdsByChat !== "object") state.sentIdsByChat = {};
  if (process.env.RADAR_PREFS) {
    try {
      const ext = JSON.parse(process.env.RADAR_PREFS);
      if (ext && typeof ext === "object") {
        if (ext.mode === "filter" || ext.mode === "all") state.mode = ext.mode;
        if (Array.isArray(ext.watchlist)) state.watchlist = ext.watchlist;
        if (typeof ext.hideUnpublic === "boolean") state.hideUnpublic = ext.hideUnpublic;
      }
    } catch {
      // ignore
    }
  }

  const token = String(process.env.TG_RADAR_BOT_TOKEN || "").trim().replace(/^bot(?=\d+:)/i, "");
  const oldMediaChatId = String(process.env.TG_OLDMEDIA_CHAT_ID || "").trim().replace(/\s+/g, "");
  if (!args.dryRun && (!token || !oldMediaChatId)) {
    throw new Error("TG_RADAR_BOT_TOKEN dan TG_OLDMEDIA_CHAT_ID wajib diset.");
  }
  const baseApi = token ? `https://api.telegram.org/bot${token}` : "";

  const baseStatuses = Array.isArray(config.statuses) && config.statuses.length > 0
    ? config.statuses
    : ["public", "locked", "unpublic"];
  const prefs = {
    mode: "all", // Always archive all matching statuses (respecting hideUnpublic)
    watchlist: Array.isArray(state.watchlist) ? state.watchlist : [],
    statuses: state.hideUnpublic ? baseStatuses.filter((s) => s !== "unpublic") : baseStatuses,
  };

  if (!state.archive || typeof state.archive !== "object") state.archive = {};
  const chatKey = oldMediaChatId || "dry-run";
  if (args.resetChannel) {
    console.log(`[reset] Menghapus riwayat sentIds khusus Old Media (${chatKey})`);
    state.sentIdsByChat[chatKey] = [];
  }
  const sentList = Array.isArray(state.sentIdsByChat[chatKey]) ? state.sentIdsByChat[chatKey] : [];
  const sentSet = new Set(sentList);

  const selectedSites = config.sites.filter((s) => args.site === "both" || args.site === "all" || s.host.toLowerCase().includes(args.site));
  let totalSent = 0;
  let totalSkipped = 0;
  let stoppedEarly = false;

  const renderBar = (pct) => {
    const c = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
    const f = Math.round(c / 10);
    return `${"▰".repeat(f)}${"▱".repeat(10 - f)}`;
  };
  let lastProgressAt = 0;
  const updateArchiveProgress = async (pct, statusLine, force = false) => {
    if (args.dryRun || !args.reportChatId || !args.progressMsgId) return;
    const nowMs = Date.now();
    if (!force && nowMs - lastProgressAt < 4000) return;
    lastProgressAt = nowMs;
    await tgCall(baseApi, "editMessageText", {
      chat_id: args.reportChatId,
      message_id: args.progressMsgId,
      text: [
        `📦 <b>Backfill Old Media (${escapeHtml(args.site)} · hal ${args.pageFrom}–${args.pageTo})</b>`,
        `<code>${renderBar(pct)}</code> <b>${Math.round(pct)}%</b>`,
        statusLine,
      ].join("\n"),
      parse_mode: "HTML",
      disable_web_page_preview: true,
    }).catch(() => {});
  };
  await updateArchiveProgress(15, "<i>Mengambil daftar halaman arsip...</i>", true);

  for (const site of selectedSites) {
    const host = site.host.toLowerCase();
    const cookie = site.cookieEnv ? String(process.env[site.cookieEnv] || "").trim() : "";
    const collected = [];
    let siteSent = 0;
    let siteLastPage = args.pageFrom - 1;

    for (let page = args.pageFrom; page <= args.pageTo; page++) {
      console.log(`[archive] Fetching ${host} page ${page}...`);
      const res = await fetchArchiveListing(host, page, cookie);
      if (!res.ok) {
        console.warn(`[warn] ${host} page ${page} gagal / kosong.`);
        continue;
      }
      siteLastPage = page;
      console.log(`[archive] ${host} page ${page} (${res.url}): ${res.posts.length} post`);
      for (const p of res.posts) {
        if (!collected.some((c) => c.id === p.id)) collected.push(p);
      }
      await sleep(700);
    }

    // Send oldest -> newest so archive timeline reads cleanly.
    const toProcess = collected.reverse();
    for (let post of toProcess) {
      if (totalSent >= args.maxPosts) {
        stoppedEarly = true;
        break;
      }
      const idKey = `${host}:${post.id}`;
      if (sentSet.has(idKey)) {
        totalSkipped++;
        continue;
      }

      if (!args.dryRun && post.detail_url) {
        try {
          const dRes = await fetchPage(post.detail_url, { cookie, referer: `https://${host}/` });
          if (dRes.ok || dRes.status === 401 || dRes.status === 403) {
            post = enrichPostFromDetail(post, dRes.html, dRes.finalUrl, dRes.status);
          }
        } catch (err) {
          console.warn(`[warn] detail ${post.detail_url}: ${err.message}`);
        }
      }

      const { notify, matchedTags } = shouldNotifyPost(post, prefs);
      if (!notify) {
        totalSkipped++;
        continue;
      }

      if (args.dryRun) {
        totalSent++;
        console.log(`[dry-run] ${host} #${post.id} [${post.status}] ${post.title}`);
        continue;
      }

      const r = await sendArchivePost(baseApi, oldMediaChatId, post, matchedTags.length ? matchedTags : matchWatchlist(post, prefs.watchlist), cookie);
      if (r.ok) {
        totalSent++;
        siteSent++;
        sentSet.add(idKey);
        sentList.unshift(idKey);
        if (sentList.length > 2500) sentList.length = 2500;
        recordChannelStat(state, "oldMedia");
        console.log(`[sent:${r.mode}] ${host} #${post.id} [${post.status}] ${post.title}`);
        const pct = 20 + Math.round((totalSent / Math.max(1, args.maxPosts)) * 75);
        await updateArchiveProgress(pct, `<i>Terkirim <b>${totalSent}/${args.maxPosts}</b> · dilewati <b>${totalSkipped}</b> · situs: <code>${escapeHtml(host)}</code></i>`);
      } else {
        console.error(`[fail] ${host} #${post.id}`);
      }
      await sleep(args.delayMs);
    }
    const prevArch = state.archive[host] && typeof state.archive[host] === "object" ? state.archive[host] : {};
    state.archive[host] = {
      lastPage: Math.max(Number(prevArch.lastPage || 0), siteLastPage),
      sentCount: siteSent,
      totalSent: Number(prevArch.totalSent || 0) + siteSent,
      updatedAt: new Date().toISOString(),
    };
    if (stoppedEarly) break;
  }

  state.sentIdsByChat[chatKey] = sentList;
  if (!args.dryRun) {
    writeJson(args.state, state);
    const summaryText = [
      `📦 <b>Backfill Old Media selesai</b>`,
      `<code>${renderBar(100)}</code> <b>100%</b>`,
      `Site: <b>${escapeHtml(args.site)}</b> · Hal: <code>${args.pageFrom}–${args.pageTo}</code>`,
      `Terkirim: <b>${totalSent}</b> · Dilewati (duplikat/filter): <b>${totalSkipped}</b>${stoppedEarly ? "\n<i>Berhenti di batas max_posts — jalankan lagi untuk lanjut!</i>" : ""}`,
    ].join("\n");
    await updateArchiveProgress(100, `✅ Selesai — terkirim <b>${totalSent}</b>, dilewati <b>${totalSkipped}</b>`, true);
    await tgCall(baseApi, "sendMessage", {
      chat_id: oldMediaChatId,
      text: summaryText,
      parse_mode: "HTML",
      disable_web_page_preview: true,
    });
  }
  console.log(`[done] sent=${totalSent} skipped=${totalSkipped} stoppedEarly=${stoppedEarly}`);
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  run().catch((err) => {
    console.error("[fatal]", err);
    process.exit(1);
  });
}
