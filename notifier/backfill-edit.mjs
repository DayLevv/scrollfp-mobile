#!/usr/bin/env node
/**
 * Scroll Fap Radar — Bulk in-place message editor for Telegram channels (SR / IF / FK).
 * Reads a Telegram Desktop JSON export (`result.json`), rebuilds each bot post caption
 * using the latest `buildPostMessage` template from `check-posts.mjs`, and edits it in place.
 *
 * Usage:
 *   $env:TG_RADAR_BOT_TOKEN = Read-Host "Token @ScrollFapRadarBot"
 *   node notifier/backfill-edit.mjs --export "C:\path\to\result.json" --chat-id "-1005632461579" --dry-run
 *   node notifier/backfill-edit.mjs --export "C:\path\to\result.json" --chat-id "-1005632461579"
 *   node notifier/backfill-edit.mjs --export "C:\path\to\result.json" --chat-id "-1005632461579" --fetch-stats
 */

import fs from "node:fs";
import dns from "node:dns";
import path from "node:path";
import { fileURLToPath } from "node:url";
dns.setDefaultResultOrder("ipv4first");
import {
  buildPostMessage,
  enrichPostFromDetail,
  extractStatsFromHtml,
  parseListingHtml,
} from "./check-posts.mjs";

const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function parseArgs(argv) {
  const args = {
    exportPath: "",
    chatId: String(process.env.TG_CHAT_ID || "").trim(),
    dryRun: false,
    fetchStats: false,
    limit: 0,
    delayMs: 1100,
    onlyOld: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--export" && argv[i + 1]) args.exportPath = argv[++i];
    else if (a === "--chat-id" && argv[i + 1]) args.chatId = String(argv[++i]).trim();
    else if (a === "--dry-run") args.dryRun = true;
    else if (a === "--fetch-stats") args.fetchStats = true;
    else if (a === "--only-old") args.onlyOld = true;
    else if (a === "--limit" && argv[i + 1]) args.limit = Number(argv[++i]) || 0;
    else if (a === "--delay-ms" && argv[i + 1]) args.delayMs = Math.max(300, Number(argv[++i]) || 1100);
  }
  return args;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

  // Skip system/help/activation messages
  if (/Scroll Fap Radar aktif|Perintah Scroll Fap Radar|Status Scroll Fap Radar/i.test(text)) return null;

  // Find post URL (prefer idolfap/idolfake /post/ URL)
  const urlFromText = (text.match(/https?:\/\/(?:www\.)?(?:idolfap\.com|idolfake\.org)\/[^\s]+/i) || [])[0] || "";
  const detailUrl =
    links.find((u) => /idolfap\.com|idolfake\.org/i.test(u)) ||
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
  // First non-empty line is the title (strip leading emoji / [VIDEO] / [FOTO (N)] badges)
  let title = lines[0] || id;
  title = title
    .replace(/^(?:🎬|🖼|🎥|📷)\s*/u, "")
    .replace(/^\[(?:VIDEO|FOTO)(?:\s*\(\d+\))?\]\s*/i, "")
    .trim();

  // Detect media_kind & count
  let mediaKind = "video";
  let mediaCount = 1;
  if (/\[FOTO(?:\s*\((\d+)\))?\]|GALERI/i.test(text) || /^🖼/u.test(lines[0] || "")) {
    mediaKind = "gallery";
    const cm = text.match(/\[FOTO\s*\((\d+)\)\]|(\d+)\s*foto/i);
    if (cm) mediaCount = Number(cm[1] || cm[2]) || 1;
  } else {
    const cm = text.match(/\[VIDEO\s*\((\d+)\)\]|(\d+)\s*video/i);
    if (cm) mediaCount = Number(cm[1] || cm[2]) || 1;
  }

  // Detect status
  let status = "public";
  let statusReason = "";
  if (/👁‍🗨|Unpublik/i.test(text)) {
    status = "unpublic";
    statusReason = "Konten privat / tidak dipublikasikan";
  } else if (/🔒|Terkunci|Eksklusif/i.test(text)) {
    status = "locked";
    statusReason = "Konten eksklusif / terkunci";
  }

  // Parse creator (strip noisy "creator's profile"), match tags, rating, likes, tags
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
  const matchLine = lines.find((l) => /^⭐\s*Match:/i.test(l));
  if (matchLine) {
    for (const mt of matchLine.replace(/^⭐\s*Match:\s*/i, "").split(",")) {
      const v = mt.trim();
      if (v) matchedTags.push(v);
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
  const rating = rMatch ? rMatch[1] : "";
  const likes = lMatch ? lMatch[1] : "";

  const isOldFormat =
    !/^\[(?:VIDEO|FOTO)/i.test((lines[0] || "").replace(/^(?:🎬|🖼)\s*/u, "")) ||
    !/:\d{2}:\d{2}\s*WIB/.test(text) ||
    /creator(?:'s)? profile/i.test(text);
  const hasMedia = Boolean(msg.media_type || msg.photo || msg.file);
  const sentDate = msg.date ? new Date(msg.date) : new Date();

  return {
    messageId: Number(msg.id),
    hasMedia,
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
      rating,
      likes,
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
    throw new Error("File --export result.json tidak ditemukan.");
  }

  const raw = JSON.parse(fs.readFileSync(args.exportPath, "utf8"));
  const exportChatId = raw.chatId
    ? String(raw.chatId)
    : raw.id
      ? String(raw.id).startsWith("-100")
        ? String(raw.id)
        : `-100${raw.id}`
      : "";
  const chatId = args.chatId || exportChatId;
  if (!args.dryRun && !chatId) {
    throw new Error("--chat-id wajib diisi (atau pastikan JSON export punya field id).");
  }

  const token = String(process.env.TG_RADAR_BOT_TOKEN || "").trim().replace(/^bot(?=\d+:)/i, "");
  if (!args.dryRun && !token) {
    throw new Error("TG_RADAR_BOT_TOKEN wajib diset (atau pakai --dry-run).");
  }
  const baseApi = token ? `https://api.telegram.org/bot${token}` : "";

  const isPreparsed = Array.isArray(raw.items) && !Array.isArray(raw.messages);
  let items = isPreparsed
    ? raw.items.map((it) => ({ ...it, sentDate: it.sentDate ? new Date(it.sentDate) : new Date() }))
    : (Array.isArray(raw.messages) ? raw.messages : []).map(parseExportedMessage).filter(Boolean);
  const totalScanned = isPreparsed ? raw.items.length : (raw.messages || []).length;
  if (args.onlyOld) items = items.filter((it) => it.isOldFormat);
  if (args.limit > 0) items = items.slice(-args.limit);

  console.log(`[scan] ${items.length} post ditemukan dari ${totalScanned} pesan (chat: ${chatId || "-"})`);

  // Cache homepage listings for live rating lookup when --fetch-stats is enabled.
  const homeStats = new Map();
  if (args.fetchStats) {
    for (const host of new Set(items.map((it) => it.post.host))) {
      try {
        const hr = await fetchText(`https://${host}/`);
        if (hr.ok) {
          for (const p of parseListingHtml(hr.html, `https://${host}/`)) {
            homeStats.set(`${host}:${p.id}`, { rating: p.rating || "", likes: p.likes || "" });
          }
        }
      } catch (err) {
        console.warn(`[warn] gagal fetch homepage ${host}:`, err.message);
      }
    }
  }

  let edited = 0;
  let skipped = 0;
  let failed = 0;

  for (const item of items) {
    let post = { ...item.post };
    if (args.fetchStats) {
      const hs = homeStats.get(`${post.host}:${post.id}`);
      if (hs?.rating) post.rating = pickBetterRating(post.rating, hs.rating);
      if (hs?.likes) post.likes = hs.likes;
      const hostCookie =
        post.host.includes("idolfake") ? process.env.IDOLFAKE_COOKIE || "" : process.env.IDOLFAP_COOKIE || "";
      try {
        const dr = await fetchText(post.detail_url, `https://${post.host}/`, hostCookie);
        if (dr.ok) {
          post = enrichPostFromDetail(post, dr.html, post.detail_url, dr.status);
          const ds = extractStatsFromHtml(dr.html);
          if (ds.rating) post.rating = pickBetterRating(post.rating, ds.rating);
          if (ds.likes) post.likes = ds.likes;
        }
      } catch (err) {
        console.warn(`[warn] gagal fetch detail ${post.detail_url}:`, err.message);
      }
    }

    const hasButton = /^https?:\/\//i.test(post.detail_url || "");
    const replyMarkup = hasButton
      ? { inline_keyboard: [[{ text: "↗️ Buka Postingan", url: post.detail_url }]] }
      : undefined;
    const opts = { includeLink: !hasButton, now: item.sentDate, extraNote: item.extraNote || "" };
    const newText = item.hasMedia
      ? buildCaptionSafe(post, item.matchedTags || [], opts)
      : buildPostMessage(post, item.matchedTags || [], opts);

    if (args.dryRun) {
      console.log(`--- msg #${item.messageId} (${item.hasMedia ? "caption" : "text"}) ---\n${newText}\n`);
      edited++;
      continue;
    }

    const res = item.hasMedia
      ? await tgCall(baseApi, "editMessageCaption", {
          chat_id: chatId,
          message_id: item.messageId,
          caption: newText,
          parse_mode: "HTML",
          ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
        })
      : await tgCall(baseApi, "editMessageText", {
          chat_id: chatId,
          message_id: item.messageId,
          text: newText,
          parse_mode: "HTML",
          disable_web_page_preview: false,
          ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
        });

    if (res.ok) {
      edited++;
      console.log(`[edited] msg #${item.messageId} -> ${post.host} #${post.id}`);
    } else if (/message is not modified/i.test(String(res.data?.description || ""))) {
      skipped++;
      console.log(`[unchanged] msg #${item.messageId}`);
    } else {
      failed++;
      console.error(`[fail] msg #${item.messageId}: ${res.data?.description || res.status}`);
    }
    await sleep(args.delayMs);
  }

  console.log(`[done] edited=${edited} skipped=${skipped} failed=${failed}`);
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
