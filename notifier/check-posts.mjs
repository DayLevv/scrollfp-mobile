#!/usr/bin/env node
/**
 * ScrollFp 24/7 Post Notifier (zero-dependency Node.js 20+)
 * Checks idolfap.com & idolfake.org for new posts (public/unlock, locked/exclusive, unpublic/private),
 * supports tag/idol filtering & live Telegram bot commands, and sends notifications to Telegram.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const TAG_NOISE_RE =
  /^(?:report|upload|terms|contacts?|home|news|follow|gallery|idols?|japanese|account|login|register|signup|help|en|id|next|prev|back|more|share|like|unlike|fav|save|comment|comments|video|videos|photo|photos|image|images|all|new|top|hot|best|exclusive content|profile|view profile|go to profile|creator(?:'s)? profile|author(?:'s)? profile|user(?:'s)? profile)$/i;

const UNPUBLIC_RE =
  /\b(?:unpubli(?:sh|shed|c|ked)|not\s+published|hidden\s+post|draft\s+post|private\s+(?:content|post|video|gallery))\b|hides?\s+this\s+(?:image|video|post)\s+from\s+public\s+view/i;

const LOCKED_RE =
  /\b(?:exclusive\s+content|access\s+to\s+hidden\s+materials|members[- ]only|premium[- ]only|vip[- ]only|paywall|locked\s+content|subscriber[- ]only)\b|subscribe\s+to\s+(?:view|unlock|watch)|(?:class|id)=["'][^"']*\b(?:icon-lock|fa-lock|is-locked|tag-locked|post-locked|exclusive-badge|locked-badge|lock-overlay|private-badge|unpublic-badge)\b/i;

const STATUS_META = {
  public: { emoji: "🔓", label: "Publik" },
  locked: { emoji: "🔒", label: "Terkunci" },
  unpublic: { emoji: "👁‍🗨", label: "Unpublik" },
};

function parseArgs(argv) {
  const args = {
    config: "notifier/config.json",
    state: "notifier/state.json",
    dryRun: false,
    writeState: false,
    sendLatest: process.env.SEND_LATEST === "true",
    syncHomepage: process.env.SYNC_HOMEPAGE === "true",
    testAlert: process.env.TEST_ALERT === "true",
    sendDigest: process.env.SEND_DIGEST === "true",
    digestHours: Math.max(1, Math.min(336, parseInt(process.env.DIGEST_HOURS || "24", 10) || 24)),
    reportChatId: String(process.env.REPORT_CHAT_ID || "").trim().replace(/\s+/g, ""),
    progressMsgId: Number(process.env.PROGRESS_MSG_ID || 0) || 0,
    refreshPost: String(process.env.REFRESH_POST || "").trim(),
    fixtures: {},
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--config" && argv[i + 1]) args.config = argv[++i];
    else if (a === "--state" && argv[i + 1]) args.state = argv[++i];
    else if (a === "--dry-run") args.dryRun = true;
    else if (a === "--write-state") args.writeState = true;
    else if (a === "--send-latest") args.sendLatest = true;
    else if (a === "--sync-homepage") args.syncHomepage = true;
    else if (a === "--test-alert") args.testAlert = true;
    else if (a === "--digest") args.sendDigest = true;
    else if (a === "--digest-hours" && argv[i + 1]) args.digestHours = Math.max(1, Math.min(336, parseInt(argv[++i], 10) || 24));
    else if (a === "--report-chat-id" && argv[i + 1]) args.reportChatId = argv[++i];
    else if (a === "--progress-msg-id" && argv[i + 1]) args.progressMsgId = Number(argv[++i]) || 0;
    else if (a === "--refresh-post" && argv[i + 1]) args.refreshPost = argv[++i];
    else if (a === "--fixture" && argv[i + 1]) {
      const pair = argv[++i];
      const eq = pair.indexOf("=");
      if (eq > 0) args.fixtures[pair.slice(0, eq).toLowerCase()] = pair.slice(eq + 1);
    }
  }
  return args;
}

function readJson(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (err) {
    console.warn(`[warn] Gagal baca JSON ${filePath}:`, err.message);
    return fallback;
  }
}

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + "\n", "utf8");
}

function cleanTelegramToken(raw) {
  let t = String(raw || "").trim().replace(/\s+/g, "");
  t = t.replace(/^https?:\/\/api\.telegram\.org\/bot/i, "");
  t = t.replace(/^bot(?=\d+:)/i, "");
  return t;
}

function buildTelegramApi(rawToken, rawChatId) {
  const token = cleanTelegramToken(rawToken);
  const chatId = String(rawChatId || "").trim().replace(/\s+/g, "");
  if (!token || !chatId) return null;
  return { token, chatId, baseApi: `https://api.telegram.org/bot${token}` };
}

function buildFlatWatchlistFromPrefs(extPrefs) {
  const out = new Set();
  const addTerm = (raw) => {
    const s = String(raw || "").trim().toLowerCase();
    if (!s) return;
    if (s.includes("·")) {
      for (const part of s.split("·")) {
        const p = part.trim();
        if (p.length >= 2) out.add(p);
      }
    } else if (s.length >= 2) {
      out.add(s);
    }
  };
  for (const key of ["watchlist", "watchGroups", "watchMembers", "watchCreators"]) {
    if (Array.isArray(extPrefs[key])) {
      for (const item of extPrefs[key]) addTerm(item);
    }
  }
  return [...out];
}

function isTokenAuthError(status, description = "") {
  return status === 401 || status === 404 || /unauthorized|not found|invalid token/i.test(String(description));
}

function humanizeTgError(status, description = "") {
  const desc = String(description || "").trim();
  if (status === 401 || /unauthorized/i.test(desc)) return `Token Telegram ditolak/revoked (HTTP ${status})`;
  if (status === 404 || /^not found$/i.test(desc)) return `Token Telegram tidak valid / salah format (HTTP ${status})`;
  if (/chat not found/i.test(desc)) return `Chat ID tidak ditemukan — pastikan bot sudah di-/start atau jadi admin`;
  if (/conflict/i.test(desc)) return `Konflik getUpdates (webhook aktif atau bot dipakai 2 proses)`;
  return desc ? `${desc} (HTTP ${status})` : `Telegram HTTP ${status}`;
}

function classifyAlertCategory(key, title, detail) {
  const hay = `${key} ${title} ${detail}`.toLowerCase();
  if (/cloudflare|challenge|__cf_chl/.test(hay)) return "🧱 CLOUDFLARE CHALLENGE";
  if (/token|401|404|revoked|unauthorized/.test(hay)) return "🔑 TOKEN BOT BERMASALAH";
  if (/0 post|struktur html|html berubah|cookie/.test(hay)) return "🧩 STRUKTUR HTML / COOKIE";
  if (/fatal/.test(hay)) return "💥 FATAL ERROR";
  if (/http 5|fetch gagal|timeout|econn|enotfound/.test(hay)) return "🌐 SERVER / KONEKSI ERROR";
  return "⚠️ ERROR SISTEM";
}

async function sendAlert(alertBot, state, key, title, detail, cooldownMs, cooldownHours) {
  if (!alertBot) return false;
  if (!state.alertCooldowns || typeof state.alertCooldowns !== "object") state.alertCooldowns = {};
  const now = Date.now();
  const lastAt = Number(state.alertCooldowns[key] || 0);
  if (lastAt && now - lastAt < cooldownMs) {
    console.log(`[alert-throttled] ${key}`);
    return false;
  }
  const category = classifyAlertCategory(key, title, detail);
  const text = [
    `🚨 <b>Scroll Fap Alert</b>`,
    `<b>${category}</b>  ·  <code>${escapeHtml(title)}</code>`,
    "",
    `<blockquote>${escapeHtml(detail)}</blockquote>`,
    "",
    `<i>🕒 ${escapeHtml(formatWibTime(new Date(now)))} · cooldown ${cooldownHours} jam</i>`,
  ].join("\n");
  try {
    const r = await tgCall(alertBot.baseApi, "sendMessage", {
      chat_id: alertBot.chatId,
      text,
      parse_mode: "HTML",
      disable_web_page_preview: true,
    });
    if (r.ok) {
      state.alertCooldowns[key] = now;
      console.log(`[alert-sent] ${key}`);
      return true;
    }
    console.error(`[alert-fail] ${key}: ${humanizeTgError(r.status, r.data?.description)}`);
  } catch (err) {
    console.error(`[alert-fail] ${key}:`, err.message);
  }
  return false;
}

async function checkBotTokenHealth(label, bot, alertBot, state, cooldownMs, cooldownHours) {
  if (!bot) return { ok: true, skipped: true };
  try {
    const res = await tgCall(bot.baseApi, "getMe", {});
    if (res.ok) {
      const key = `token:${label.toLowerCase()}`;
      if (state.alertCooldowns && state.alertCooldowns[key]) {
        delete state.alertCooldowns[key];
      }
      return { ok: true, username: res.data?.result?.username || "" };
    }
    const reason = humanizeTgError(res.status, res.data?.description);
    console.error(`[health] Bot ${label} bermasalah: ${reason}`);
    if (alertBot && alertBot.token !== bot.token) {
      await sendAlert(
        alertBot,
        state,
        `token:${label.toLowerCase()}`,
        `Bot ${label}`,
        `${reason}. Segera perbarui secret token di GitHub Actions.`,
        cooldownMs,
        cooldownHours,
      );
    }
    return { ok: false, error: reason };
  } catch (err) {
    console.error(`[health] Bot ${label} gagal dicek:`, err.message);
    return { ok: false, error: err.message };
  }
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function decodeEntities(str) {
  return String(str || "")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      try {
        return String.fromCodePoint(parseInt(hex, 16));
      } catch {
        return _;
      }
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      try {
        return String.fromCodePoint(parseInt(dec, 10));
      } catch {
        return _;
      }
    })
    .replace(/&nbsp;/gi, " ")
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&");
}

function stripTags(html) {
  return decodeEntities(
    String(html || "")
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim();
}

function getAttr(tagHtml, name) {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i");
  const m = String(tagHtml || "").match(re);
  if (!m) return "";
  return decodeEntities(m[1] ?? m[2] ?? m[3] ?? "").trim();
}

function toAbs(rawUrl, baseUrl) {
  const u = String(rawUrl || "").trim();
  if (!u || /^data:|^javascript:|^blob:|^#/i.test(u)) return "";
  try {
    return new URL(u, baseUrl).href;
  } catch {
    return "";
  }
}

function shortHash(str) {
  let h = 2166136261;
  const s = String(str || "");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

function isCloudflareChallenge(status, headers, html) {
  const mitigated = String(headers?.get?.("cf-mitigated") || "").toLowerCase();
  if (mitigated.includes("challenge")) return true;
  if (status === 403 || status === 503 || status === 429) {
    if (
      /just a moment\.\.\.|checking your browser|cf-browser-verification|attention required!\s*\|\s*cloudflare|__cf_chl_/i.test(
        html || "",
      )
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Extracts balanced HTML blocks for a given opening regex (e.g. <article ...>).
 */
function extractBalancedBlocks(html, tagName, openFilter) {
  const blocks = [];
  const lower = html.toLowerCase();
  const openToken = `<${tagName}`;
  const closeToken = `</${tagName}>`;
  let cursor = 0;

  while (cursor < html.length) {
    const start = lower.indexOf(openToken, cursor);
    if (start === -1) break;
    const afterName = html[start + openToken.length];
    if (afterName && !/[\s>]/.test(afterName)) {
      cursor = start + openToken.length;
      continue;
    }
    const openEnd = html.indexOf(">", start);
    if (openEnd === -1) break;
    const openTag = html.slice(start, openEnd + 1);
    if (openFilter && !openFilter(openTag)) {
      cursor = openEnd + 1;
      continue;
    }

    let depth = 1;
    let scan = openEnd + 1;
    let blockEnd = -1;
    while (scan < html.length && depth > 0) {
      const nextOpen = lower.indexOf(openToken, scan);
      const nextClose = lower.indexOf(closeToken, scan);
      if (nextClose === -1) break;
      if (nextOpen !== -1 && nextOpen < nextClose) {
        const ch = html[nextOpen + openToken.length];
        if (!ch || /[\s>]/.test(ch)) {
          depth++;
        }
        scan = nextOpen + openToken.length;
      } else {
        depth--;
        if (depth === 0) {
          blockEnd = nextClose + closeToken.length;
          break;
        }
        scan = nextClose + closeToken.length;
      }
    }

    if (blockEnd === -1) {
      cursor = openEnd + 1;
      continue;
    }
    blocks.push({ openTag, html: html.slice(start, blockEnd) });
    cursor = blockEnd;
  }
  return blocks;
}

export function extractTagsFromHtml(html, baseUrl, restrictToMain = false) {
  let scope = String(html || "");
  if (restrictToMain) {
    scope = scope
      .replace(/<header[\s\S]*?<\/header>/gi, " ")
      .replace(/<nav[\s\S]*?<\/nav>/gi, " ")
      .replace(/<footer[\s\S]*?<\/footer>/gi, " ")
      .replace(/<aside[\s\S]*?<\/aside>/gi, " ");
  }

  const seen = new Set();
  const authorTags = [];
  const otherTags = [];

  // Prefer explicit tag containers first when parsing detail pages.
  const chunks = [];
  const tagContainerRe =
    /<(?:div|ul|p|section|span)[^>]*class=["'][^"']*(?:post-tags|tag-list|\btags\b)[^"']*["'][^>]*>([\s\S]*?)<\/(?:div|ul|p|section|span)>/gi;
  let cm;
  while ((cm = tagContainerRe.exec(scope)) !== null) {
    chunks.push(cm[1]);
  }
  chunks.push(scope);

  const anchorRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  for (const chunk of chunks) {
    const isContainer = chunk !== scope;
    anchorRe.lastIndex = 0;
    let m;
    while ((m = anchorRe.exec(chunk)) !== null) {
      const attrs = m[1];
      const hrefRaw = getAttr(attrs, "href");
      const href = toAbs(hrefRaw, baseUrl);
      const isTagHref =
        /\/(?:tags?|idol|group|author|creator|user|u|category|genre|model|label)\//i.test(hrefRaw || href);
      if (!isContainer && !isTagHref) continue;

      const label = stripTags(m[2]);
      if (!label || label.length < 2 || label.length > 36) continue;
      if (/^\d+$/.test(label) || TAG_NOISE_RE.test(label)) continue;

      const key = label.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);

      const cls = `${getAttr(attrs, "class")} ${getAttr(attrs, "style")}`;
      const isAuthor =
        /\/(?:user|author|creator|profile|u|uploader|member|channel)\//i.test(href) ||
        /\b(?:author|creator|owner|uploader|verified|gold|yellow|vip|highlight|is-author)\b/i.test(cls) ||
        /#(?:f59e0b|fbbf24|eab308|facc15|ffd|ff0)|yellow|gold/i.test(cls);

      const entry = { label, url: href, isAuthor };
      if (isAuthor) authorTags.push(entry);
      else otherTags.push(entry);
    }
  }
  return [...authorTags, ...otherTags];
}

