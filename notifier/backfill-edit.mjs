#!/usr/bin/env node
/**
 * Scroll Fap Radar — Bulk in-place message & GIF->VIDEO editor for Telegram channels (IF / FK / SR).
 * Supports single-channel Telegram Desktop JSON (`result.json`), pre-parsed `{ chatId, items }`,
 * or combined multi-channel `{ channels: [{ name, chatId, items }] }`.
 *
 * Usage:
 *   $env:TG_RADAR_BOT_TOKEN = Read-Host "Token @ScrollFapRadarBot"
 *   node notifier/backfill-edit.mjs --export notifier/backfill-all.json --dry-run
 *   node notifier/backfill-edit.mjs --export notifier/backfill-all.json --fetch-stats --replace-gifs
 */

import fs from "node:fs";
import os from "node:os";
import dns from "node:dns";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  buildPostMessage,
  buildPostReplyMarkup,
  enrichPostFromDetail,
  extractStatsFromHtml,
  extractVideoUrlFromHtml,
  matchWatchlist,
  parseListingHtml,
  pickActorTermsForWatch,
} from "./check-posts.mjs";

dns.setDefaultResultOrder("ipv4first");

const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function parseArgs(argv) {
  const args = {
    exportPath: "",
    chatId: String(process.env.TG_CHAT_ID || "").trim(),
    dryRun: false,
    fetchStats: false,
    replaceGifs: false,
    limit: 0,
    delayMs: 1100,
    onlyOld: false,
    channel: "all",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--export" && argv[i + 1]) args.exportPath = argv[++i];
    else if (a === "--chat-id" && argv[i + 1]) args.chatId = String(argv[++i]).trim();
    else if (a === "--dry-run") args.dryRun = true;
    else if (a === "--fetch-stats") args.fetchStats = true;
    else if (a === "--replace-gifs") args.replaceGifs = true;
    else if (a === "--only-old") args.onlyOld = true;
    else if (a === "--channel" && argv[i + 1]) args.channel = String(argv[++i]).trim().toLowerCase();
    else if (a === "--limit" && argv[i + 1]) args.limit = Number(argv[++i]) || 0;
    else if (a === "--delay-ms" && argv[i + 1]) args.delayMs = Math.max(300, Number(argv[++i]) || 1100);
  }
  return args;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

function muxSilentAudio(buf, origExt = "mp4") {
  if (!hasFfmpeg()) return null;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sfp-gif-"));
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
      // continue to mux
    }

    const args = ["-y", "-i", inFile];
    if (!hasAudio) args.push("-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=44100");
    args.push("-map", "0:v:0", "-map", hasAudio ? "0:a:0" : "1:a:0");
    if (origExt === "mp4") {
      args.push("-c:v", "copy");
    } else {
      args.push("-c:v", "libx264", "-preset", "veryfast", "-crf", "24", "-pix_fmt", "yuv420p");
    }
    args.push("-c:a", hasAudio ? "copy" : "aac", "-b:a", "64k", "-shortest", "-movflags", "+faststart", outFile);
    execFileSync("ffmpeg", args, { stdio: "ignore", timeout: 45000 });
    const outBuf = fs.readFileSync(outFile);
    if (outBuf.byteLength > 0 && outBuf.byteLength <= 49 * 1024 * 1024) {
      return { buf: outBuf, width, height, duration };
    }
    return null;
  } catch (err) {
    console.warn("[warn] ffmpeg mux gagal:", err.message);
    return null;
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

function flattenTextEntities(textField) {
  if (typeof textField === "string") return { plain: textField, links: [] };
  if (!Array.isArray(textField)) return { plain: "", links: [] };
  let plain = "";
  const links = [];
  for (const part of textField) {
    if (typeof part === "string") {
      plain += part;
    } else if (part && typeof part === "object") {
      const t = String(part.text || "");
      plain += t;
      if (part.type === "text_link" && part.href) links.push(String(part.href));
      else if (part.type === "link" && /^https?:\/\//i.test(t)) links.push(t);
    }
  }
  return { plain, links };
}

export function parseExportedMessage(msg) {
  if (!msg || msg.type !== "message" || !msg.id) return null;
  const { plain, links } = flattenTextEntities(msg.text);
  const text = plain.trim();
  if (!text) return null;
  if (/Scroll Fap Radar aktif|Perintah Scroll Fap Radar|Status Scroll Fap Radar/i.test(text)) return null;

  const urlFromText = (text.match(/https?:\/\/(?:www\.)?(?:idolfap\.com|idolfake\.org)\/[^\s]+/i) || [])[0] || "";
  const btnUrl = msg.inline_bot_buttons?.[0]?.[0]?.data || "";
  const detailUrl =
    links.find((u) => /idolfap\.com|idolfake\.org/i.test(u)) ||
    (/^https?:\/\//i.test(btnUrl) ? btnUrl : "") ||
    urlFromText ||
    links.find((u) => /^https?:\/\//i.test(u)) ||
    "";

  const hostMatch =
    detailUrl.match(/https?:\/\/(?:www\.)?([^/]+)/i) ||
    text.match(/\b(idolfap\.com|idolfake\.org)\b/i);
  if (!hostMatch) return null;
  const host = hostMatch[1].toLowerCase().replace(/^www\./, "");

  const idMatch =
    text.match(/\bID[:\s]+(\d{2,})/i) ||
    detailUrl.match(/\/(?:post|p|video|gallery)\/(\d+)/i);
  if (!idMatch) return null;
  const id = idMatch[1];

  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const favLine = lines.find((l) => /^💖\s*━+\s*FAVORIT\s*·/i.test(l));
  const titleLine = lines.find((l) => !/^💖\s*━+\s*FAVORIT\s*·/i.test(l)) || "";
  let title = titleLine
    .replace(/^(?:🎬|🖼|🎥|📷|📦)\s*/u, "")
    .replace(/^\[(?:VIDEO|FOTO|MEDIA)(?:\s*\([^)]+\))?\]\s*/i, "")
    .trim();

  let mediaKind = "video";
  let mediaCount = 1;
  if (/\[MEDIA(?:\s*\((\d+)V\+(\d+)F\))?\]/i.test(text) || /^📦/u.test(titleLine)) {
    mediaKind = "mixed";
    const mm = text.match(/\[MEDIA\s*\((\d+)V\+(\d+)F\)\]/i);
    if (mm) mediaCount = (Number(mm[1]) || 0) + (Number(mm[2]) || 0) || 1;
  } else if (/\[FOTO(?:\s*\((\d+)\))?\]|GALERI/i.test(text) || /^🖼/u.test(titleLine)) {
    mediaKind = "gallery";
    const cm = text.match(/\[FOTO\s*\((\d+)\)\]|(\d+)\s*foto/i);
    if (cm) mediaCount = Number(cm[1] || cm[2]) || 1;
  } else {
    const cm = text.match(/\[VIDEO\s*\((\d+)\)\]|(\d+)\s*video/i);
    if (cm) mediaCount = Number(cm[1] || cm[2]) || 1;
  }

  let status = "public";
  let statusReason = "";
  if (/👁‍🗨|Unpublik/i.test(text)) {
    status = "unpublic";
    statusReason = "Konten privat / tidak dipublikasikan";
  } else if (/🔒|Terkunci|Eksklusif/i.test(text)) {
    status = "locked";
    statusReason = "Konten eksklusif / terkunci";
  }

  const tags = [];
  const creatorLine = lines.find((l) => l.startsWith("👤"));
  if (creatorLine) {
    const rawCreators = creatorLine.replace(/^👤\s*/, "").split("·")[0].split(",");
    for (const rc of rawCreators) {
      const cName = rc.trim();
      if (!cName || /^(?:profile|view profile|go to profile|creator(?:'s)? profile|author(?:'s)? profile)$/i.test(cName)) continue;
      if (!tags.some((t) => t.label.toLowerCase() === cName.toLowerCase())) {
        tags.push({ label: cName, isAuthor: true });
      }
    }
  }
  const matchedTags = [];
  if (favLine) {
    const favBody = favLine
      .replace(/^💖\s*━+\s*FAVORIT\s*·\s*/i, "")
      .replace(/\s*━+\s*$/, "")
      .trim();
    for (const mt of favBody.split(",")) {
      const v = mt.trim().toLowerCase();
      if (v && !matchedTags.includes(v)) matchedTags.push(v);
    }
  }
  const matchLine = lines.find((l) => /^⭐\s*Match:/i.test(l));
  if (matchLine) {
    for (const mt of matchLine.replace(/^⭐\s*Match:\s*/i, "").split(",")) {
      const v = mt.trim().toLowerCase();
      if (v && !matchedTags.includes(v)) matchedTags.push(v);
    }
  }
  const updatedNoteMatch = text.match(/\(🔄\s*(diperbarui\s+[\d:]+\s*WIB)\)/i);
  const extraNote = updatedNoteMatch ? `STATS_UPDATED:${updatedNoteMatch[1]}` : "";
  const tagLine = lines.find((l) => l.startsWith("🏷") || /^Tags:/i.test(l));
  if (tagLine) {
    const body = tagLine.replace(/^🏷\s*|^Tags:\s*/i, "").replace(/\(\+\d+\)$/, "").trim();
    const sep = body.includes("·") ? "·" : ",";
    for (const part of body.split(sep)) {
      const label = part.trim();
      if (label && !tags.some((t) => t.label.toLowerCase() === label.toLowerCase())) {
        tags.push({ label, isAuthor: false });
      }
    }
  }

  const rMatch = text.match(/Rating:\s*(-?\d+(?:\.\d{1,2})?)/i);
  const lMatch = text.match(/♥\s*(\d{1,7})/);
  const isOldFormat =
    !/^\[(?:VIDEO|FOTO|MEDIA)/i.test(titleLine.replace(/^(?:🎬|🖼|📦)\s*/u, "")) ||
    !/:\d{2}:\d{2}\s*WIB/.test(text) ||
    /creator(?:'s)? profile/i.test(text) ||
    /^⭐\s*Match:/im.test(text);
  const hasMedia = Boolean(msg.media_type || msg.photo || msg.file);
  const isAnimation = msg.media_type === "animation";
  const sentDate = msg.date ? new Date(msg.date) : new Date();

  return {
    messageId: Number(msg.id),
    hasMedia,
    isAnimation,
    isOldFormat,
    matchedTags,
    extraNote,
    sentDate: Number.isNaN(sentDate.getTime()) ? new Date() : sentDate,
    post: {
      id,
      host,
      title: title || id,
      media_kind: mediaKind,
      media_count: mediaCount,
      detail_url: detailUrl || `https://${host}/post/${id}/`,
      tags,
      status,
      status_reason: statusReason,
      rating: rMatch ? rMatch[1] : "",
      likes: lMatch ? lMatch[1] : "",
    },
  };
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
  if (res.status === 429 && attempt < 3) {
    const waitSec = Number(data?.parameters?.retry_after || 5);
    await sleep(Math.min(waitSec + 1, 35) * 1000);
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
  if (res.status === 429 && attempt < 3) {
    const waitSec = Number(data?.parameters?.retry_after || 5);
    await sleep(Math.min(waitSec + 1, 35) * 1000);
    return tgSendForm(baseApi, method, formData, attempt + 1);
  }
  return { ok: res.ok && data.ok !== false, status: res.status, data };
}

async function fetchText(url, referer = "", cookie = "") {
  const res = await fetch(url, {
    headers: {
      "User-Agent": DEFAULT_UA,
      Accept: "text/html,application/xhtml+xml,*/*;q=0.8",
      ...(referer ? { Referer: referer } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
    },
  });
  if (!res.ok) return { ok: false, status: res.status, html: "" };
  return { ok: true, status: res.status, html: await res.text() };
}

async function downloadVideo(url, referer = "", cookie = "") {
  const res = await fetch(url, {
    headers: {
      "User-Agent": DEFAULT_UA,
      ...(referer ? { Referer: referer } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
    },
  });
  if (!res.ok) return null;
  const buf = await res.arrayBuffer();
  if (!buf || buf.byteLength === 0 || buf.byteLength > 49 * 1024 * 1024) return null;
  const ct = res.headers.get("content-type") || "";
  const ext = ct.includes("webm") || /\.webm(?:[?#]|$)/i.test(url) ? "webm" : "mp4";
  return { buf, ext };
}

function pickBetterRating(current, candidate) {
  const cur = String(current || "").trim();
  const next = String(candidate || "").trim();
  if (!next) return cur;
  if (!cur) return next;
  if (cur.includes(".") && !next.includes(".")) return cur;
  return next;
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

async function run() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.exportPath || !fs.existsSync(args.exportPath)) {
    throw new Error("File --export JSON tidak ditemukan.");
  }

  const raw = JSON.parse(fs.readFileSync(args.exportPath, "utf8"));
  const token = String(process.env.TG_RADAR_BOT_TOKEN || "").trim().replace(/^bot(?=\d+:)/i, "");
  if (!args.dryRun && !token) {
    throw new Error("TG_RADAR_BOT_TOKEN wajib diset (atau pakai --dry-run).");
  }
  const baseApi = token ? `https://api.telegram.org/bot${token}` : "";

  // Resolve active watchlist from RADAR_PREFS env (including grouped schema & · aliases)
  let envWatchlist = [];
  if (process.env.RADAR_PREFS) {
    try {
      const parsed = JSON.parse(process.env.RADAR_PREFS);
      const wlSet = new Set();
      const addTerm = (raw) => {
        const s = String(raw || "").trim().toLowerCase();
        if (!s) return;
        if (s.includes("·")) {
          for (const part of s.split("·")) {
            const p = part.trim();
            if (p.length >= 2) wlSet.add(p);
          }
        } else if (s.length >= 2) {
          wlSet.add(s);
        }
      };
      for (const key of ["watchlist", "watchGroups", "watchMembers", "watchCreators"]) {
        if (Array.isArray(parsed?.[key])) {
          for (const entry of parsed[key]) addTerm(entry);
        }
      }
      envWatchlist = [...wlSet];
    } catch {
      // ignore invalid RADAR_PREFS
    }
  }
  if (envWatchlist.length > 0) {
    console.log(`[watchlist] active (${envWatchlist.length}): ${envWatchlist.join(", ")}`);
  }

  // Normalize into list of channels
  let channels = [];
  if (Array.isArray(raw.channels)) {
    channels = raw.channels.map((ch) => ({
      name: ch.name || ch.chatId,
      chatId: String(ch.chatId || ""),
      items: (ch.items || []).map((it) => ({ ...it, sentDate: it.sentDate ? new Date(it.sentDate) : new Date() })),
    }));
  } else {
    const exportChatId = raw.chatId
      ? String(raw.chatId)
      : raw.id
        ? String(raw.id).startsWith("-100")
          ? String(raw.id)
          : `-100${raw.id}`
        : "";
    const isPreparsed = Array.isArray(raw.items) && !Array.isArray(raw.messages);
    const items = isPreparsed
      ? raw.items.map((it) => ({ ...it, sentDate: it.sentDate ? new Date(it.sentDate) : new Date() }))
      : (Array.isArray(raw.messages) ? raw.messages : []).map(parseExportedMessage).filter(Boolean);
    channels = [{ name: raw.name || exportChatId, chatId: args.chatId || exportChatId, items }];
  }

  if (args.channel && args.channel !== "all") {
    const matchMap = {
      old_media: /old media/i,
      old: /old media/i,
      if: /idolfap/i,
      fk: /idolfake/i,
      sr: /radar/i,
    };
    const rx = matchMap[args.channel] || new RegExp(args.channel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    channels = channels.filter((c) => rx.test(String(c.name || "")));
    console.log(`[filter] channel="${args.channel}" -> ${channels.map((c) => `${c.name} (${c.items.length})`).join(", ") || "tidak ada"}`);
  }

  // Shared caches across IF / FK / SR so each unique post is fetched & muxed ONLY ONCE!
  const allHosts = new Set();
  for (const ch of channels) {
    for (const it of ch.items) allHosts.add(it.post.host);
  }
  const homeStats = new Map();
  if (args.fetchStats) {
    for (const host of allHosts) {
      const hostCookie = host.includes("idolfake") ? process.env.IDOLFAKE_COOKIE || "" : process.env.IDOLFAP_COOKIE || "";
      try {
        const hr = await fetchText(`https://${host}/`, "", hostCookie);
        if (hr.ok) {
          for (const p of parseListingHtml(hr.html, `https://${host}/`)) {
            homeStats.set(`${host}:${p.id}`, { rating: p.rating || "", likes: p.likes || "" });
          }
          console.log(`[home] ${host}: cached ${homeStats.size} stats`);
        }
      } catch (err) {
        console.warn(`[warn] gagal fetch homepage ${host}:`, err.message);
      }
    }
  }
  const detailCache = new Map(); // key -> { ok, status, html }
  const muxedVideoCache = new Map(); // key -> { buf, width, height, duration } | null

  let totalEdited = 0;
  let totalReplaced = 0;
  let totalSkipped = 0;
  let totalFailed = 0;

  for (const ch of channels) {
    let items = ch.items;
    if (args.onlyOld) items = items.filter((it) => it.isOldFormat);
    if (args.limit > 0) items = items.slice(-args.limit);
    console.log(`\n=== [${ch.name}] chat=${ch.chatId} items=${items.length} anim=${items.filter((i) => i.isAnimation).length} ===`);

    for (const item of items) {
      let post = { ...item.post };
      const key = `${post.host}:${post.id}`;
      const hostCookie = post.host.includes("idolfake") ? process.env.IDOLFAKE_COOKIE || "" : process.env.IDOLFAP_COOKIE || "";

      if (!args.dryRun && (args.fetchStats || (args.replaceGifs && item.isAnimation))) {
        const hs = homeStats.get(key);
        if (hs?.rating) post.rating = pickBetterRating(post.rating, hs.rating);
        if (hs?.likes) post.likes = hs.likes;

        if (!detailCache.has(key)) {
          try {
            detailCache.set(key, await fetchText(post.detail_url, `https://${post.host}/`, hostCookie));
          } catch (err) {
            console.warn(`[warn] detail ${post.detail_url}:`, err.message);
            detailCache.set(key, { ok: false, status: 0, html: "" });
          }
        }
        const dr = detailCache.get(key);
        if (dr && dr.ok) {
          post = enrichPostFromDetail(post, dr.html, post.detail_url, dr.status);
          const ds = extractStatsFromHtml(dr.html);
          if (ds.rating) post.rating = pickBetterRating(post.rating, ds.rating);
          if (ds.likes) post.likes = ds.likes;
        }
      }

      // Recompute FAVORIT matches strictly using word-boundary matchWatchlist so false positives (e.g. "momo" in "MOMOLAND") are removed.
      const mergedMatched = envWatchlist.length > 0
        ? matchWatchlist(post, envWatchlist)
        : matchWatchlist(post, Array.isArray(item.matchedTags) ? item.matchedTags : []);

      const hasButton = /^https?:\/\//i.test(post.detail_url || "");
      const isOldAlbum = item.hasMedia && Number(post.media_count || 1) >= 2 && !item.isAnimation;
      const botUser = String(process.env.TG_RADAR_BOT_USERNAME || "ScrollFapRadarBot").replace(/^@/, "");
      const buildAlbumDeepLinks = () => {
        const links = [];
        if (hasButton) links.push(`↗️ <a href="${post.detail_url}">Buka</a>`);
        const absChat = String(ch.chatId || "").replace(/^-/, "");
        const cnt = Math.min(100, Math.max(2, Number(post.media_count || 2)));
        if (/^\d+$/.test(absChat) && item.messageId) {
          links.push(`<a href="https://t.me/${botUser}?start=sva_${absChat}_${item.messageId}_${cnt}">❤️ Simpan</a>`);
        }
        const actors = pickActorTermsForWatch(post);
        if (actors.length > 0) {
          const slug = actors[0].toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 40);
          if (slug.length >= 2) {
            links.push(`<a href="https://t.me/${botUser}?start=wl_${slug}">⭐ Watch</a>`);
          }
        }
        const hostSlug = String(post.host || "").includes("idolfake") ? "fk" : "if";
        if (post.id) {
          links.push(`<a href="https://t.me/${botUser}?start=rf_${hostSlug}_${String(post.id).replace(/[^a-z0-9]/gi, "")}">🔄 Refresh</a>`);
        }
        return links.join("  ·  ");
      };
      const replyMarkup = isOldAlbum ? undefined : buildPostReplyMarkup(post, { noButton: false, includeActions: true });
      const opts = { includeLink: !hasButton && !isOldAlbum, now: item.sentDate, extraNote: item.extraNote || "" };
      let newText = item.hasMedia
        ? buildCaptionSafe(post, mergedMatched, opts)
        : buildPostMessage(post, mergedMatched, opts);
      if (isOldAlbum) {
        const dlLine = buildAlbumDeepLinks();
        if (dlLine && `${newText}\n\n${dlLine}`.length <= 1024) {
          newText = `${newText}\n\n${dlLine}`;
        }
      }

      if (args.dryRun) {
        console.log(`[dry-run] ${ch.name} #${item.messageId} ${item.isAnimation && args.replaceGifs ? "[GIF->VIDEO]" : "[CAPTION]"} ${post.host}#${post.id}${mergedMatched.length ? ` [FAV:${mergedMatched.join(",")}]` : ""}`);
        if (item.isAnimation && args.replaceGifs) totalReplaced++;
        else totalEdited++;
        continue;
      }

      // Convert GIF (animation) -> real VIDEO in place via ffmpeg silent-AAC mux + editMessageMedia
      if (args.replaceGifs && item.isAnimation && hasFfmpeg()) {
        if (!muxedVideoCache.has(key)) {
          let prepared = null;
          const dr = detailCache.get(key);
          const videoUrl = dr?.ok ? extractVideoUrlFromHtml(dr.html, post.detail_url) : "";
          if (videoUrl && !/\.m3u8(?:[?#]|$)/i.test(videoUrl)) {
            try {
              const dl = await downloadVideo(videoUrl, post.detail_url, hostCookie);
              if (dl) prepared = muxSilentAudio(dl.buf, dl.ext);
            } catch (err) {
              console.warn(`[warn] download video ${key}:`, err.message);
            }
          }
          muxedVideoCache.set(key, prepared);
        }
        const mv = muxedVideoCache.get(key);
        if (mv) {
          const mediaObj = {
            type: "video",
            media: "attach://video",
            caption: newText,
            parse_mode: "HTML",
            supports_streaming: true,
            ...(mv.width > 0 ? { width: mv.width } : {}),
            ...(mv.height > 0 ? { height: mv.height } : {}),
            ...(mv.duration > 0 ? { duration: mv.duration } : {}),
          };
          const fd = new FormData();
          fd.append("chat_id", ch.chatId);
          fd.append("message_id", String(item.messageId));
          fd.append("media", JSON.stringify(mediaObj));
          if (replyMarkup) fd.append("reply_markup", JSON.stringify(replyMarkup));
          fd.append("video", new Blob([mv.buf], { type: "video/mp4" }), `${post.id}.mp4`);
          let rep;
          try {
            rep = await tgSendForm(baseApi, "editMessageMedia", fd);
          } catch (err) {
            rep = { ok: false, status: 0, data: { description: err?.message || String(err) } };
          }
          if (rep.ok) {
            totalReplaced++;
            console.log(`[gif->video] ${ch.name} #${item.messageId} -> ${key}`);
            await sleep(args.delayMs);
            continue;
          }
          console.warn(`[warn] editMessageMedia gagal ${ch.name} #${item.messageId}: ${rep.data?.description || rep.status}, fallback ke caption`);
        }
      }

      let res;
      try {
        res = item.hasMedia
          ? await tgCall(baseApi, "editMessageCaption", {
              chat_id: ch.chatId,
              message_id: item.messageId,
              caption: newText,
              parse_mode: "HTML",
              ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
            })
          : await tgCall(baseApi, "editMessageText", {
              chat_id: ch.chatId,
              message_id: item.messageId,
              text: newText,
              parse_mode: "HTML",
              disable_web_page_preview: false,
              ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
            });
      } catch (err) {
        res = { ok: false, status: 0, data: { description: err?.message || String(err) } };
      }

      if (res.ok) {
        totalEdited++;
        console.log(`[edited] ${ch.name} #${item.messageId} -> ${key}`);
      } else if (/message is not modified/i.test(String(res.data?.description || ""))) {
        totalSkipped++;
      } else {
        totalFailed++;
        console.error(`[fail] ${ch.name} #${item.messageId}: ${res.data?.description || res.status}`);
      }
      await sleep(args.delayMs);
    }
  }

  console.log(`\n[done] edited=${totalEdited} gif_to_video=${totalReplaced} unchanged=${totalSkipped} failed=${totalFailed}`);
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