function mergeTags(baseTags, extraTags) {
  const seen = new Set();
  const authors = [];
  const others = [];
  for (const t of [...(baseTags || []), ...(extraTags || [])]) {
    if (!t || !t.label) continue;
    const label = String(t.label).trim();
    const key = label.toLowerCase();
    if (!label || seen.has(key)) continue;
    seen.add(key);
    const entry = { label, url: t.url || "", isAuthor: Boolean(t.isAuthor) };
    if (entry.isAuthor) authors.push(entry);
    else others.push(entry);
  }
  return [...authors, ...others];
}

export function enrichTitleFromTags(rawTitle, tags, id) {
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
    /^(?:nude|sex|hot|fake|solo|selfie|cute|video|photo|gallery|pic|pics|set|fucking|blowjob|titjob|boobs|tits|ass|pussy|shows?\s+(?:boobs|tits|ass|pussy)|no\s+title|untitled)$/i.test(
      title,
    ) ||
    (title.length <= 12 && !title.includes("-") && !title.includes(" "));

  if (!isGeneric) return title;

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

export function detectPostStatus(html, httpStatus = 200) {
  const cleaned = String(html || "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<header[\s\S]*?<\/header>/gi, " ")
    .replace(/<nav[\s\S]*?<\/nav>/gi, " ")
    .replace(/<footer[\s\S]*?<\/footer>/gi, " ")
    .replace(/<aside[\s\S]*?<\/aside>/gi, " ");
  if (httpStatus === 401 || httpStatus === 403 || httpStatus === 410) {
    return { status: "unpublic", reason: `HTTP ${httpStatus}` };
  }
  const text = stripTags(cleaned);
  if (UNPUBLIC_RE.test(text) || /class=["'][^"']*\b(?:unpublic|unpublished|is-private|post-private|private-post)\b/i.test(cleaned)) {
    return { status: "unpublic", reason: "Konten privat / tidak dipublikasikan" };
  }
  if (LOCKED_RE.test(cleaned) || LOCKED_RE.test(text)) {
    return { status: "locked", reason: "Konten eksklusif / terkunci" };
  }
  return { status: "public", reason: "" };
}

function pickImgUrlFromHtml(html, baseUrl) {
  const imgRe = /<img\b[^>]*>/gi;
  let m;
  while ((m = imgRe.exec(html)) !== null) {
    const tag = m[0];
    const candidates = [
      getAttr(tag, "data-src"),
      getAttr(tag, "data-original"),
      getAttr(tag, "data-lazy-src"),
      getAttr(tag, "data-thumb"),
      getAttr(tag, "data-full-url"),
      getAttr(tag, "src"),
    ];
    for (const c of candidates) {
      const abs = toAbs(c, baseUrl);
      if (abs && !/blank\.|placeholder|spinner|loading\.gif/i.test(abs)) return abs;
    }
  }
  const posterMatch = html.match(/<video\b[^>]*\bposter\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
  if (posterMatch) {
    return toAbs(posterMatch[1] || posterMatch[2], baseUrl);
  }
  return "";
}

function extractMetaContent(html, propOrName) {
  const re = new RegExp(
    `<meta\\b[^>]*(?:property|name)=["']${propOrName}["'][^>]*content=["']([^"']*)["'][^>]*>`,
    "i",
  );
  const m = String(html || "").match(re);
  if (m) return decodeEntities(m[1]).trim();
  const reRev = new RegExp(
    `<meta\\b[^>]*content=["']([^"']*)["'][^>]*(?:property|name)=["']${propOrName}["'][^>]*>`,
    "i",
  );
  const mr = String(html || "").match(reRev);
  return mr ? decodeEntities(mr[1]).trim() : "";
}

function pickBetterRating(current, candidate) {
  const cur = String(current || "").trim();
  const next = String(candidate || "").trim();
  if (!next) return cur;
  if (!cur) return next;
  const curIsDec = cur.includes(".");
  const nextIsDec = next.includes(".");
  // Prefer decimal score (e.g. 4.32) over bare integer (e.g. 3) from vote wrappers.
  if (curIsDec && !nextIsDec) return cur;
  return next;
}

export function extractStatsFromHtml(html) {
  const raw = String(html || "");
  let rating = "";
  let likes = "";

  // 1. Explicit data attributes (highest precision — exact site score, supports negative & >10)
  const dr = raw.match(/\bdata-(?:rating|score)\s*=\s*["'](-?\d+(?:\.\d{1,2})?)["']/i);
  if (dr) rating = dr[1];
  const dl = raw.match(/\bdata-(?:likes?|like-count|favs?|fav-count|votes?|upvotes?)\s*=\s*["'](\d{1,7})["']/i);
  if (dl) likes = dl[1];

  // 2. Rating / score elements (prefer decimal e.g. 4.32, 18.75, -1.5 over whole integer!)
  if (!rating || !rating.includes(".")) {
    const rRe =
      /class=["'][^"']*\b(?:rating|score|vote-score|post-rating|post-score|rate|rating-value|post-votes-rating)\b[^"']*["'][^>]*>([\s\S]{0,80}?)<\/[a-z]+>/gi;
    let rm;
    while ((rm = rRe.exec(raw)) !== null) {
      const txt = stripTags(rm[1]).match(/(-?\d+(?:\.\d{1,2})?)/);
      if (txt && Number.isFinite(Number(txt[1])) && Math.abs(Number(txt[1])) < 100000) {
        rating = pickBetterRating(rating, txt[1]);
        if (rating.includes(".")) break;
      }
    }
  }
  // Fallback: idolfap-style vote bar decimal number (e.g. arrow-up + 4.32 / 14.85 / -2.1)
  if (!rating || !rating.includes(".")) {
    const vMatch = raw.match(
      /(?:vote|rate|up|arrow-up|icon-up|thumbs-up)[^>]*>[\s\S]{0,100}?(-?\d{1,5}\.\d{1,2})\b/i,
    );
    if (vMatch && Number.isFinite(Number(vMatch[1]))) {
      rating = pickBetterRating(rating, vMatch[1]);
    }
  }

  // 3. Like / favorite / upvote count elements
  if (!likes) {
    const lMatch = raw.match(
      /class=["'][^"']*\b(?:like-count|likes-count|likes|fav-count|favorites-count|upvote-count|votes-count|post-likes)\b[^"']*["'][^>]*>([\s\S]{0,60}?)<\/[a-z]+>/i,
    );
    if (lMatch) {
      const txt = stripTags(lMatch[1]).match(/\b(\d{1,6})\b/);
      if (txt) likes = txt[1];
    }
  }
  if (!likes) {
    const lBtn = raw.match(
      /(?:icon-heart|fa-heart|btn-like|post-like|like-btn|heart)[^>]*>[\s\S]{0,60}?\b(\d{1,6})\b/i,
    );
    if (lBtn) likes = lBtn[1];
  }

  return { rating, likes };
}

export function parseListingHtml(html, pageUrl) {
  const host = new URL(pageUrl).hostname.replace(/^www\./i, "");
  let blocks = extractBalancedBlocks(html, "article", (openTag) =>
    /\bpost\b|data-id=/i.test(openTag),
  );
  if (blocks.length === 0) {
    blocks = extractBalancedBlocks(html, "article");
  }
  if (blocks.length === 0) {
    blocks = extractBalancedBlocks(html, "div", (openTag) =>
      /class=["'][^"']*\b(?:post|post-item|gallery-item|video-item)\b[^"']*["']/i.test(openTag) &&
      /data-id=|class=["'][^"']*\b(?:post-item|gallery-item|video-item)\b/i.test(openTag),
    );
  }

  const seen = new Set();
  const posts = [];

  for (const block of blocks) {
    const { openTag, html: card } = block;
    // Prefer .post-details-left anchor, else /post/|/video/|/gallery/ anchor.
    let rawHref = "";
    let title = "";

    const leftMatch = card.match(
      /class=["'][^"']*post-details-left[^"']*["'][^>]*>[\s\S]*?<a\b([^>]*)>([\s\S]*?)<\/a>/i,
    );
    if (leftMatch) {
      rawHref = getAttr(leftMatch[1], "href");
      title = stripTags(leftMatch[2]);
    }
    if (!rawHref) {
      const linkRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
      let lm;
      while ((lm = linkRe.exec(card)) !== null) {
        const href = getAttr(lm[1], "href");
        if (/\/(?:post|posts|video|videos|gallery|galleries|photo|p)\//i.test(href)) {
          rawHref = href;
          if (!title) title = stripTags(lm[2]) || getAttr(lm[1], "title");
          break;
        }
      }
    }
    if (!rawHref) {
      const firstAnchor = card.match(/<a\b([^>]*)>([\s\S]*?)<\/a>/i);
      if (firstAnchor) {
        rawHref = getAttr(firstAnchor[1], "href");
        if (!title) title = stripTags(firstAnchor[2]) || getAttr(firstAnchor[1], "title");
      }
    }

    const detailUrl = toAbs(rawHref, pageUrl);
    const thumb = pickImgUrlFromHtml(card, pageUrl);

    let id = getAttr(openTag, "data-id");
    if (!id) {
      const idAttr = getAttr(openTag, "id").match(/(\d{2,})/);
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
      id = `${host.split(".")[0]}-${shortHash(detailUrl)}`;
    }
    if (!id || seen.has(id) || (!thumb && !detailUrl)) continue;
    seen.add(id);

    const isVideo = /\b(?:icon-video|video-icon|fa-video|fa-play|video-badge)\b|data-type=["']video["']/i.test(card);
    const isPicture =
      /\b(?:icon-picture|icon-image|icon-photo|icon-gallery|fa-image|fa-photo|fa-camera)\b|data-type=["'](?:gallery|photo|image)["']/i.test(
        card,
      );

    let mediaCount;
    const countMatch = card.match(/class=["'][^"']*post-details-set[^"']*["'][^>]*>([\s\S]*?)<\/[a-z]+>/i);
    if (countMatch) {
      const digits = stripTags(countMatch[1]).replace(/\D+/g, "");
      if (digits) mediaCount = Number(digits);
    }

    let mediaKind = "video";
    if (isPicture || (!isVideo && mediaCount && mediaCount > 1)) {
      mediaKind = "gallery";
    } else if (!isVideo && /gallery|album|photo|pic|set/i.test(rawHref)) {
      mediaKind = "gallery";
    }

    if (!title) {
      const altMatch = card.match(/<img\b[^>]*\balt\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
      if (altMatch) title = decodeEntities(altMatch[1] || altMatch[2]).trim();
    }
    if (!title) title = id;

    const tags = extractTagsFromHtml(card, pageUrl, false);
    const { status, reason } = detectPostStatus(card, 200);
    const stats = extractStatsFromHtml(card);
    const finalDetailUrl = detailUrl || toAbs(`/post/${id}/`, pageUrl);

    posts.push({
      id: String(id),
      host,
      title: enrichTitleFromTags(title, tags, id),
      media_kind: mediaKind,
      media_count: mediaCount && mediaCount > 0 ? mediaCount : 1,
      thumbnail_url: thumb,
      detail_url: finalDetailUrl,
      tags,
      status,
      status_reason: reason,
      rating: stats.rating,
      likes: stats.likes,
    });
  }

  return posts;
}

export function extractAllVideoUrlsFromHtml(html, detailUrl) {
  const rawHtml = String(html || "");
  const unescaped = rawHtml.replace(/\\\//g, "/").replace(/&amp;/g, "&");
  const isMedia = (u) => /\.(?:mp4|webm|m4v|m3u8)(?:[?#]|$)/i.test(u) && !/preview|thumb|sprite/i.test(u);
  const seen = new Set();
  const urls = [];
  const add = (raw) => {
    const abs = toAbs(raw, detailUrl);
    if (!abs || seen.has(abs) || !isMedia(abs)) return;
    seen.add(abs);
    urls.push(abs);
  };

  // 1. <video> / <source> tags inside post media
  const tagRe = /<(?:video|source)\b[^>]*>/gi;
  let m;
  while ((m = tagRe.exec(rawHtml)) !== null) {
    const tag = m[0];
    for (const attr of ["src", "data-src", "data-video-src"]) {
      add(getAttr(tag, attr));
    }
  }

  // 2. OpenGraph / Twitter video meta
  for (const prop of ["og:video", "og:video:url", "og:video:secure_url", "twitter:player:stream"]) {
    add(extractMetaContent(rawHtml, prop));
  }

  // 3. Full /files/src/... video scan (catches lazy/JS-rendered multi-video posts!)
  const srcVidRe =
    /(?:https?:)?\/\/[^"'\s<>\\]+\/files\/src\/[^"'\s<>\\]+\.(?:mp4|webm|m4v|m3u8)(?:\?[^"'\s<>\\]*)?|\/files\/src\/[^"'\s<>\\]+\.(?:mp4|webm|m4v|m3u8)(?:\?[^"'\s<>\\]*)?/gi;
  while ((m = srcVidRe.exec(unescaped)) !== null) {
    add(m[0]);
  }

  // 4. Fallback scan if still empty
  if (urls.length === 0) {
    const urlRe = /(?:https?:)?\/\/[^"'\s<>\\]+\.(?:mp4|webm|m4v|m3u8)(?:\?[^"'\s<>\\]*)?|\/[^"'\s<>\\]+\.(?:mp4|webm|m4v|m3u8)(?:\?[^"'\s<>\\]*)?/gi;
    while ((m = urlRe.exec(unescaped)) !== null) add(m[0]);
  }
  return urls;
}

export function extractVideoUrlFromHtml(html, detailUrl) {
  return extractAllVideoUrlsFromHtml(html, detailUrl)[0] || "";
}

export function extractGalleryUrlsFromHtml(html, detailUrl, expectedCount = 0) {
  const rawHtml = String(html || "");
  const unescaped = rawHtml.replace(/\\\//g, "/").replace(/&amp;/g, "&");
  const seen = new Set();
  const urls = [];
  const isNoise = (u) => /\/thumb\/|avatar|emoji|icon|sprite|logo|pixel|spacer|1x1|blank\.|placeholder|loading\.gif/i.test(u);
  const add = (raw) => {
    const abs = toAbs(raw, detailUrl);
    if (!abs || seen.has(abs) || isNoise(abs)) return;
    seen.add(abs);
    urls.push(abs);
  };

  // 1. Balanced scoped post media containers (handles nested divs cleanly!)
  const mediaBlocks = [
    ...extractBalancedBlocks(rawHtml, "div", (openTag) =>
      /class=["'][^"']*(?:post-media-item|post-media|post-gallery|swiper-slide|carousel-item|slider-item)[^"']*["']/i.test(openTag),
    ),
    ...extractBalancedBlocks(rawHtml, "section", (openTag) =>
      /class=["'][^"']*(?:post-media|post-gallery)[^"']*["']/i.test(openTag),
    ),
  ];
  for (const block of mediaBlocks) {
    const chunk = block.html;
    const aRe = /<a\b[^>]*>/gi;
    let am;
    while ((am = aRe.exec(chunk)) !== null) {
      const href = getAttr(am[0], "href");
      if (/\.(?:jpg|jpeg|png|webp|gif|avif)(?:[?#]|$)/i.test(href)) add(href);
    }
    const iRe = /<img\b[^>]*>/gi;
    let im;
    while ((im = iRe.exec(chunk)) !== null) {
      const tag = im[0];
      for (const attr of ["data-full-url", "data-full", "data-big", "data-image", "data-original", "data-src", "data-lazy-src", "data-href", "src"]) {
        const val = getAttr(tag, attr);
        if (val && !/\/thumb\//i.test(val)) add(val);
      }
      const ss = getAttr(tag, "data-srcset") || getAttr(tag, "srcset");
      if (ss) {
        const first = ss.split(",")[0]?.trim().split(/\s+/)[0];
        if (first && !/\/thumb\//i.test(first)) add(first);
      }
    }
  }

  // 2. Full-res /files/src/... scan if scoped empty or shorter than expectedCount
  if (urls.length === 0 || (expectedCount > 1 && urls.length < expectedCount)) {
    const srcRe =
      /(?:https?:)?\/\/[^"'\s<>\\]+\/files\/src\/[^"'\s<>\\]+\.(?:jpg|jpeg|png|webp|gif|avif)(?:\?[^"'\s<>\\]*)?|\/files\/src\/[^"'\s<>\\]+\.(?:jpg|jpeg|png|webp|gif|avif)(?:\?[^"'\s<>\\]*)?/gi;
    let sm;
    while ((sm = srcRe.exec(unescaped)) !== null) add(sm[0]);
  }

  // 3. <noscript> fallback
  if (urls.length === 0 || (expectedCount > 1 && urls.length < expectedCount)) {
    const nsRe = /<noscript\b[^>]*>([\s\S]*?)<\/noscript>/gi;
    let nm;
    while ((nm = nsRe.exec(rawHtml)) !== null) {
      const imgRe = /(?:src|data-src)\s*=\s*["']([^"']+\.(?:jpg|jpeg|png|webp|gif|avif)(?:\?[^"']*)?)["']/gi;
      let im;
      while ((im = imgRe.exec(nm[1])) !== null) add(im[1]);
    }
  }

  return urls;
}

function parseIsoTimestamp(raw) {
  let s = String(raw || "").trim();
  if (!s) return "";
  // Normalize "YYYY-MM-DD HH:MM:SS" to UTC ISO if no timezone offset is present.
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2})?$/.test(s)) {
    s = s.replace(" ", "T");
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(s)) s += ":00";
    s += "Z";
  }
  const ms = Date.parse(s);
  if (!Number.isFinite(ms)) return "";
  const year = new Date(ms).getUTCFullYear();
  if (year < 2010 || year > 2100) return "";
  return new Date(ms).toISOString();
}

function parseRelativeTimestamp(raw, nowMs = Date.now()) {
  const m = String(raw || "").match(
    /\b(\d+)\s*(sec(?:ond)?s?|min(?:ute)?s?|hours?|hrs?|days?|weeks?|months?|years?)\s+ago\b/i,
  );
  if (!m) return "";
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n < 0) return "";
  const unit = m[2].toLowerCase();
  let ms = 0;
  if (unit.startsWith("sec")) ms = n * 1000;
  else if (unit.startsWith("min")) ms = n * 60 * 1000;
  else if (unit.startsWith("h")) ms = n * 3600 * 1000;
  else if (unit.startsWith("d")) ms = n * 86400 * 1000;
  else if (unit.startsWith("w")) ms = n * 7 * 86400 * 1000;
  else if (unit.startsWith("mo")) ms = n * 30 * 86400 * 1000;
  else if (unit.startsWith("y")) ms = n * 365 * 86400 * 1000;
  return new Date(nowMs - ms).toISOString();
}

export function extractPublishedAtFromHtml(html) {
  const src = String(html || "");
  if (!src) return "";
  // Site-specific exact timestamp (e.g. idolfap/idolfake: <div class="post-date-inside" data-date-short="2026-12-28 18:28:37">December 29</div>)
  const exactDataDateRe = /\bdata-(?:date-short|date-full|date-long|date-iso|published|created|upload(?:ed)?|date)(?:-[a-z]+)?\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
  let edm;
  while ((edm = exactDataDateRe.exec(src)) !== null) {
    const iso = parseIsoTimestamp(edm[1] || edm[2]);
    if (iso) return iso;
  }
  const metaKeys = [
    "article:published_time",
    "og:article:published_time",
    "video:release_date",
    "datePublished",
    "uploadDate",
    "pubdate",
    "publishdate",
    "published_time",
    "date",
  ];
  for (const key of metaKeys) {
    const val = extractMetaContent(src, key);
    const iso = parseIsoTimestamp(val);
    if (iso) return iso;
  }
  const jsonLdRe = /"(?:datePublished|uploadDate|dateCreated)"\s*:\s*"([^"]+)"/i;
  const jm = src.match(jsonLdRe);
  if (jm) {
    const iso = parseIsoTimestamp(jm[1]);
    if (iso) return iso;
  }
  const timeRe = /<time\b[^>]*\bdatetime\s*=\s*(?:"([^"]+)"|'([^']+)')/i;
  const tm = src.match(timeRe);
  if (tm) {
    const iso = parseIsoTimestamp(tm[1] || tm[2]);
    if (iso) return iso;
  }
  // Fallback: inner text of <time>...</time> or elements with date/upload/time class
  const taggedCandidates = [];
  const timeBodyRe = /<time\b[^>]*>([\s\S]*?)<\/time>/gi;
  let m;
  while ((m = timeBodyRe.exec(src)) !== null && taggedCandidates.length < 6) {
    taggedCandidates.push(stripTags(m[1]));
  }
  const classDateRe = /<(?:span|div|p|li|small|em|a)\b[^>]*class\s*=\s*["'][^"']*(?:date|time|upload|posted|created|added|meta-date|post-date)[^"']*["'][^>]*>([\s\S]*?)<\/(?:span|div|p|li|small|em|a)>/gi;
  while ((m = classDateRe.exec(src)) !== null && taggedCandidates.length < 15) {
    const txt = stripTags(m[1]);
    if (txt && txt.length <= 80) taggedCandidates.push(txt);
  }
  for (const text of taggedCandidates) {
    const isoDirect = parseIsoTimestamp(text);
    if (isoDirect) return isoDirect;
    const rel = parseRelativeTimestamp(text);
    if (rel) return rel;
    const isoSub = text.match(/\b(\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2})?)?)\b/);
    if (isoSub) {
      const iso = parseIsoTimestamp(isoSub[1]);
      if (iso) return iso;
    }
    const engSub = text.match(
      /\b((?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2},?\s+\d{4}(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?|\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{4}(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?)\b/i,
    );
    if (engSub) {
      const iso = parseIsoTimestamp(engSub[1]);
      if (iso) return iso;
    }
    const dmySub = text.match(/\b(\d{1,2})[./](\d{1,2})[./](\d{4})(?:\s+(\d{1,2}:\d{2}(?::\d{2})?))?\b/);
    if (dmySub) {
      const [, dd, mm, yyyy, hhmm] = dmySub;
      const iso = parseIsoTimestamp(`${yyyy}-${mm.padStart(2, "0")}-${dd.padStart(2, "0")}T${hhmm || "00:00:00"}Z`);
      if (iso) return iso;
    }
  }
  // Last-resort: relative time phrase anywhere in main page (e.g. "Uploaded 2 hours ago" / "Posted 3 days ago")
  const relPhrase = src.match(/(?:uploaded|posted|added|published|created)[^<]{0,24}\b(\d+\s*(?:sec(?:ond)?s?|min(?:ute)?s?|hours?|hrs?|days?|weeks?|months?|years?)\s+ago)\b/i);
  if (relPhrase) {
    const rel = parseRelativeTimestamp(relPhrase[1]);
    if (rel) return rel;
  }
  return "";
}

function renderProgressBar(pct) {
  const clamped = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
  const filled = Math.round(clamped / 10);
  return `${"▰".repeat(filled)}${"▱".repeat(10 - filled)}`;
}

async function editProgressMessage(radarBot, reportChatId, progressMsgId, text) {
  if (!radarBot || !reportChatId || !progressMsgId) return false;
  try {
    const r = await tgCall(radarBot.baseApi, "editMessageText", {
      chat_id: reportChatId,
      message_id: progressMsgId,
      text,
      parse_mode: "HTML",
      disable_web_page_preview: true,
    });
    return Boolean(r?.ok);
  } catch {
    return false;
  }
}

export function enrichPostFromDetail(post, detailHtml, detailUrl, httpStatus = 200) {
  const updated = { ...post };
  const detailTags = extractTagsFromHtml(detailHtml, detailUrl, true);
  if (detailTags.length > 0) {
    updated.tags = mergeTags(post.tags, detailTags);
  }
  const detailStats = extractStatsFromHtml(detailHtml);
  if (detailStats.rating) updated.rating = pickBetterRating(updated.rating, detailStats.rating);
  if (detailStats.likes) updated.likes = detailStats.likes;
  const publishedAt = extractPublishedAtFromHtml(detailHtml);
  if (publishedAt) updated.published_at = publishedAt;
  const ogTitle = extractMetaContent(detailHtml, "og:title");
  if (ogTitle && (updated.title === updated.id || updated.title.length < 4)) {
    updated.title = ogTitle.replace(/\s*[-|•]\s*(?:idolfap|idolfake).*$/i, "").trim() || updated.title;
  }
  updated.title = enrichTitleFromTags(updated.title, updated.tags, updated.id);

  if (!updated.thumbnail_url) {
    const ogImg = toAbs(extractMetaContent(detailHtml, "og:image"), detailUrl);
    if (ogImg) updated.thumbnail_url = ogImg;
  }

  const detailStatus = detectPostStatus(detailHtml, httpStatus);
  // Status order of strictness: unpublic > locked > public (don't downgrade card badge).
  const rank = { public: 0, locked: 1, unpublic: 2 };
  if (rank[detailStatus.status] >= rank[updated.status || "public"]) {
    updated.status = detailStatus.status;
    updated.status_reason = detailStatus.reason || updated.status_reason;
  }

  // Extract ALL real media URLs (both videos & full-res gallery images — preserves mixed posts!)
  const videoUrls = extractAllVideoUrlsFromHtml(detailHtml, detailUrl);
  const nonHlsVideos = videoUrls.filter((u) => !/\.m3u8(?:[?#]|$)/i.test(u));
  const galleryUrls = extractGalleryUrlsFromHtml(detailHtml, detailUrl, Number(updated.media_count) || 0);
  if (videoUrls.length > 0) {
    updated.video_urls = videoUrls;
    updated.video_url = nonHlsVideos[0] || videoUrls[0];
  }
  if (galleryUrls.length > 0) {
    updated.image_urls = galleryUrls;
  }
  const totalReal = nonHlsVideos.length + galleryUrls.length;
  if (nonHlsVideos.length > 0 && galleryUrls.length > 0) {
    updated.media_kind = "mixed";
    updated.media_count = Math.max(Number(updated.media_count) || 1, totalReal);
  } else if (nonHlsVideos.length > 0) {
    updated.media_kind = "video";
    updated.media_count = Math.max(Number(updated.media_count) || 1, nonHlsVideos.length);
  } else if (galleryUrls.length > 0) {
    updated.media_kind = "gallery";
    updated.media_count = Math.max(Number(updated.media_count) || 1, galleryUrls.length);
  }
  return updated;
}

function escapeRegex(str) {
  return String(str || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function matchWatchlist(post, watchlist) {
  const terms = (Array.isArray(watchlist) ? watchlist : [])
    .map((s) => String(s || "").trim().toLowerCase())
    .filter(Boolean);
  if (terms.length === 0) return [];

  const fields = [
    String(post?.title || ""),
    ...(Array.isArray(post?.tags) ? post.tags.map((t) => (typeof t === "string" ? t : t?.label || "")) : []),
  ]
    .map((s) => String(s || "").toLowerCase())
    .filter(Boolean);

  return terms.filter((term) => {
    const hasLatinOrDigit = /[a-z0-9]/.test(term);
    if (!hasLatinOrDigit) {
      return fields.some((f) => f.includes(term));
    }
    const re = new RegExp(`(?:^|[^a-z0-9])${escapeRegex(term)}(?:$|[^a-z0-9])`, "i");
    return fields.some((f) => re.test(f));
  });
}

export function shouldNotifyPost(post, prefs) {
  const allowedStatuses = Array.isArray(prefs.statuses) && prefs.statuses.length > 0
    ? prefs.statuses
    : ["public", "locked", "unpublic"];
  if (!allowedStatuses.includes(post.status || "public")) {
    return { notify: false, matchedTags: [] };
  }

  const matchedTags = matchWatchlist(post, prefs.watchlist);
  const mode = String(prefs.mode || "all").toLowerCase();
  if (mode === "filter" || mode === "tags" || mode === "watchlist") {
    return { notify: matchedTags.length > 0, matchedTags };
  }
  return { notify: true, matchedTags };
}

function formatWibTime(date = new Date()) {
  try {
    return (
      new Intl.DateTimeFormat("id-ID", {
        timeZone: "Asia/Jakarta",
        day: "2-digit",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false,
      })
        .format(date)
        .replace(/\./g, ":") + " WIB"
    );
  } catch {
    return date.toISOString().slice(0, 19).replace("T", " ") + " UTC";
  }
}

export function buildPostMessage(
  post,
  matchedTags = [],
  { maxTags = 12, includeLink = false, extraNote = "", now = new Date() } = {},
) {
  const meta = STATUS_META[post.status] || STATUS_META.public;
  const imgCount = Array.isArray(post.image_urls) ? post.image_urls.length : 0;
  const vidList = Array.isArray(post.video_urls)
    ? post.video_urls.filter((u) => !/\.m3u8(?:[?#]|$)/i.test(u))
    : post.video_url && !/\.m3u8(?:[?#]|$)/i.test(post.video_url)
      ? [post.video_url]
      : [];
  const vidCount = vidList.length;
  const count = Math.max(Number(post.media_count || 1), imgCount + vidCount);
  const isMixed = post.media_kind === "mixed" || (imgCount > 0 && vidCount > 0);
  const isGallery = !isMixed && post.media_kind === "gallery";
  const kindEmoji = isMixed ? "📦" : isGallery ? "🖼" : "🎬";
  const kindBadge = isMixed
    ? `MEDIA (${vidCount}V+${imgCount}F)`
    : isGallery
      ? count > 1
        ? `FOTO (${count})`
        : "FOTO"
      : count > 1
        ? `VIDEO (${count})`
        : "VIDEO";

  const rawTags = Array.isArray(post.tags) ? post.tags : [];
  const creators = rawTags
    .filter((t) => t && typeof t === "object" && t.isAuthor && t.label)
    .map((t) => escapeHtml(String(t.label).trim()))
    .filter(Boolean);
  const otherTags = rawTags
    .filter((t) => {
      if (typeof t === "string") return Boolean(t.trim());
      return Boolean(t && t.label && !t.isAuthor);
    })
    .map((t) => escapeHtml(typeof t === "string" ? t.trim() : String(t.label).trim()))
    .filter(Boolean);

  const hasFav = Array.isArray(matchedTags) && matchedTags.length > 0;
  const favNames = hasFav ? escapeHtml(matchedTags.map((t) => String(t).toUpperCase()).join(", ")) : "";
  const lines = [
    ...(hasFav ? [`💖 ━━━ <b>FAVORIT · ${favNames}</b> ━━━`] : []),
    `${kindEmoji} <b>[${escapeHtml(kindBadge)}]</b>  <b>${escapeHtml(post.title || post.id)}</b>`,
    "",
  ];

  if (post.status && post.status !== "public") {
    const reasonText = post.status_reason ? ` — ${escapeHtml(post.status_reason)}` : "";
    lines.push(
      `<blockquote>${meta.emoji} <b>${escapeHtml(meta.label)}</b>${reasonText}</blockquote>`,
      `🌐 <code>${escapeHtml(post.host)}</code>  ·  ID <code>${escapeHtml(post.id)}</code>`,
    );
  } else {
    lines.push(
      `${meta.emoji} <b>${escapeHtml(meta.label)}</b>  ·  <code>${escapeHtml(post.host)}</code>  ·  ID <code>${escapeHtml(post.id)}</code>`,
    );
  }

  if (creators.length > 0) {
    lines.push(`👤 <b>${creators.slice(0, 2).join(", ")}</b>`);
  }

  const statBits = [];
  if (post.rating) statBits.push(`⭐ Rating: <b>${escapeHtml(post.rating)}</b>`);
  if (post.likes) statBits.push(`♥ <b>${escapeHtml(post.likes)}</b>`);
  if (statBits.length > 0) {
    lines.push(statBits.join("  ·  "));
  }

  if (otherTags.length > 0 && maxTags > 0) {
    const shown = otherTags.slice(0, maxTags);
    const extra = otherTags.length - shown.length;
    lines.push(`🏷 ${shown.join(" · ")}${extra > 0 ? ` <i>(+${extra})</i>` : ""}`);
  }

  if (extraNote && !extraNote.startsWith("STATS_UPDATED:")) {
    lines.push(`<i>⚠️ ${escapeHtml(extraNote)}</i>`);
  }

  const pubMs = post.published_at ? Date.parse(post.published_at) : NaN;
  if (Number.isFinite(pubMs)) {
    lines.push(`📅 Upload: <code>${escapeHtml(formatWibTime(new Date(pubMs)))}</code>`);
  }
  lines.push(`🕒 Kirim: <code>${escapeHtml(formatWibTime(now))}</code>${extraNote && extraNote.startsWith("STATS_UPDATED:") ? `  <i>(🔄 ${escapeHtml(extraNote.slice(14))})</i>` : ""}`);

  if (includeLink && post.detail_url) {
    lines.push("", `↗️ <a href="${escapeHtml(post.detail_url)}">Buka Postingan</a>`);
  }
  return lines.join("\n");
}

function buildPostCaptionSafe(post, matchedTags = [], options = {}) {
  for (const maxTags of [12, 8, 5, 3, 0]) {
    const text = buildPostMessage(post, matchedTags, { ...options, maxTags });
    if (text.length <= 1024) return text;
  }
  return buildPostMessage({ ...post, title: String(post.title || post.id).slice(0, 120) }, matchedTags, {
    ...options,
    maxTags: 0,
  }).slice(0, 1024);
}

async function fetchPage(url, { cookie = "", referer = "" } = {}) {
  const headers = {
    "User-Agent": DEFAULT_UA,
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9,id;q=0.8",
    "Cache-Control": "no-cache",
    Pragma: "no-cache",
  };
  if (cookie) headers.Cookie = cookie;
  if (referer) headers.Referer = referer;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    const res = await fetch(url, {
      method: "GET",
      headers,
      redirect: "follow",
      signal: ctrl.signal,
    });
    const html = await res.text();
    const blocked = isCloudflareChallenge(res.status, res.headers, html);
    return { ok: res.ok && !blocked, status: res.status, blocked, html, finalUrl: res.url || url };
  } finally {
    clearTimeout(timer);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

async function downloadMediaBuffer(url, referer, cookie, maxBytes) {
  const res = await fetch(url, {
    headers: {
      "User-Agent": DEFAULT_UA,
      Referer: referer,
      ...(cookie ? { Cookie: cookie } : {}),
    },
  });
  if (!res.ok) return { ok: false, status: res.status };
  const cl = Number(res.headers.get("content-length") || 0);
  if (cl > maxBytes) return { ok: false, tooLarge: true };
  const buf = await res.arrayBuffer();
  if (!buf || buf.byteLength === 0) return { ok: false };
  if (buf.byteLength > maxBytes) return { ok: false, tooLarge: true };
  return { ok: true, buf, contentType: res.headers.get("content-type") || "" };
}

let _ffmpegAvailable = null;
function hasFfmpeg() {
  if (_ffmpegAvailable !== null) return _ffmpegAvailable;
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    execFileSync("ffprobe", ["-version"], { stdio: "ignore" });
    _ffmpegAvailable = true;
  } catch {
    _ffmpegAvailable = false;
  }
  return _ffmpegAvailable;
}

/**
 * Ensures Telegram treats short/silent videos as real VIDEO (never auto-converted to GIF/animation).
 * Telegram converts any MP4 without an audio track into a GIF even when sent via sendVideo.
 * Muxing a silent AAC track with `-c:v copy` takes ~0.1s with zero video quality loss.
 */
function ensureVideoAsRealVideo(buf, origExt = "mp4") {
  if (!hasFfmpeg()) return { buf, ext: origExt, contentType: origExt === "webm" ? "video/webm" : "video/mp4", meta: {} };
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sfp-vid-"));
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
      // fall through and try muxing
    }

    const meta = {};
    if (width > 0) meta.width = width;
    if (height > 0) meta.height = height;
    if (duration > 0) meta.duration = duration;

    // Already has audio & is mp4: no mux needed!
    if (hasAudio && origExt === "mp4") {
      return { buf, ext: "mp4", contentType: "video/mp4", meta, muxed: false };
    }

    // Mux silent AAC audio track (and remux webm -> mp4 if needed) so Telegram keeps it as a Video.
    const args = ["-y", "-i", inFile];
    if (!hasAudio) {
      args.push("-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=44100");
    }
    args.push("-map", "0:v:0");
    args.push("-map", hasAudio ? "0:a:0" : "1:a:0");
    if (origExt === "mp4") {
      args.push("-c:v", "copy");
    } else {
      args.push("-c:v", "libx264", "-preset", "veryfast", "-crf", "24", "-pix_fmt", "yuv420p");
    }
    args.push("-c:a", hasAudio ? "copy" : "aac", "-b:a", "64k", "-shortest", "-movflags", "+faststart", outFile);
    execFileSync("ffmpeg", args, { stdio: "ignore", timeout: 45000 });
    const outBuf = fs.readFileSync(outFile);
    if (outBuf.byteLength > 0 && outBuf.byteLength <= 49 * 1024 * 1024) {
      return { buf: outBuf, ext: "mp4", contentType: "video/mp4", meta, muxed: true };
    }
    return { buf, ext: origExt, contentType: origExt === "webm" ? "video/webm" : "video/mp4", meta, muxed: false };
  } catch (err) {
    console.warn("[warn] ffmpeg mux gagal, pakai file asli:", err.message);
    return { buf, ext: origExt, contentType: origExt === "webm" ? "video/webm" : "video/mp4", meta: {}, muxed: false };
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  }
}

async function prepareVideoPayload(videoUrl, referer, cookie) {
  const dl = await downloadMediaBuffer(videoUrl, referer, cookie, 49 * 1024 * 1024);
  if (dl.tooLarge) return { tooLarge: true };
  if (!dl.ok) return { ok: false };
  const ct = dl.contentType || "video/mp4";
  const origExt = ct.includes("webm") || /\.webm(?:[?#]|$)/i.test(videoUrl) ? "webm" : "mp4";
  const processed = ensureVideoAsRealVideo(dl.buf, origExt);
  return { ok: true, ...processed };
}

const ACTOR_TAG_NOISE_RE =
  /^(?:fuck(?:ing)?|interracial|blowjob|bj|deepthroat|cumshot|cum|creampie|anal|hardcore|rough|softcore|pov|hd|4k|uhd|vr|ai|fake|deepfake|kpop|k-pop|idol|idols|korean|japanese|chinese|asian|western|nsfw|leaked?|leak|exclusive|public|private|hidden|hot|sexy|nude|naked|pussy|ass|butt|tits|boobs|breasts?|feet|foot|thighs?|legs?|lips?|mouth|tongue|face|body|bikini|lingerie|dress|skirt|outfit|fancam|cam|live|clip|short|full|part|edit|compilation|mix|remix|tribute|pmv|hmv|mv|teaser|trailer|behind|backstage|selfie|mirror|shower|bath|bed|bedroom|car|outdoor|indoor|solo|duo|group|lesbian|threesome|orgy|bukkake|gangbang|bdsm|bondage|spank|kiss|dance|dancing|twerk|masturbat\w*|squirt\w*|handjob|footjob|titjob|boobjob|rimjob|dildo|vibrator|toy|toys|sex|porn|xxx|erotic|hot|cute|pretty|gorgeous|beautiful|uncensored|censored|sub|eng|raw|new|old|top|best|viral|trending|bonus|extra|vip|premium|pack|set|collection|archive|video|videos|photo|photos|image|images|gif|gallery|post|update)$/i;

export function pickActorTermsForWatch(post) {
  const rawTags = Array.isArray(post?.tags) ? post.tags : [];
  // Strictly exclude uploader/creator tags (isAuthor === true)
  const nonAuthor = rawTags
    .filter((t) => {
      if (typeof t === "string") return Boolean(t.trim());
      return Boolean(t && t.label && !t.isAuthor);
    })
    .map((t) => (typeof t === "string" ? t.trim() : String(t.label).trim()))
    .filter(Boolean);

  const latinClean = [];
  const otherClean = [];
  for (const tag of nonAuthor) {
    const clean = tag.replace(/[:|\r\n]/g, " ").replace(/\s+/g, " ").trim();
    if (clean.length < 2) continue;
    if (TAG_NOISE_RE.test(clean) || ACTOR_TAG_NOISE_RE.test(clean)) continue;
    const hasLatin = /[A-Za-z]/.test(clean);
    const hasNonLatin = /[\u1100-\u11FF\u3040-\u30FF\u3130-\u318F\u4E00-\u9FFF\uAC00-\uD7AF]/.test(clean);
    if (hasLatin && !hasNonLatin) {
      // Skip ALL-CAPS short acronyms when likely group tags if mixed-case names exist later
      latinClean.push(clean);
    } else if (!hasLatin && hasNonLatin) {
      otherClean.push(clean);
    }
  }

  // Prefer mixed-case proper names (e.g. "Chowon", "Karina", "Han Cho-won") over ALL-CAPS group tags ("LIGHTSUM")
  const mixedCase = latinClean.filter((t) => /[a-z]/.test(t) && /[A-Z]/.test(t));
  const pool = mixedCase.length > 0 ? mixedCase : latinClean.length > 0 ? latinClean : otherClean;

  // Deduplicate exact & space/hyphen variants (e.g. "Chowon" vs "Han Cho-won" stays if distinct; identical normalized drops)
  const out = [];
  const seen = new Set();
  for (const term of pool) {
    const norm = term.toLowerCase().replace(/[^a-z0-9\uAC00-\uD7AF]+/g, "");
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(term);
    if (out.length >= 6) break;
  }

  // If both "Chowon" and "Han Cho-won" exist, keep the shorter stage name first so the button stays crisp.
  return out.filter((term, idx) => {
    const norm = term.toLowerCase().replace(/[^a-z0-9]+/g, "");
    if (!norm) return true;
    return !out.some((other, oIdx) => {
      if (oIdx === idx) return false;
      const oNorm = other.toLowerCase().replace(/[^a-z0-9]+/g, "");
      return oNorm && oNorm.length < norm.length && norm.includes(oNorm);
    });
  });
}

function packWatchPickerCallback(terms) {
  const packed = [];
  for (const t of terms) {
    const candidate = `wp:${[...packed, t].join("|")}`;
    if (Buffer.byteLength(candidate, "utf8") <= 64) {
      packed.push(t);
    } else {
      break;
    }
  }
  return packed;
}

export function buildPostReplyMarkup(post, { noButton = false, includeActions = true, albumRange = null } = {}) {
  const hasUrl = /^https?:\/\//i.test(post?.detail_url || "");
  if (noButton) return undefined;
  const rows = [];
  if (hasUrl) {
    rows.push([{ text: "↗️ Buka Postingan", url: post.detail_url }]);
  }
  if (includeActions) {
    const saveCb =
      albumRange && albumRange.firstMsgId && albumRange.count > 0
        ? `sva:${albumRange.firstMsgId}:${Math.min(100, albumRange.count)}`
        : "sv";
    const actionRow = [{ text: albumRange ? "❤️ Simpan Album" : "❤️ Simpan", callback_data: saveCb }];
    const actorTerms = pickActorTermsForWatch(post);
    if (actorTerms.length >= 1) {
      actionRow.push({ text: "⭐ Watch", callback_data: "wopen" });
    }
    const host = String(post?.host || "").toLowerCase();
    const hostSlug = host.includes("idolfake") ? "fk" : host.includes("idolfap") ? "if" : host.slice(0, 12);
    const rfData = `rf:${hostSlug}:${String(post?.id || "")}`;
    if (post?.id && Buffer.byteLength(rfData, "utf8") <= 64) {
      actionRow.push({ text: "🔄 Refresh", callback_data: rfData });
    }
    rows.push(actionRow);
  }
  return rows.length > 0 ? { inline_keyboard: rows } : undefined;
}

export async function sendAlbumActionBar(baseApi, chatId, post, firstMsgId, count, label = "Album") {
  if (!firstMsgId || count < 1) return;
  const barMarkup = buildPostReplyMarkup(post, {
    noButton: false,
    includeActions: true,
    albumRange: { firstMsgId, count },
  });
  if (!barMarkup) return;
  await tgCall(baseApi, "sendMessage", {
    chat_id: chatId,
    text: `⚡ <b>${escapeHtml(label)} (${count})</b> · ID <code>${escapeHtml(post.id)}</code>`,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    reply_parameters: {
      message_id: firstMsgId,
      allow_sending_without_reply: true,
    },
    reply_markup: barMarkup,
  }).catch(() => {});
}

async function sendPostNotification(baseApi, chatId, post, matchedTags, cookie = "", cache = null) {
  const hasButton = /^https?:\/\//i.test(post.detail_url || "");
  const replyMarkup = buildPostReplyMarkup(post, { noButton: false, includeActions: true });
  const referer = post.detail_url || `https://${post.host}/`;
  const videoUrl = String(post.video_url || "").trim();
  const nonHlsVideos = (
    Array.isArray(post.video_urls) && post.video_urls.length > 0
      ? post.video_urls
      : videoUrl
        ? [videoUrl]
        : []
  ).filter((u) => /^https?:\/\//i.test(u) && !/\.m3u8(?:[?#]|$)/i.test(u));
  const imageUrls = Array.isArray(post.image_urls)
    ? post.image_urls.filter((u) => /^https?:\/\//i.test(u))
    : [];
  let extraNote = "";

  // 0. MULTI-MEDIA / MIXED ALBUM (2+ videos, or photos + videos in 1 single Telegram album!)
  const combinedEntries = [
    ...nonHlsVideos.map((url) => ({ kind: "video", url })),
    ...imageUrls.map((url) => ({ kind: "photo", url })),
  ];
  if (combinedEntries.length >= 2 && (nonHlsVideos.length >= 2 || (nonHlsVideos.length >= 1 && imageUrls.length >= 1))) {
    const albumCaption = buildPostCaptionSafe(post, matchedTags, { includeLink: true, extraNote });
    if (cache && !cache.mediaMap) cache.mediaMap = new Map();
    const mediaCache = cache ? cache.mediaMap : new Map();
    let sentTotal = 0;
    let firstMsgId = null;

    for (let i = 0; i < combinedEntries.length; i += 10) {
      const chunk = combinedEntries.slice(i, i + 10);
      const fd = new FormData();
      const mediaItems = [];
      let added = 0;
      for (let idx = 0; idx < chunk.length; idx++) {
        const entry = chunk[idx];
        const field = `media${idx}`;
        const withCaption = i === 0 && added === 0 ? { caption: albumCaption, parse_mode: "HTML" } : {};
        if (entry.kind === "video") {
          if (!mediaCache.has(entry.url)) {
            const prep = await prepareVideoPayload(entry.url, referer, cookie).catch(() => ({ ok: false }));
            mediaCache.set(entry.url, prep);
          }
          const prep = mediaCache.get(entry.url);
          if (prep && prep.ok) {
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
            added++;
          }
        } else {
          if (!mediaCache.has(entry.url)) {
            const dl = await downloadMediaBuffer(entry.url, referer, cookie, 9 * 1024 * 1024).catch(() => ({ ok: false }));
            mediaCache.set(entry.url, dl);
          }
          const dl = mediaCache.get(entry.url);
          if (dl && dl.ok) {
            const ct = dl.contentType || "image/jpeg";
            const ext = ct.includes("png") ? "png" : ct.includes("webp") ? "webp" : "jpg";
            fd.append(field, new Blob([dl.buf], { type: ct }), `${post.id}_${i + idx}.${ext}`);
            mediaItems.push({
              type: "photo",
              media: `attach://${field}`,
              ...withCaption,
            });
            added++;
          }
        }
      }
      if (mediaItems.length >= 2) {
        fd.append("chat_id", chatId);
        fd.append("media", JSON.stringify(mediaItems));
        const upGroup = await tgSendForm(baseApi, "sendMediaGroup", fd);
        if (upGroup.ok) {
          if (firstMsgId === null && Array.isArray(upGroup.data?.result)) {
            firstMsgId = upGroup.data.result[0]?.message_id || null;
          }
          sentTotal += mediaItems.length;
          if (i + 10 < combinedEntries.length) await sleep(1200);
        }
      }
    }
    if (sentTotal > 0) {
      await sendAlbumActionBar(baseApi, chatId, post, firstMsgId, sentTotal, "Album Media");
      return { ok: true, mode: `mixed_album:${sentTotal}`, messageId: firstMsgId, isCaption: true, includeLink: true, noButton: true };
    }
  }

  // 1. REAL VIDEO — prefer download + ffmpeg silent-audio mux so Telegram NEVER turns short/silent MP4s into GIFs!
  if (post.media_kind !== "gallery" && /^https?:\/\//i.test(videoUrl)) {
    const isHls = /\.m3u8(?:[?#]|$)/i.test(videoUrl);
    if (isHls) {
      extraNote = "Format HLS (.m3u8) — tonton lewat tombol di bawah";
    } else {
      const caption = buildPostCaptionSafe(post, matchedTags, { includeLink: !hasButton });
      let handledTooLarge = false;

      if (hasFfmpeg()) {
        try {
          if (cache && cache.videoPrepared === undefined) {
            cache.videoPrepared = await prepareVideoPayload(videoUrl, referer, cookie);
          }
          const prep = cache ? cache.videoPrepared : await prepareVideoPayload(videoUrl, referer, cookie);
          if (prep && prep.tooLarge) {
            handledTooLarge = true;
            extraNote = "Video >50MB (batas Telegram Bot) — tonton lewat tombol di bawah";
          } else if (prep && prep.ok) {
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
            if (up.ok) return { ok: true, mode: prep.muxed ? "video_muxed" : "video_upload", messageId: up.data?.result?.message_id, isCaption: true, includeLink: !hasButton };
          }
        } catch {
          // fall through to direct URL attempt
        }
      }

      if (!handledTooLarge) {
        const direct = await tgCall(baseApi, "sendVideo", {
          chat_id: chatId,
          video: videoUrl,
          caption,
          parse_mode: "HTML",
          supports_streaming: true,
          ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
        });
        if (direct.ok) return { ok: true, mode: "video_url", messageId: direct.data?.result?.message_id, isCaption: true, includeLink: !hasButton };

        try {
          const dl = await downloadMediaBuffer(videoUrl, referer, cookie, 49 * 1024 * 1024);
          if (dl.tooLarge) {
            extraNote = "Video >50MB (batas Telegram Bot) — tonton lewat tombol di bawah";
          } else if (dl.ok) {
            const ct = dl.contentType || "video/mp4";
            const ext = ct.includes("webm") ? "webm" : "mp4";
            const fd = new FormData();
            fd.append("chat_id", chatId);
            fd.append("caption", caption);
            fd.append("parse_mode", "HTML");
            fd.append("supports_streaming", "true");
            if (replyMarkup) fd.append("reply_markup", JSON.stringify(replyMarkup));
            fd.append("video", new Blob([dl.buf], { type: ct }), `${post.id}.${ext}`);
            const up = await tgSendForm(baseApi, "sendVideo", fd);
            if (up.ok) return { ok: true, mode: "video_upload", messageId: up.data?.result?.message_id, isCaption: true, includeLink: !hasButton };
          }
        } catch {
          extraNote = "Video gagal diunggah — tonton lewat tombol di bawah";
        }
      }
    }
  }

  // 2. FULL GALLERY / MULTI-PHOTO ALBUM (per 10 foto via sendMediaGroup)
  if (imageUrls.length >= 2) {
    const albumCaption = buildPostCaptionSafe(post, matchedTags, { includeLink: true, extraNote });
    let sentTotal = 0;
    let firstMsgId = null;
    for (let i = 0; i < imageUrls.length; i += 10) {
      const chunk = imageUrls.slice(i, i + 10);
      if (chunk.length >= 2) {
        const mediaItems = chunk.map((u, idx) => ({
          type: "photo",
          media: u,
          ...(i === 0 && idx === 0 ? { caption: albumCaption, parse_mode: "HTML" } : {}),
        }));
        const directGroup = await tgCall(baseApi, "sendMediaGroup", {
          chat_id: chatId,
          media: mediaItems,
        });
        if (directGroup.ok) {
          if (firstMsgId === null && Array.isArray(directGroup.data?.result)) {
            firstMsgId = directGroup.data.result[0]?.message_id || null;
          }
          sentTotal += chunk.length;
          if (i + 10 < imageUrls.length) await sleep(1200);
          continue;
        }
        // Fallback: download each photo in chunk and upload via FormData attach://
        try {
          const fd = new FormData();
          const attachItems = [];
          let added = 0;
          for (let idx = 0; idx < chunk.length; idx++) {
            const dl = await downloadMediaBuffer(chunk[idx], referer, cookie, 9 * 1024 * 1024);
            if (!dl.ok) continue;
            const field = `photo${idx}`;
            const ct = dl.contentType || "image/jpeg";
            const ext = ct.includes("png") ? "png" : ct.includes("webp") ? "webp" : "jpg";
            fd.append(field, new Blob([dl.buf], { type: ct }), `${post.id}_${i + idx}.${ext}`);
            attachItems.push({
              type: "photo",
              media: `attach://${field}`,
              ...(i === 0 && added === 0 ? { caption: albumCaption, parse_mode: "HTML" } : {}),
            });
            added++;
          }
          if (attachItems.length >= 2) {
            fd.append("chat_id", chatId);
            fd.append("media", JSON.stringify(attachItems));
            const upGroup = await tgSendForm(baseApi, "sendMediaGroup", fd);
            if (upGroup.ok) {
              if (firstMsgId === null && Array.isArray(upGroup.data?.result)) {
                firstMsgId = upGroup.data.result[0]?.message_id || null;
              }
              sentTotal += attachItems.length;
              if (i + 10 < imageUrls.length) await sleep(1200);
              continue;
            }
          }
        } catch {
          // fall through to single photo fallback
        }
      }
    }
    if (sentTotal > 0) {
      await sendAlbumActionBar(baseApi, chatId, post, firstMsgId, sentTotal, "Galeri Foto");
      return { ok: true, mode: `album:${sentTotal}`, messageId: firstMsgId, isCaption: true, includeLink: true, noButton: true };
    }
  }

  // 3. SINGLE FULL-RES PHOTO (or thumbnail fallback for HLS / >50MB / locked)
  const caption = buildPostCaptionSafe(post, matchedTags, { includeLink: !hasButton, extraNote });
  const text = buildPostMessage(post, matchedTags, { includeLink: !hasButton, extraNote });
  const photoCandidates = [];
  if (imageUrls[0]) photoCandidates.push(imageUrls[0]);
  if (post.thumbnail_url && !photoCandidates.includes(post.thumbnail_url)) {
    photoCandidates.push(post.thumbnail_url);
  }

  for (const photoUrl of photoCandidates) {
    if (!/^https?:\/\//i.test(photoUrl)) continue;
    const direct = await tgCall(baseApi, "sendPhoto", {
      chat_id: chatId,
      photo: photoUrl,
      caption,
      parse_mode: "HTML",
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    });
    if (direct.ok) return { ok: true, mode: photoUrl === imageUrls[0] ? "photo_full_url" : "photo_url", messageId: direct.data?.result?.message_id, isCaption: true, includeLink: !hasButton };

    try {
      const dl = await downloadMediaBuffer(photoUrl, referer, cookie, 9 * 1024 * 1024);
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
        if (up.ok) return { ok: true, mode: "photo_upload", messageId: up.data?.result?.message_id, isCaption: true, includeLink: !hasButton };
      }
    } catch {
      // try next candidate
    }
  }

  const msg = await tgCall(baseApi, "sendMessage", {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: false,
    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
  });
  if (!msg.ok) {
    throw new Error(`Telegram sendMessage gagal (${msg.status}): ${msg.data?.description || "unknown"}`);
  }
  return { ok: true, mode: "message", messageId: msg.data?.result?.message_id, isCaption: false, includeLink: !hasButton };
}

function formatStatusReply(config, state, bots = {}) {
  const mode = state.mode || config.mode || "all";
  const wl = Array.isArray(state.watchlist) ? state.watchlist : [];
  const lines = [
    "<b>📡 Status Scroll Fap Radar</b>",
    `Mode: <b>${mode === "filter" ? "Filter Tag/Idol" : "Semua Postingan"}</b>`,
    `Watchlist (${wl.length}): ${wl.length ? escapeHtml(wl.join(", ")) : "<i>kosong</i>"}`,
    `Alert bot: ${bots.alertDedicated ? "✅ Scroll Fap Alert (terpisah)" : "↩️ gabung ke bot ini"}`,
    `Terakhir jalan: ${state.lastRunAt ? escapeHtml(state.lastRunAt) : "-"}`,
    "",
  ];
  for (const site of config.sites) {
    const s = state.sites?.[site.host] || {};
    const icon = s.lastError ? "⚠️" : s.initialized ? "✅" : "⏳";
    lines.push(
      `${icon} <b>${escapeHtml(site.host)}</b> — seen: ${Array.isArray(s.seenIds) ? s.seenIds.length : 0}${
        s.lastTopId ? ` · top: <code>${escapeHtml(s.lastTopId)}</code>` : ""
      }${s.lastError ? `\n   <i>${escapeHtml(s.lastError)}</i>` : ""}`,
    );
  }
  return lines.join("\n");
}

async function ensureBotCommandsMenu(radarBot, state) {
  if (!radarBot || state.commandsMenuVersion === 1) return;
  const r = await tgCall(radarBot.baseApi, "setMyCommands", {
    commands: [
      { command: "help", description: "Daftar perintah Scroll Fap Radar" },
      { command: "status", description: "Cek status website & run terakhir" },
      { command: "tags", description: "Lihat mode & watchlist tag/idol" },
      { command: "watch", description: "Tambah tag/idol (contoh: /watch chaewon)" },
      { command: "unwatch", description: "Hapus tag/idol dari watchlist" },
      { command: "mode", description: "Ganti mode: all atau filter" },
    ],
  });
  if (r.ok) state.commandsMenuVersion = 1;
}

async function isAuthorizedCommandSender(baseApi, targetChatId, msg, adminChatIds) {
  const msgChatId = String(msg.chat?.id ?? "");
  if (msgChatId === String(targetChatId)) return true;
  if (adminChatIds.has(msgChatId)) return true;
  const fromId = msg.from?.id;
  if (fromId && adminChatIds.has(String(fromId))) return true;
  // Allow private DM commands from creator/admin of the target channel.
  if (fromId && String(targetChatId).startsWith("-100")) {
    try {
      const m = await tgCall(baseApi, "getChatMember", {
        chat_id: targetChatId,
        user_id: fromId,
      });
      const st = String(m.data?.result?.status || "");
      if (m.ok && (st === "creator" || st === "administrator")) return true;
    } catch {
      // ignore and deny
    }
  }
  return false;
}

async function processTelegramCommands(radarBot, alertBot, config, state, cooldownMs, cooldownHours, bots = {}) {
  if (!radarBot || config.enableTelegramCommands === false || process.env.TG_COMMANDS === "false") return;
  await ensureBotCommandsMenu(radarBot, state);
  const baseApi = radarBot.baseApi;
  const chatId = radarBot.chatId;
  const offset = Number(state.tgUpdateOffset || 0);
  const res = await tgCall(baseApi, "getUpdates", {
    offset: offset > 0 ? offset : undefined,
    timeout: 0,
    allowed_updates: ["message", "channel_post"],
  });
  if (!res.ok || !Array.isArray(res.data?.result)) {
    const errText = humanizeTgError(res.status, res.data?.description);
    console.warn("[warn] getUpdates gagal:", errText);
    if (alertBot && alertBot.token !== radarBot.token && (isTokenAuthError(res.status, res.data?.description) || res.status === 409)) {
      await sendAlert(alertBot, state, "radar:getupdates", "Scroll Fap Radar (getUpdates)", errText, cooldownMs, cooldownHours);
    }
    return;
  }

  let maxUpdateId = offset - 1;
  const targetChat = String(chatId);
  const controlChatId = String(process.env.TG_CONTROL_CHAT_ID || "").trim().replace(/\s+/g, "");
  const adminChatIds = new Set(
    [controlChatId, process.env.TG_ADMIN_USER_ID, process.env.TG_CHAT_ID]
      .map((s) => String(s || "").trim())
      .filter(Boolean),
  );

  for (const upd of res.data.result) {
    if (typeof upd.update_id === "number" && upd.update_id > maxUpdateId) {
      maxUpdateId = upd.update_id;
    }
    const msg = upd.message || upd.channel_post;
    if (!msg || !msg.text) continue;
    const replyChatId = String(msg.chat?.id ?? "");
    const allowed = await isAuthorizedCommandSender(baseApi, targetChat, msg, adminChatIds);
    if (!allowed) continue;

    const raw = msg.text.trim();
    const m = raw.match(/^\/([a-z]+)(?:@\w+)?(?:\s+([\s\S]*))?$/i);
    if (!m) continue;
    const cmd = m[1].toLowerCase();
    const arg = (m[2] || "").trim();

    let reply = "";
    if (cmd === "watch" || cmd === "addtag") {
      const additions = arg
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter((s) => s.length >= 2);
      if (additions.length === 0) {
        reply = "Contoh: <code>/watch chaewon, minju</code>";
      } else {
        const set = new Set((state.watchlist || []).map((s) => String(s).toLowerCase()));
        for (const a of additions) set.add(a);
        state.watchlist = [...set];
        reply = `✅ Watchlist diperbarui (${state.watchlist.length}):\n${escapeHtml(state.watchlist.join(", "))}\n\nMode saat ini: <b>${
          state.mode === "filter" ? "Filter Tag/Idol" : "Semua Postingan"
        }</b>\nKetik <code>/mode filter</code> jika hanya ingin notif dari watchlist.`;
      }
    } else if (cmd === "unwatch" || cmd === "deltag") {
      const removals = new Set(
        arg
          .split(",")
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean),
      );
      if (removals.size === 0) {
        reply = "Contoh: <code>/unwatch chaewon</code>";
      } else {
        state.watchlist = (state.watchlist || []).filter((s) => !removals.has(String(s).toLowerCase()));
        reply = `🗑 Watchlist sekarang (${state.watchlist.length}): ${
          state.watchlist.length ? escapeHtml(state.watchlist.join(", ")) : "<i>kosong</i>"
        }`;
      }
    } else if (cmd === "tags" || cmd === "watchlist") {
      const wl = state.watchlist || [];
      reply = `Mode: <b>${state.mode === "filter" ? "Filter Tag/Idol" : "Semua Postingan"}</b>\nWatchlist (${wl.length}): ${
        wl.length ? escapeHtml(wl.join(", ")) : "<i>kosong</i>"
      }`;
    } else if (cmd === "mode") {
      if (/^(?:filter|tag|tags|watchlist)$/i.test(arg)) {
        state.mode = "filter";
        reply = "🎯 Mode diubah ke <b>Filter Tag/Idol</b> (hanya notif postingan yang cocok watchlist).";
      } else if (/^(?:all|semua)$/i.test(arg)) {
        state.mode = "all";
        reply = "📢 Mode diubah ke <b>Semua Postingan</b> (unlock, lock, unpublik).";
      } else {
        reply = "Gunakan: <code>/mode all</code> atau <code>/mode filter</code>";
      }
    } else if (cmd === "status") {
      reply = formatStatusReply(config, state, bots);
    } else if (cmd === "help" || cmd === "start") {
      reply = [
        "<b>📡 Perintah Scroll Fap Radar</b>",
        "<code>/watch a, b</code> — tambah tag/idol",
        "<code>/unwatch a</code> — hapus tag/idol",
        "<code>/tags</code> — lihat mode & watchlist",
        "<code>/mode all</code> — semua postingan",
        "<code>/mode filter</code> — hanya tag/idol",
        "<code>/status</code> — cek status site",
        "",
        "<i>⏱ Diproses otomatis tiap jadwal cek (~5 menit, bisa telat di GitHub Actions).</i>",
      ].join("\n");
    }

    if (reply) {
      await tgCall(baseApi, "sendMessage", {
        chat_id: replyChatId || chatId,
        text: reply,
        parse_mode: "HTML",
        disable_web_page_preview: true,
      });
    }
  }

  if (maxUpdateId >= offset) {
    state.tgUpdateOffset = maxUpdateId + 1;
  }
}

async function run() {
  const args = parseArgs(process.argv.slice(2));
  const config = readJson(args.config, null);
  if (!config || !Array.isArray(config.sites) || config.sites.length === 0) {
    throw new Error(`Config tidak valid: ${args.config}`);
  }

  const state = readJson(args.state, {
    version: 1,
    mode: config.mode || "all",
    watchlist: Array.isArray(config.watchlist) ? config.watchlist : [],
    tgUpdateOffset: 0,
    lastRunAt: null,
    sites: {},
  });
  if (!state.sites || typeof state.sites !== "object") state.sites = {};
  if (!state.alertCooldowns || typeof state.alertCooldowns !== "object") state.alertCooldowns = {};
  if (!Array.isArray(state.watchlist)) state.watchlist = Array.isArray(config.watchlist) ? [...config.watchlist] : [];
  if (!state.mode) state.mode = config.mode || "all";

  // Live prefs override from GitHub Repo Variable RADAR_PREFS (updated instantly by Cloudflare Worker webhook).
  if (process.env.RADAR_PREFS) {
    try {
      const extPrefs = JSON.parse(process.env.RADAR_PREFS);
      if (extPrefs && typeof extPrefs === "object") {
        if (extPrefs.mode === "filter" || extPrefs.mode === "all") state.mode = extPrefs.mode;
        if (
          Array.isArray(extPrefs.watchlist) ||
          Array.isArray(extPrefs.watchGroups) ||
          Array.isArray(extPrefs.watchMembers) ||
          Array.isArray(extPrefs.watchCreators)
        ) {
          state.watchlist = buildFlatWatchlistFromPrefs(extPrefs);
        }
        if (typeof extPrefs.hideUnpublic === "boolean") {
          state.hideUnpublic = extPrefs.hideUnpublic;
        }
        console.log(`[prefs] Loaded RADAR_PREFS: mode=${state.mode}, watchlist=${state.watchlist.length}, hideUnpublic=${Boolean(state.hideUnpublic)}`);
      }
    } catch (err) {
      console.warn("[warn] RADAR_PREFS JSON tidak valid:", err.message);
    }
  }

  // 3 bot roles:
  // - Scroll Fap (TG_BOT_TOKEN / TG_CHAT_ID): liked & saved posts (optional health check here)
  // - Scroll Fap Radar (TG_RADAR_BOT_TOKEN / TG_RADAR_CHAT_ID, fallback to TG_BOT_TOKEN / TG_CHAT_ID): new posts + commands
  // - Scroll Fap Alert (TG_ALERT_BOT_TOKEN / TG_ALERT_CHAT_ID, fallback to Radar): technical errors, Cloudflare, token health
  const mainBot = buildTelegramApi(process.env.TG_BOT_TOKEN, process.env.TG_CHAT_ID);
  const radarBot =
    buildTelegramApi(process.env.TG_RADAR_BOT_TOKEN, process.env.TG_RADAR_CHAT_ID) || mainBot;
  const rawAlertBot = buildTelegramApi(process.env.TG_ALERT_BOT_TOKEN, process.env.TG_ALERT_CHAT_ID);
  const alertBot = rawAlertBot || radarBot;
  const alertDedicated = Boolean(rawAlertBot && radarBot && rawAlertBot.token !== radarBot.token);
  const favoritChatId = String(process.env.TG_FAVORIT_CHAT_ID || "").trim().replace(/\s+/g, "");
  const favoritBot = favoritChatId
    ? buildTelegramApi(process.env.TG_FAVORIT_BOT_TOKEN || radarBot?.token, favoritChatId)
    : null;
  const canSendTg = !args.dryRun && Boolean(radarBot || alertBot);

  if (args.testAlert) {
    const simState = { alertCooldowns: {} };
    const cases = [
      ["sim:cloudflare", "idolfap.com [SIMULASI]", "Kena Cloudflare challenge (HTTP 403) di https://idolfap.com/"],
      ["sim:token", "Bot Scroll Fap Radar [SIMULASI]", "Token Telegram ditolak/revoked (HTTP 401). Segera perbarui secret token di GitHub Actions."],
      ["sim:html", "idolfake.org [SIMULASI]", "0 post terdeteksi di https://idolfake.org/ (struktur HTML mungkin berubah atau butuh cookie)"],
    ];
    if (!canSendTg || !alertBot) {
      for (const [key, title, detail] of cases) {
        console.log(`[dry-run test-alert] ${key} :: ${title} — ${detail}`);
      }
      return;
    }
    const cooldownHours = Number(config.errorAlertCooldownHours || 6);
    const cooldownMs = cooldownHours * 3600 * 1000;
    for (const [key, title, detail] of cases) {
      await sendAlert(alertBot, simState, key, title, `${detail}\n\n(Ini pesan simulasi uji coba — tidak ada error asli.)`, cooldownMs, cooldownHours);
    }
    console.log("[test-alert] 3 simulasi alert terkirim (state utama tidak diubah).");
    return;
  }

  if (!args.dryRun && !radarBot) {
    throw new Error("TG_RADAR_BOT_TOKEN/TG_RADAR_CHAT_ID (atau fallback TG_BOT_TOKEN/TG_CHAT_ID) wajib diset.");
  }

  if (args.sendDigest) {
    const digestText = buildDigestMessage(args.digestHours);
    if (canSendTg && radarBot) {
      const targetChat = args.reportChatId || radarBot.chatId;
      const edited =
        args.reportChatId && args.progressMsgId
          ? await editProgressMessage(radarBot, args.reportChatId, args.progressMsgId, digestText)
          : false;
      if (!edited) {
        await tgCall(radarBot.baseApi, "sendMessage", {
          chat_id: targetChat,
          text: digestText,
          parse_mode: "HTML",
          disable_web_page_preview: true,
        });
      }
      console.log(`[digest] terkirim (${args.digestHours}h) ke ${targetChat}`);
    } else {
      console.log(`[dry-run digest]\n${digestText}`);
    }
    return;
  }

  const baseStatuses = Array.isArray(config.statuses) && config.statuses.length > 0
    ? config.statuses
    : ["public", "locked", "unpublic"];
  const prefs = {
    mode: state.mode,
    watchlist: state.watchlist,
    statuses: state.hideUnpublic ? baseStatuses.filter((s) => s !== "unpublic") : baseStatuses,
  };
  const maxSeen = Number(config.maxSeenIds || 400);
  const maxNotify = Number(config.maxNotifyPerRun || 15);
  const cooldownHours = Number(config.errorAlertCooldownHours || 6);
  const cooldownMs = cooldownHours * 3600 * 1000;
  const nowIso = new Date().toISOString();
  const baselineInitHosts = [];
  const totalSentByHost = {};
  const listingStatsByKey = new Map();
  if (!Array.isArray(state.pendingStatsUpdates)) state.pendingStatsUpdates = [];
  if (!Array.isArray(state.trackedLocked)) state.trackedLocked = [];
  if (!Array.isArray(state.digestQueue)) state.digestQueue = [];
  if (!state.sentIdsByChat || typeof state.sentIdsByChat !== "object") state.sentIdsByChat = {};
  const MAX_SENT_PER_CHAT = 600;
  const MAX_DIGEST_ITEMS = 250;
  const DIGEST_MAX_AGE_MS = 8 * 24 * 3600 * 1000;
  const recordDigestItem = (post, matchedTags = []) => {
    const nowMs = Date.now();
    state.digestQueue = state.digestQueue.filter((x) => nowMs - Number(x.sentAt || 0) <= DIGEST_MAX_AGE_MS);
    const key = `${String(post.host || "").toLowerCase()}:${post.id}`;
    const existing = state.digestQueue.find((x) => `${x.host}:${x.id}` === key);
    if (existing) {
      if (post.rating) existing.rating = post.rating;
      if (post.likes) existing.likes = post.likes;
      existing.status = post.status || existing.status;
      return;
    }
    state.digestQueue.unshift({
      host: String(post.host || "").toLowerCase(),
      id: post.id,
      title: String(post.title || post.id).slice(0, 100),
      status: post.status || "public",
      rating: post.rating || "",
      likes: post.likes || "",
      detail_url: post.detail_url || "",
      fav: Array.isArray(matchedTags) && matchedTags.length > 0,
      sentAt: nowMs,
    });
    if (state.digestQueue.length > MAX_DIGEST_ITEMS) state.digestQueue.length = MAX_DIGEST_ITEMS;
  };
  const parseNumericScore = (v) => {
    const m = String(v || "").replace(/,/g, "").match(/-?\d+(?:\.\d+)?/);
    return m ? Number(m[0]) : -Infinity;
  };
  const buildDigestMessage = (hours = 24) => {
    const cutoff = Date.now() - hours * 3600 * 1000;
    const items = (state.digestQueue || []).filter((x) => Number(x.sentAt || 0) >= cutoff);
    const label = hours >= 168 ? `${Math.round(hours / 24)} Hari` : `${hours} Jam`;
    if (items.length === 0) {
      return `📊 <b>Digest ${label} Terakhir</b>\n<i>Tidak ada postingan baru tercatat dalam periode ini.</i>\n\n<i>🕒 ${escapeHtml(formatWibTime(new Date()))}</i>`;
    }
    const byHost = {};
    const byStatus = { public: 0, locked: 0, unpublic: 0 };
    let favCount = 0;
    for (const it of items) {
      byHost[it.host] = (byHost[it.host] || 0) + 1;
      byStatus[it.status] = (byStatus[it.status] || 0) + 1;
      if (it.fav) favCount++;
    }
    const hostSummary = Object.entries(byHost)
      .map(([h, c]) => `<code>${escapeHtml(h)}</code>: <b>${c}</b>`)
      .join(" · ");
    const topItems = [...items]
      .sort((a, b) => {
        const ra = parseNumericScore(a.rating);
        const rb = parseNumericScore(b.rating);
        if (rb !== ra) return rb - ra;
        return parseNumericScore(b.likes) - parseNumericScore(a.likes);
      })
      .slice(0, 5);
    const topLines = topItems.map((it, idx) => {
      const stats = [it.rating ? `⭐${escapeHtml(it.rating)}` : "", it.likes ? `♥${escapeHtml(it.likes)}` : ""]
        .filter(Boolean)
        .join(" ");
      const titleText = escapeHtml(it.title || it.id);
      const linked = it.detail_url ? `<a href="${escapeHtml(it.detail_url)}">${titleText}</a>` : titleText;
      return `${idx + 1}. ${it.fav ? "💖 " : ""}${linked}${stats ? ` (${stats})` : ""}`;
    });
    return [
      `📊 <b>Digest ${label} Terakhir — ${items.length} Post</b>`,
      hostSummary,
      `🔓 ${byStatus.public || 0}  ·  🔒 ${byStatus.locked || 0}  ·  👁‍🗨 ${byStatus.unpublic || 0}  ·  💖 ${favCount}`,
      "",
      "<b>🏆 Top Rating / Likes</b>",
      ...topLines,
      "",
      `<i>🕒 ${escapeHtml(formatWibTime(new Date()))}</i>`,
    ].join("\n");
  };
  const MAX_TRACKED_LOCKED = 60;
  const LOCK_RECHECK_INTERVAL_MS = 30 * 60 * 1000;
  const LOCK_EXPIRE_MS = 14 * 24 * 3600 * 1000;
  const LOCK_CHECK_LIMIT = 5;
  const resolveTargetTokenSlug = (tgt, siteSlug) => {
    if (favoritBot && tgt.chatId === favoritBot.chatId && tgt.token === favoritBot.token) return "favorit";
    return tgt.token === radarBot?.token ? "radar" : siteSlug;
  };
  const resolveBotBySlug = (tokenSlug, chatId) => {
    const tok =
      tokenSlug === "radar"
        ? radarBot?.token
        : tokenSlug === "favorit"
          ? process.env.TG_FAVORIT_BOT_TOKEN || radarBot?.token
          : process.env[`TG_${tokenSlug}_BOT_TOKEN`] || radarBot?.token;
    return buildTelegramApi(tok, chatId);
  };
  const trackLockedPost = (post) => {
    if (!post?.detail_url || (post.status !== "locked" && post.status !== "unpublic")) return;
    const key = `${post.host.toLowerCase()}:${post.id}`;
    if (state.trackedLocked.some((x) => `${x.host}:${x.id}` === key)) return;
    state.trackedLocked.unshift({
      host: post.host.toLowerCase(),
      id: post.id,
      status: post.status,
      detail_url: post.detail_url,
      title: post.title || post.id,
      addedAt: Date.now(),
      lastCheckedAt: Date.now(),
    });
    if (state.trackedLocked.length > MAX_TRACKED_LOCKED) state.trackedLocked.length = MAX_TRACKED_LOCKED;
  };
  const hasSentToChat = (chatId, host, postId) => {
    const arr = state.sentIdsByChat[String(chatId)];
    return Array.isArray(arr) && arr.includes(`${host}:${postId}`);
  };
  const resolveChannelStatKey = (tgt, host) => {
    if (!tgt) return "";
    if (favoritChatId && tgt.chatId === favoritChatId) return "fav";
    if (radarBot && tgt.chatId === radarBot.chatId) return "sr";
    const h = String(host || "").toLowerCase();
    if (h.includes("idolfap")) return "if";
    if (h.includes("idolfake")) return "fk";
    return "";
  };
  const markSentToChat = (chatId, host, postId) => {
    const k = String(chatId);
    const val = `${host}:${postId}`;
    const arr = Array.isArray(state.sentIdsByChat[k]) ? state.sentIdsByChat[k] : [];
    if (arr.includes(val)) return;
    arr.unshift(val);
    if (arr.length > MAX_SENT_PER_CHAT) arr.length = MAX_SENT_PER_CHAT;
    state.sentIdsByChat[k] = arr;
  };

  if (canSendTg) {
    if (alertDedicated && !state.alertInitialized) {
      const okMsg = await tgCall(alertBot.baseApi, "sendMessage", {
        chat_id: alertBot.chatId,
        text: [
          "✅ <b>Scroll Fap Alert aktif!</b>",
          "Channel ini khusus menerima notif teknis: error server, Cloudflare challenge, perubahan HTML, dan kesehatan token bot.",
        ].join("\n"),
        parse_mode: "HTML",
        disable_web_page_preview: true,
      });
      if (okMsg.ok) state.alertInitialized = true;
    }

    // Check health of Radar & main Scroll Fap tokens via Alert bot.
    if (alertDedicated) {
      await checkBotTokenHealth("Scroll Fap Radar", radarBot, alertBot, state, cooldownMs, cooldownHours);
    }
    if (mainBot && (!radarBot || mainBot.token !== radarBot.token) && (!alertBot || mainBot.token !== alertBot.token)) {
      await checkBotTokenHealth("Scroll Fap", mainBot, alertBot, state, cooldownMs, cooldownHours);
    }

    await processTelegramCommands(radarBot, alertBot, config, state, cooldownMs, cooldownHours, { alertDedicated });
  }

  if (canSendTg && radarBot && args.reportChatId && args.progressMsgId) {
    await editProgressMessage(
      radarBot,
      args.reportChatId,
      args.progressMsgId,
      [
        "<b>🔍 Mengecek Postingan Baru</b>",
        `<code>${renderProgressBar(30)}</code> <b>30%</b>`,
        "<i>Mengambil halaman terbaru idolfap.com &amp; idolfake.org...</i>",
      ].join("\n"),
    );
  }

  for (let siteIdx = 0; siteIdx < config.sites.length; siteIdx++) {
    const site = config.sites[siteIdx];
    const host = site.host.toLowerCase();
    if (canSendTg && radarBot && args.reportChatId && args.progressMsgId && siteIdx > 0) {
      const pct = Math.min(75, 30 + Math.round((siteIdx / config.sites.length) * 45));
      await editProgressMessage(
        radarBot,
        args.reportChatId,
        args.progressMsgId,
        [
          "<b>🔍 Mengecek Postingan Baru</b>",
          `<code>${renderProgressBar(pct)}</code> <b>${pct}%</b>`,
          `<i>Memeriksa <code>${escapeHtml(host)}</code> (${siteIdx + 1}/${config.sites.length})...</i>`,
        ].join("\n"),
      );
    }
    const siteSlug = host.split(".")[0].replace(/[^a-z0-9]/gi, "").toUpperCase();
    const siteChatId = String(process.env[`TG_${siteSlug}_CHAT_ID`] || "").trim().replace(/\s+/g, "");
    const siteBotToken = String(process.env[`TG_${siteSlug}_BOT_TOKEN`] || "").trim();
    const siteSpecificBot = siteChatId || siteBotToken
      ? buildTelegramApi(siteBotToken || radarBot?.token, siteChatId || radarBot?.chatId)
      : null;
    // Fan-out to both per-site channel (IF/FK) and combined Radar channel (SR) without duplicating the same chat.
    const siteTargets = [];
    if (siteSpecificBot) siteTargets.push(siteSpecificBot);
    if (radarBot && (!siteSpecificBot || siteSpecificBot.chatId !== radarBot.chatId || siteSpecificBot.token !== radarBot.token)) {
      siteTargets.push(radarBot);
    }
    const cookie = site.cookieEnv ? String(process.env[site.cookieEnv] || "").trim() : "";
    if (!state.sites[host]) {
      state.sites[host] = { initialized: false, seenIds: [], lastTopId: "", lastError: "", lastErrorAlertAt: 0 };
    }
    const siteState = state.sites[host];

    let allPosts = [];
    let siteError = "";
    const fixturePath = args.fixtures[host];

    if (fixturePath) {
      const html = fs.readFileSync(fixturePath, "utf8");
      allPosts = parseListingHtml(html, site.urls[0] || `https://${host}/`);
      console.log(`[fixture] ${host}: ${allPosts.length} post ditemukan`);
    } else {
      for (const url of site.urls || [`https://${host}/`]) {
        try {
          const res = await fetchPage(url, { cookie });
          if (res.blocked) {
            siteError = `Kena Cloudflare challenge (HTTP ${res.status}) di ${url}`;
            console.error(`[blocked] ${siteError}`);
            continue;
          }
          if (!res.ok) {
            siteError = `HTTP ${res.status} saat fetch ${url}`;
            console.error(`[error] ${siteError}`);
            continue;
          }
          const parsed = parseListingHtml(res.html, res.finalUrl);
          console.log(`[fetch] ${url}: HTTP ${res.status}, ${parsed.length} post terdeteksi`);
          if (parsed.length === 0) {
            siteError = `0 post terdeteksi di ${url} (struktur HTML mungkin berubah atau butuh cookie)`;
            console.warn(`[warn] ${siteError}`);
          }
          allPosts.push(...parsed);
        } catch (err) {
          siteError = `Fetch gagal (${url}): ${err.message}`;
          console.error(`[error] ${siteError}`);
        }
      }
    }

    // Deduplicate listing results while keeping newest-first order.
    const uniquePosts = [];
    const batchSeen = new Set();
    for (const p of allPosts) {
      if (batchSeen.has(p.id)) continue;
      batchSeen.add(p.id);
      uniquePosts.push(p);
    }

    if (uniquePosts.length === 0) {
      siteState.lastError = siteError || "Tidak ada postingan ditemukan";
      if (canSendTg && alertBot) {
        await sendAlert(
          alertBot,
          state,
          `site:${host}`,
          host,
          siteState.lastError,
          cooldownMs,
          cooldownHours,
        );
      }
      continue;
    }

    siteState.lastError = "";
    if (state.alertCooldowns && state.alertCooldowns[`site:${host}`]) {
      delete state.alertCooldowns[`site:${host}`];
    }
    siteState.lastTopId = uniquePosts[0].id;
    for (const p of uniquePosts) {
      listingStatsByKey.set(`${host}:${p.id}`, { rating: p.rating || "", likes: p.likes || "" });
    }
    const seenSet = new Set(siteState.seenIds || []);

    if (!siteState.initialized && !args.syncHomepage) {
      siteState.initialized = true;
      siteState.seenIds = uniquePosts.map((p) => p.id).slice(0, maxSeen);
      baselineInitHosts.push(host);
      console.log(`[init] ${host}: baseline disimpan (${siteState.seenIds.length} post)`);

      if (args.sendLatest && uniquePosts[0]) {
        let sample = uniquePosts[0];
        if (!fixturePath && sample.detail_url) {
          try {
            const dRes = await fetchPage(sample.detail_url, { cookie, referer: `https://${host}/` });
            if (dRes.ok) sample = enrichPostFromDetail(sample, dRes.html, dRes.finalUrl, dRes.status);
          } catch {
            // keep listing info
          }
        }
        if (canSendTg && siteTargets.length > 0) {
          const matchedTags = matchWatchlist(sample, prefs.watchlist);
          const postCache = {};
          for (const tgt of siteTargets) {
            await sendPostNotification(tgt.baseApi, tgt.chatId, sample, matchedTags, cookie, postCache);
            markSentToChat(tgt.chatId, host, sample.id);
            recordChannelStat(state, resolveChannelStatKey(tgt, host));
          }
          console.log(`[test-sent] ${host}: #${sample.id} (${siteTargets.length} channel)`);
        } else {
          console.log(`[dry-run latest] ${host}:\n${buildPostMessage(sample)}\n`);
        }
      }
      continue;
    }

    if (args.syncHomepage && !siteState.initialized) {
      siteState.initialized = true;
    }

    const newPosts = args.syncHomepage
      ? uniquePosts.filter((p) => siteTargets.length === 0 || siteTargets.some((t) => !hasSentToChat(t.chatId, host, p.id)))
      : uniquePosts.filter((p) => !seenSet.has(p.id));
    console.log(
      args.syncHomepage
        ? `[sync-homepage] ${host}: ${newPosts.length} postingan belum ada di semua channel (dari ${uniquePosts.length} di halaman utama)`
        : `[diff] ${host}: ${newPosts.length} postingan baru`,
    );

    // Send oldest -> newest so Telegram timeline reads naturally.
    const toProcess = newPosts.slice(0, maxNotify).reverse();
    let sentCount = 0;

    for (let post of toProcess) {
      if (!fixturePath && post.detail_url) {
        try {
          const dRes = await fetchPage(post.detail_url, { cookie, referer: `https://${host}/` });
          if (dRes.ok || dRes.status === 401 || dRes.status === 403) {
            post = enrichPostFromDetail(post, dRes.html, dRes.finalUrl, dRes.status);
          }
        } catch (err) {
          console.warn(`[warn] detail fetch ${post.detail_url} gagal:`, err.message);
        }
      }

      const { notify, matchedTags } = shouldNotifyPost(post, prefs);
      if (!notify) {
        console.log(`[skip] ${host} #${post.id} (${post.status}) tidak cocok filter`);
        continue;
      }

      if (canSendTg && siteTargets.length > 0) {
        try {
          if (sentCount > 0 && toProcess.length > 2) {
            await sleep(1200);
          }
          let lastMode = "";
          const postCache = {};
          const sentTargets = [];
          const baseTargets = args.syncHomepage
            ? siteTargets.filter((t) => !hasSentToChat(t.chatId, host, post.id))
            : siteTargets;
          const pendingTargets = [...baseTargets];
          if (
            favoritBot &&
            matchedTags.length > 0 &&
            !pendingTargets.some((t) => t.chatId === favoritBot.chatId && t.token === favoritBot.token) &&
            !hasSentToChat(favoritBot.chatId, host, post.id)
          ) {
            pendingTargets.push(favoritBot);
          }
          if (pendingTargets.length === 0) {
            console.log(`[skip-dup] ${host} #${post.id} sudah ada di semua channel`);
            continue;
          }
          for (let ti = 0; ti < pendingTargets.length; ti++) {
            if (ti > 0) await sleep(600);
            const tgt = pendingTargets[ti];
            const res = await sendPostNotification(tgt.baseApi, tgt.chatId, post, matchedTags, cookie, postCache);
            lastMode = res.mode;
            markSentToChat(tgt.chatId, host, post.id);
            recordChannelStat(state, resolveChannelStatKey(tgt, host));
            if (res.messageId) {
              sentTargets.push({
                chatId: tgt.chatId,
                tokenSlug: resolveTargetTokenSlug(tgt, siteSlug),
                messageId: res.messageId,
                isCaption: Boolean(res.isCaption),
                includeLink: Boolean(res.includeLink),
                noButton: Boolean(res.noButton),
              });
            }
          }
          trackLockedPost(post);
          recordDigestItem(post, matchedTags);
          if (sentTargets.length > 0 && post.detail_url) {
            state.pendingStatsUpdates.push({
              host,
              id: post.id,
              detail_url: post.detail_url,
              sentAt: Date.now(),
              statsStage: 0,
              matchedTags,
              post: {
                id: post.id,
                host: post.host,
                title: post.title,
                media_kind: post.media_kind,
                media_count: post.media_count,
                tags: post.tags,
                status: post.status,
                status_reason: post.status_reason,
                detail_url: post.detail_url,
                published_at: post.published_at || "",
                rating: post.rating || "",
                likes: post.likes || "",
              },
              targets: sentTargets,
            });
            if (state.pendingStatsUpdates.length > 80) {
              state.pendingStatsUpdates = state.pendingStatsUpdates.slice(-80);
            }
          }
          sentCount++;
          console.log(`[sent:${lastMode}] ${host} #${post.id} [${post.status}] ${post.title} (${pendingTargets.length} channel)`);
        } catch (err) {
          console.error(`[tg-error] ${host} #${post.id}:`, err.message);
          if (alertBot && alertBot.token !== radarBot.token) {
            await sendAlert(
              alertBot,
              state,
              `radar:send:${host}`,
              "Scroll Fap Radar (Gagal Kirim)",
              `${host} #${post.id}: ${err.message}`,
              cooldownMs,
              cooldownHours,
            );
          }
        }
      } else {
        sentCount++;
        console.log(`[dry-run send] ${host} #${post.id} [${post.status}]\n${buildPostMessage(post, matchedTags)}\n`);
      }
    }

    // Mark all fetched IDs as seen (newest first).
    const nextSeen = [...uniquePosts.map((p) => p.id), ...(siteState.seenIds || [])];
    const dedupSeen = [];
    const seenOut = new Set();
    for (const id of nextSeen) {
      if (seenOut.has(id)) continue;
      seenOut.add(id);
      dedupSeen.push(id);
      if (dedupSeen.length >= maxSeen) break;
    }
    siteState.seenIds = dedupSeen;
    totalSentByHost[host] = sentCount;
    console.log(`[done] ${host}: ${sentCount} notif dikirim, seen=${dedupSeen.length}`);
  }

  // Check tracked locked/unpublic posts for status transitions -> public (UNLOCK!).
  if (canSendTg && radarBot && args.reportChatId && args.progressMsgId) {
    await editProgressMessage(
      radarBot,
      args.reportChatId,
      args.progressMsgId,
      [
        "<b>🔍 Mengecek Postingan Baru</b>",
        `<code>${renderProgressBar(80)}</code> <b>80%</b>`,
        "<i>Memeriksa status unlock &amp; memperbarui statistik...</i>",
      ].join("\n"),
    );
  }
  if (canSendTg && state.trackedLocked.length > 0) {
    const nowMs = Date.now();
    const keepLocked = [];
    let checked = 0;
    for (const item of state.trackedLocked) {
      if (nowMs - Number(item.addedAt || 0) > LOCK_EXPIRE_MS) continue;
      if (checked >= LOCK_CHECK_LIMIT || nowMs - Number(item.lastCheckedAt || 0) < LOCK_RECHECK_INTERVAL_MS) {
        keepLocked.push(item);
        continue;
      }
      checked++;
      item.lastCheckedAt = nowMs;
      try {
        const siteCfg = config.sites.find((s) => s.host.toLowerCase() === item.host);
        if (!siteCfg) {
          keepLocked.push(item);
          continue;
        }
        const cookie = siteCfg.cookieEnv ? String(process.env[siteCfg.cookieEnv] || "").trim() : "";
        const dRes = await fetchPage(item.detail_url, { cookie, referer: `https://${item.host}/` });
        if (!dRes.ok) {
          keepLocked.push(item);
          continue;
        }
        const basePost = {
          id: item.id,
          host: item.host,
          title: item.title || item.id,
          detail_url: item.detail_url,
          status: item.status,
          tags: [],
        };
        const enriched = enrichPostFromDetail(basePost, dRes.html, dRes.finalUrl, dRes.status);
        if (enriched.status !== "public") {
          item.status = enriched.status;
          keepLocked.push(item);
          continue;
        }
        // Unlocked! Notify site targets + favoritBot (if watchlist matches).
        const { notify, matchedTags } = shouldNotifyPost(enriched, prefs);
        if (!notify) continue;
        const siteSlug = item.host.split(".")[0].replace(/[^a-z0-9]/gi, "").toUpperCase();
        const siteChatId = String(process.env[`TG_${siteSlug}_CHAT_ID`] || "").trim().replace(/\s+/g, "");
        const siteBotToken = String(process.env[`TG_${siteSlug}_BOT_TOKEN`] || "").trim();
        const siteSpecificBot = siteChatId || siteBotToken
          ? buildTelegramApi(siteBotToken || radarBot?.token, siteChatId || radarBot?.chatId)
          : null;
        const unlockTargets = [];
        if (siteSpecificBot) unlockTargets.push(siteSpecificBot);
        if (radarBot && (!siteSpecificBot || siteSpecificBot.chatId !== radarBot.chatId || siteSpecificBot.token !== radarBot.token)) {
          unlockTargets.push(radarBot);
        }
        if (favoritBot && matchedTags.length > 0 && !unlockTargets.some((t) => t.chatId === favoritBot.chatId && t.token === favoritBot.token)) {
          unlockTargets.push(favoritBot);
        }
        enriched.title = `🔓 BARU UNLOCK · ${enriched.title}`;
        const postCache = {};
        for (let ti = 0; ti < unlockTargets.length; ti++) {
          if (ti > 0) await sleep(600);
          const tgt = unlockTargets[ti];
          await sendPostNotification(tgt.baseApi, tgt.chatId, enriched, matchedTags, cookie, postCache);
          recordChannelStat(state, resolveChannelStatKey(tgt, item.host));
        }
        console.log(`[unlocked] ${item.host} #${item.id} (${unlockTargets.length} channel)`);
      } catch (err) {
        console.warn(`[warn] lock-recheck ${item.host} #${item.id}:`, err.message);
        keepLocked.push(item);
      }
    }
    state.trackedLocked = keepLocked;
  }

  // Edit previously sent messages in 2 stages (+20m and +6h) with updated rating & likes,
  // or immediately when triggered by the inline "🔄 Refresh" button (REFRESH_POST).
  const STATS_STAGE1_MS = 20 * 60 * 1000;
  const STATS_STAGE2_MS = 6 * 3600 * 1000;
  const STATS_EXPIRE_MS = 24 * 3600 * 1000;
  const refreshTargetKey = args.refreshPost ? args.refreshPost.toLowerCase() : "";
  if (canSendTg && state.pendingStatsUpdates.length > 0) {
    const nowMs = Date.now();
    const keepPending = [];
    for (const item of state.pendingStatsUpdates) {
      const key = `${item.host}:${item.id}`;
      const isManualRefresh = Boolean(refreshTargetKey && key.toLowerCase() === refreshTargetKey);
      const age = nowMs - Number(item.sentAt || 0);
      const stage = Number(item.statsStage || 0);
      if (!isManualRefresh && age > STATS_EXPIRE_MS) continue;
      const due = isManualRefresh || (stage === 0 && age >= STATS_STAGE1_MS) || (stage === 1 && age >= STATS_STAGE2_MS);
      if (!due) {
        keepPending.push(item);
        continue;
      }
      let fresh = { ...(listingStatsByKey.get(key) || { rating: "", likes: "" }) };
      // Homepage cards only show rating; always fetch detail_url when likes (or rating) is missing or on manual refresh.
      if ((isManualRefresh || !fresh.rating || !fresh.likes) && item.detail_url) {
        try {
          const siteCfg = config.sites.find((s) => s.host.toLowerCase() === item.host);
          const cookie = siteCfg?.cookieEnv ? String(process.env[siteCfg.cookieEnv] || "").trim() : "";
          const dRes = await fetchPage(item.detail_url, { cookie, referer: `https://${item.host}/` });
          if (dRes.ok) {
            const dStats = extractStatsFromHtml(dRes.html);
            if (dStats.rating) fresh.rating = pickBetterRating(fresh.rating, dStats.rating);
            if (dStats.likes) fresh.likes = dStats.likes;
          }
        } catch {
          // ignore
        }
      }
      const mergedPost = {
        ...item.post,
        rating: fresh.rating || item.post.rating || "",
        likes: fresh.likes || item.post.likes || "",
      };
      const changed = mergedPost.rating !== (item.post.rating || "") || mergedPost.likes !== (item.post.likes || "");
      if (changed) {
        const updatedLabel = `STATS_UPDATED:diperbarui ${formatWibTime(new Date(nowMs)).slice(-12)}`;
        for (const tgt of item.targets || []) {
          const bot = resolveBotBySlug(tgt.tokenSlug, tgt.chatId);
          if (!bot || !tgt.messageId) continue;
          const replyMarkup = buildPostReplyMarkup(mergedPost, {
            noButton: Boolean(tgt.noButton),
            includeActions: true,
          });
          const opts = {
            includeLink: Boolean(tgt.includeLink),
            extraNote: updatedLabel,
            now: new Date(item.sentAt),
          };
          const newText = tgt.isCaption
            ? buildPostCaptionSafe(mergedPost, item.matchedTags || [], opts)
            : buildPostMessage(mergedPost, item.matchedTags || [], opts);
          if (tgt.isCaption) {
            await tgCall(bot.baseApi, "editMessageCaption", {
              chat_id: bot.chatId,
              message_id: tgt.messageId,
              caption: newText,
              parse_mode: "HTML",
              ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
            });
          } else {
            await tgCall(bot.baseApi, "editMessageText", {
              chat_id: bot.chatId,
              message_id: tgt.messageId,
              text: newText,
              parse_mode: "HTML",
              disable_web_page_preview: false,
              ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
            });
          }
          await sleep(400);
        }
        item.post.rating = mergedPost.rating;
        item.post.likes = mergedPost.likes;
        console.log(`[stats-edited:s${stage + 1}] ${key}: rating=${mergedPost.rating || "-"} likes=${mergedPost.likes || "-"}`);
      } else {
        console.log(`[stats-unchanged:s${stage + 1}] ${key}`);
      }
      if (isManualRefresh) {
        if (stage < 2 && age <= STATS_EXPIRE_MS) keepPending.push(item);
      } else if (stage === 0) {
        item.statsStage = 1;
        keepPending.push(item);
      }
    }
    state.pendingStatsUpdates = keepPending;
  }

  // Manual /check completion report sent back to the DM that triggered it.
  if (canSendTg && radarBot && args.reportChatId) {
    const totalSent = Object.values(totalSentByHost).reduce((a, b) => a + b, 0);
    const siteLines = config.sites.map((s) => {
      const st = state.sites?.[s.host.toLowerCase()] || {};
      const cnt = totalSentByHost[s.host.toLowerCase()] || 0;
      const icon = st.lastError ? "⚠️" : cnt > 0 ? "🆕" : "➖";
      return `${icon} <b>${escapeHtml(s.host)}</b>: ${st.lastError ? escapeHtml(st.lastError) : `${cnt} baru (top <code>${escapeHtml(st.lastTopId || "-")}</code>)`}`;
    });
    const reportText = [
      totalSent > 0
        ? `✅ <b>Cek selesai — ${totalSent} postingan baru dikirim!</b>`
        : `✅ <b>Cek selesai — tidak ada postingan terbaru.</b>`,
      `<code>${renderProgressBar(100)}</code> <b>100%</b>`,
      "",
      ...siteLines,
      "",
      `<i>🕒 ${escapeHtml(formatWibTime(new Date()))}</i>`,
    ].join("\n");
    const edited = args.progressMsgId
      ? await editProgressMessage(radarBot, args.reportChatId, args.progressMsgId, reportText)
      : false;
    if (!edited) {
      await tgCall(radarBot.baseApi, "sendMessage", {
        chat_id: args.reportChatId,
        text: reportText,
        parse_mode: "HTML",
        disable_web_page_preview: true,
      });
    }
  }

  if (canSendTg && radarBot && baselineInitHosts.length > 0) {
    await tgCall(radarBot.baseApi, "sendMessage", {
      chat_id: radarBot.chatId,
      text: [
        `📡 <b>Scroll Fap Radar aktif!</b>`,
        `Site: <b>${escapeHtml(baselineInitHosts.join(", "))}</b> · cek tiap ~5 menit`,
        `Mode: <b>${state.mode === "filter" ? "Filter Tag/Idol" : "Semua Postingan"}</b>`,
        "",
        `<i>Kirim <code>/help</code> di bot/channel ini (dibalas pada jadwal cek berikutnya).</i>`,
      ].join("\n"),
      parse_mode: "HTML",
    });
  }

  state.lastRunAt = nowIso;
  if (!args.dryRun || args.writeState) {
    writeJson(args.state, state);
  }
}

const CHANNEL_STATS_MAX_AGE_MS = 30 * 24 * 3600 * 1000;
const CHANNEL_STATS_MAX_EVENTS = 15000;
const CHANNEL_STAT_KEYS = ["sr", "if", "fk", "fav", "oldMedia"];

function recordChannelStat(state, channelKey, nowMs = Date.now()) {
  if (!state || typeof state !== "object") return;
  if (!CHANNEL_STAT_KEYS.includes(channelKey)) return;
  if (!state.channelStats || typeof state.channelStats !== "object") {
    state.channelStats = {
      startedAt: new Date(nowMs).toISOString(),
      totals: { sr: 0, if: 0, fk: 0, fav: 0, oldMedia: 0 },
      events: [],
    };
  }
  const cs = state.channelStats;
  if (!cs.totals || typeof cs.totals !== "object") {
    cs.totals = { sr: 0, if: 0, fk: 0, fav: 0, oldMedia: 0 };
  }
  if (!Array.isArray(cs.events)) cs.events = [];
  if (!cs.startedAt) cs.startedAt = new Date(nowMs).toISOString();

  cs.totals[channelKey] = Number(cs.totals[channelKey] || 0) + 1;
  cs.events.push({ t: nowMs, c: channelKey });

  const cutoff = nowMs - CHANNEL_STATS_MAX_AGE_MS;
  if (cs.events.length > CHANNEL_STATS_MAX_EVENTS || (cs.events[0] && Number(cs.events[0].t || 0) < cutoff)) {
    cs.events = cs.events.filter((e) => Number(e?.t || 0) >= cutoff);
    if (cs.events.length > CHANNEL_STATS_MAX_EVENTS) {
      cs.events = cs.events.slice(-CHANNEL_STATS_MAX_EVENTS);
    }
  }
}

export { buildTelegramApi, checkBotTokenHealth, humanizeTgError, recordChannelStat, sendAlert };

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  run().catch(async (err) => {
    console.error("[fatal]", err);
    const alertBot =
      buildTelegramApi(process.env.TG_ALERT_BOT_TOKEN, process.env.TG_ALERT_CHAT_ID) ||
      buildTelegramApi(process.env.TG_RADAR_BOT_TOKEN, process.env.TG_RADAR_CHAT_ID);
    if (alertBot) {
      await tgCall(alertBot.baseApi, "sendMessage", {
        chat_id: alertBot.chatId,
        text: `🚨 <b>Scroll Fap Alert — Fatal Error</b>\n<code>${escapeHtml(err?.message || String(err))}</code>`,
        parse_mode: "HTML",
        disable_web_page_preview: true,
      }).catch(() => {});
    }
    process.exit(1);
  });
}
