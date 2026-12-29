/**
 * Scroll Fap Radar — Instant Telegram Webhook Worker (Cloudflare Workers)
 * Zero dependencies, zero KV/DB required — paste directly into Cloudflare Dashboard!
 *
 * Required Worker env vars / secrets:
 * - TG_RADAR_BOT_TOKEN  : Bot token for @ScrollFapRadarBot
 * - TG_RADAR_CHAT_ID    : Target channel ID (e.g. -100xxxxxxxxxx)
 * - GH_REPO             : e.g. "DayLevv/scrollfp-mobile"
 * - GH_TOKEN            : Fine-grained GitHub PAT (Variables: Read/Write, Contents: Read)
 * Optional:
 * - TG_CONTROL_CHAT_ID  : Separate control channel/group ID if desired
 * - TG_SAVE_CHAT_ID     : Target channel ID for inline "❤️ Simpan" button (fallback: TG_CHAT_ID)
 * - TG_SAVE_BOT_TOKEN   : Bot token for saving if different from Radar bot (must see source chat)
 * - WEBHOOK_SECRET      : Matching secret_token passed to Telegram setWebhook
 * - SYNC_SECRET         : Secret for GET /api/prefs?secret=... (fallback: WEBHOOK_SECRET)
 *
 * GET /api/prefs?secret=... -> read-only JSON { mode, watchlist, hideUnpublic } for Userscript/Extension.
 */

const GH_API_BASE = "https://api.github.com";
const VAR_NAME = "RADAR_PREFS";

function cleanToken(raw) {
  let t = String(raw || "").trim().replace(/\s+/g, "");
  t = t.replace(/^https?:\/\/api\.telegram\.org\/bot/i, "");
  t = t.replace(/^bot(?=\d+:)/i, "");
  return t;
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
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

async function tgCall(token, method, body) {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  try {
    return await res.json();
  } catch {
    return { ok: false };
  }
}

function ghHeaders(env) {
  return {
    Authorization: `Bearer ${env.GH_TOKEN}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "scroll-fap-radar-webhook",
    "X-GitHub-Api-Version": "2022-11-28",
    "Content-Type": "application/json",
  };
}

function splitAliasEntry(entry) {
  return String(entry || "")
    .split("·")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length >= 2);
}

function buildFlatWatchlist(watchGroups, watchMembers, watchCreators) {
  const set = new Set();
  for (const list of [watchGroups, watchMembers, watchCreators]) {
    for (const entry of Array.isArray(list) ? list : []) {
      for (const part of splitAliasEntry(entry)) set.add(part);
    }
  }
  return [...set];
}

function normalizeWatchList(arr) {
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(arr) ? arr : []) {
    const clean = String(raw || "").trim().replace(/\s+/g, " ");
    const key = clean.toLowerCase();
    if (!clean || key.length < 2 || seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

async function loadPrefs(env) {
  const fallback = {
    mode: "all",
    watchlist: [],
    watchGroups: [],
    watchMembers: [],
    watchCreators: [],
    hideUnpublic: false,
  };
  if (!env.GH_TOKEN || !env.GH_REPO) return fallback;
  const res = await fetch(`${GH_API_BASE}/repos/${env.GH_REPO}/actions/variables/${VAR_NAME}`, {
    headers: ghHeaders(env),
  });
  if (!res.ok) return fallback;
  try {
    const data = await res.json();
    const parsed = JSON.parse(data.value || "{}");
    const watchGroups = normalizeWatchList(parsed.watchGroups);
    let watchMembers = normalizeWatchList(parsed.watchMembers);
    const watchCreators = normalizeWatchList(parsed.watchCreators);
    // Preserve any legacy flat watchlist entries that are not yet categorized.
    const categorizedTokens = new Set(buildFlatWatchlist(watchGroups, watchMembers, watchCreators));
    const legacyList = Array.isArray(parsed.watchlist)
      ? parsed.watchlist.map((s) => String(s).trim()).filter((s) => s.length >= 2)
      : [];
    for (const item of legacyList) {
      if (!categorizedTokens.has(item.toLowerCase())) {
        watchMembers.push(item);
        categorizedTokens.add(item.toLowerCase());
      }
    }
    watchMembers = normalizeWatchList(watchMembers);
    const watchlist = buildFlatWatchlist(watchGroups, watchMembers, watchCreators);
    return {
      mode: parsed.mode === "filter" ? "filter" : "all",
      watchlist,
      watchGroups,
      watchMembers,
      watchCreators,
      hideUnpublic: Boolean(parsed.hideUnpublic),
    };
  } catch {
    return fallback;
  }
}

async function savePrefs(env, prefs) {
  if (!env.GH_TOKEN || !env.GH_REPO) return false;
  const watchGroups = normalizeWatchList(prefs.watchGroups);
  const watchMembers = normalizeWatchList(prefs.watchMembers);
  const watchCreators = normalizeWatchList(prefs.watchCreators);
  const watchlist = buildFlatWatchlist(watchGroups, watchMembers, watchCreators);
  const payload = JSON.stringify({
    mode: prefs.mode === "filter" ? "filter" : "all",
    hideUnpublic: Boolean(prefs.hideUnpublic),
    watchGroups,
    watchMembers,
    watchCreators,
    watchlist,
  });
  const patchRes = await fetch(`${GH_API_BASE}/repos/${env.GH_REPO}/actions/variables/${VAR_NAME}`, {
    method: "PATCH",
    headers: ghHeaders(env),
    body: JSON.stringify({ name: VAR_NAME, value: payload }),
  });
  if (patchRes.ok) return true;
  if (patchRes.status === 404) {
    const postRes = await fetch(`${GH_API_BASE}/repos/${env.GH_REPO}/actions/variables`, {
      method: "POST",
      headers: ghHeaders(env),
      body: JSON.stringify({ name: VAR_NAME, value: payload }),
    });
    return postRes.ok;
  }
  return false;
}

const KNOWN_KPOP_GROUPS_RE =
  /^(?:aespa|apink|a\s*pink|newjeans|new\s*jeans|lesserafim|le\s*sserafim|blackpink|black\s*pink|red\s*velvet|gidle|\(g\)i-dle|i-dle|iz\*?one|twice|ive|itzy|nmixx|stayc|babymonster|baby\s*monster|illit|kiss\s*of\s*life|triples|fromis_9|dreamcatcher|mamamoo|girls'?\s*generation|snsd|everglow|kep1er|loona|wjsn|gfriend|viviz|billlie|weeekly|rocket\s*punch|purple\s*kiss|lightsum|aoa|exid|sistar|kara|t-ara|2ne1|4minute|wonder\s*girls|miss\s*a|f\(x\)|after\s*school|momoland|clc|april|lovelyz|elris|alice|cignature|h1-key|fifty\s*fifty|young\s*posse|unis|meovv|izna|hearts2hearts|kiiikiii|tri\.be|nature|bvndit|secret\s*number|woo!?ah|cherry\s*bullet|lapillus|xg|katseye|niziu|oh\s*my\s*girl|bts|txt|nct|exo|seventeen|stray\s*kids|enhypen|ateez|jkt48|akb48|nogizaka46|riize|tws|boynextdoor|zb1|zerobaseone)$/i;

const WATCH_NOISE_RE =
  /^(?:fuck(?:ing)?|interracial|blowjob|bj|deepthroat|cumshot|cum|creampie|anal|hardcore|rough|softcore|pov|hd|4k|uhd|vr|ai|fake|deepfake|kpop|k-pop|idol|idols|korean|japanese|chinese|asian|western|nsfw|leaked?|leak|exclusive|public|private|hidden|hot|sexy|nude|naked|pussy|ass|butt|tits|boobs|breasts?|feet|foot|thighs?|legs?|lips?|mouth|tongue|face|body|bikini|lingerie|dress|skirt|outfit|fancam|cam|live|clip|short|full|part|edit|compilation|mix|remix|tribute|pmv|hmv|mv|teaser|trailer|behind|backstage|selfie|mirror|shower|bath|bed|bedroom|car|outdoor|indoor|solo|duo|group|lesbian|threesome|orgy|bukkake|gangbang|bdsm|bondage|spank|kiss|dance|dancing|twerk|masturbat\w*|squirt\w*|handjob|footjob|titjob|boobjob|rimjob|dildo|vibrator|toy|toys|sex|porn|xxx|erotic|cute|pretty|gorgeous|beautiful|uncensored|censored|sub|eng|raw|new|old|top|best|viral|trending|bonus|extra|vip|premium|pack|set|collection|archive|video|videos|photo|photos|image|images|gif|gallery|post|update)$/i;

function parseWatchCategoriesFromPostText(rawText) {
  const text = String(rawText || "");
  const lines = text.split(/\r?\n/);
  const creators = [];
  const rawTagLabels = [];
  for (const line of lines) {
    const t = line.trim();
    if (t.startsWith("👤")) {
      const body = t.replace(/^👤\s*/, "").trim();
      for (const c of body.split(",").map((s) => s.trim()).filter((s) => s.length >= 2)) {
        creators.push(c);
      }
    } else if (t.startsWith("🏷")) {
      const body = t.replace(/^🏷\s*/, "").replace(/\(\+\d+\)\s*$/, "").trim();
      for (const part of body.split("·").map((s) => s.trim()).filter(Boolean)) {
        rawTagLabels.push(part);
      }
    }
  }
  const latinTags = [];
  for (const tag of rawTagLabels) {
    if (tag.length < 2 || WATCH_NOISE_RE.test(tag)) continue;
    const hasLatin = /[A-Za-z]/.test(tag);
    const hasNonLatin = /[\u1100-\u11FF\u3040-\u30FF\u3130-\u318F\u4E00-\u9FFF\uAC00-\uD7AF]/.test(tag);
    if (hasLatin && !hasNonLatin) latinTags.push(tag);
  }
  const groups = [];
  const memberRaw = [];
  for (const tag of latinTags) {
    const isAllCaps = tag.length >= 2 && tag === tag.toUpperCase() && /[A-Z]/.test(tag);
    if (KNOWN_KPOP_GROUPS_RE.test(tag) || isAllCaps) {
      groups.push(tag);
    } else {
      memberRaw.push(tag);
    }
  }
  // Pair stage name + full/real name as "Stage · Real Name" (e.g. "Giselle · Uchinaga Eri").
  const members = [];
  const used = new Set();
  for (let i = 0; i < memberRaw.length; i++) {
    if (used.has(i)) continue;
    const cur = memberRaw[i];
    const isSingle = !/\s/.test(cur);
    const next = memberRaw[i + 1];
    if (isSingle && next && !used.has(i + 1) && /\s/.test(next)) {
      members.push(`${cur} · ${next}`);
      used.add(i);
      used.add(i + 1);
    } else {
      members.push(cur);
      used.add(i);
    }
  }
  return {
    groups: normalizeWatchList(groups),
    members: normalizeWatchList(members),
    creators: normalizeWatchList(creators),
  };
}

function isWatchItemSelected(entry, prefs) {
  const flatSet = new Set(Array.isArray(prefs.watchlist) ? prefs.watchlist.map((s) => s.toLowerCase()) : []);
  const parts = splitAliasEntry(entry);
  if (parts.length === 0) return false;
  return parts.some((p) => flatSet.has(p));
}

function buildWatchPickerKeyboard(cats, prefs, copiedRange = null) {
  const rows = [];
  let idx = 0;
  const pushSection = (header, items) => {
    if (!items || items.length === 0) return;
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const checked = isWatchItemSelected(item, prefs);
      rows.push([
        { text: i === 0 ? header : "↳", callback_data: "noop" },
        { text: `${checked ? "✅" : "⬜"} ${item}`, callback_data: `wt:${idx}` },
      ]);
      idx++;
    }
  };
  pushSection("👥 Grup", cats.groups);
  pushSection("👤 Member", cats.members);
  pushSection("🎨 Kreator", cats.creators);
  const rangeSuffix =
    copiedRange && copiedRange.firstId && copiedRange.count > 0
      ? `:${copiedRange.firstId}:${Math.min(100, copiedRange.count)}`
      : "";
  rows.push([
    { text: "💾 Simpan Pilihan", callback_data: `ws${rangeSuffix}` },
    { text: "✖ Tutup", callback_data: `del${rangeSuffix}` },
  ]);
  return rows;
}

function formatGroupedTagsText(prefs) {
  const modeLabel = prefs.mode === "filter" ? "Filter Tag/Idol" : "Semua Postingan";
  const unpubLabel = prefs.hideUnpublic ? "Disembunyikan" : "Ditampilkan";
  const g = prefs.watchGroups || [];
  const m = prefs.watchMembers || [];
  const c = prefs.watchCreators || [];
  const lines = [
    "<b>━━━ 📋 Watchlist Aktif ━━━</b>",
    `Mode: <b>${modeLabel}</b> · Unpublik: <b>${unpubLabel}</b>`,
    "",
  ];
  const renderSection = (icon, title, list) => {
    lines.push(`${icon} <b>${title} (${list.length})</b>`);
    if (list.length === 0) {
      lines.push("  <i>kosong</i>");
    } else {
      for (const item of list) lines.push(`  • ${escapeHtml(item)}`);
    }
    lines.push("");
  };
  renderSection("👥", "Grup", g);
  renderSection("👤", "Member", m);
  renderSection("🎨", "Kreator", c);
  return lines.join("\n").trim();
}

function extractAlbumRangeFromMarkup(replyMarkup) {
  const rows = replyMarkup?.inline_keyboard || [];
  for (const row of rows) {
    for (const btn of row || []) {
      const cb = String(btn?.callback_data || "");
      if (cb.startsWith("sva:")) {
        const [, firstStr, countStr] = cb.split(":");
        const firstId = parseInt(firstStr || "", 10);
        const count = Math.max(1, Math.min(100, parseInt(countStr || "1", 10) || 1));
        if (Number.isFinite(firstId) && firstId > 0) return { firstId, count };
      }
    }
  }
  return null;
}

function parsePickerStateFromMarkup(replyMarkup) {
  const rows = replyMarkup?.inline_keyboard || [];
  let section = "";
  const items = [];
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    // Support both 2-column layout ([label, toggle]) and legacy stacked layout.
    for (const btn of row) {
      const cb = String(btn?.callback_data || "");
      const txt = String(btn?.text || "").trim();
      if (cb === "noop") {
        if (txt.includes("Grup")) section = "groups";
        else if (txt.includes("Member")) section = "members";
        else if (txt.includes("Kreator")) section = "creators";
      } else if (cb.startsWith("wt:") && section) {
        const checked = txt.startsWith("✅");
        const label = txt.replace(/^[✅⬜]\s*/, "").trim();
        if (label) items.push({ section, label, checked });
      }
    }
  }
  return items;
}

async function deleteCopiedMediaRange(token, chatId, rangeSuffix, fallbackReplyMsgId) {
  if (!chatId) return;
  if (rangeSuffix) {
    const [firstStr, countStr] = rangeSuffix.split(":");
    const firstId = parseInt(firstStr || "", 10);
    const count = Math.max(1, Math.min(100, parseInt(countStr || "1", 10) || 1));
    if (Number.isFinite(firstId) && firstId > 0) {
      if (count === 1) {
        await tgCall(token, "deleteMessage", { chat_id: chatId, message_id: firstId }).catch(() => {});
      } else {
        const ids = Array.from({ length: count }, (_, i) => firstId + i);
        await tgCall(token, "deleteMessages", { chat_id: chatId, message_ids: ids }).catch(() => {});
      }
      return;
    }
  }
  if (fallbackReplyMsgId) {
    await tgCall(token, "deleteMessage", { chat_id: chatId, message_id: fallbackReplyMsgId }).catch(() => {});
  }
}

async function loadNotifierState(env) {
  if (!env.GH_TOKEN || !env.GH_REPO) return null;
  try {
    const res = await fetch(`${GH_API_BASE}/repos/${env.GH_REPO}/contents/state.json?ref=notifier-state`, {
      headers: { ...ghHeaders(env), Accept: "application/vnd.github.raw+json" },
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function isAuthorized(token, targetChatId, controlChatId, msg) {
  const msgChatId = String(msg.chat?.id ?? "");
  if (targetChatId && msgChatId === targetChatId) return true;
  if (controlChatId && msgChatId === controlChatId) return true;
  const fromId = msg.from?.id;
  if (fromId && targetChatId && targetChatId.startsWith("-100")) {
    const m = await tgCall(token, "getChatMember", { chat_id: targetChatId, user_id: fromId });
    const st = String(m?.result?.status || "");
    if (m?.ok && (st === "creator" || st === "administrator")) return true;
  }
  return false;
}

async function dispatchWorkflow(env, inputs = {}, wfOverride = "") {
  if (!env.GH_TOKEN || !env.GH_REPO) return { ok: false, status: 0, error: "GH_TOKEN/GH_REPO belum diset" };
  const wfFile = wfOverride || env.GH_WORKFLOW || "post-notifier.yml";
  const ref = env.GH_REF || "main";
  try {
    const payload = { ref };
    if (inputs && Object.keys(inputs).length > 0) payload.inputs = inputs;
    const res = await fetch(`${GH_API_BASE}/repos/${env.GH_REPO}/actions/workflows/${wfFile}/dispatches`, {
      method: "POST",
      headers: ghHeaders(env),
      body: JSON.stringify(payload),
    });
    if (res.ok || res.status === 204) return { ok: true, status: res.status };
    const txt = await res.text().catch(() => "");
    return { ok: false, status: res.status, error: txt.slice(0, 120) };
  } catch (err) {
    return { ok: false, status: 0, error: err.message };
  }
}

function renderProgressBar(pct) {
  const c = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
  const f = Math.round(c / 10);
  return `${"▰".repeat(f)}${"▱".repeat(10 - f)}`;
}

async function dispatchWithProgress(env, token, replyChatId, title, inputs = {}, wfOverride = "") {
  const initMsg = await tgCall(token, "sendMessage", {
    chat_id: replyChatId,
    text: [
      title,
      `<code>${renderProgressBar(10)}</code> <b>10%</b>`,
      "<i>⏳ Mengantre / menyiapkan runner GitHub Actions... (bar ini akan otomatis berubah sampai 100%)</i>",
    ].join("\n"),
    parse_mode: "HTML",
    disable_web_page_preview: true,
    reply_markup: {
      inline_keyboard: [[{ text: "🔄 Cek Status Antrean", callback_data: "jobstat" }]],
    },
  });
  const msgId = initMsg?.result?.message_id;
  const fullInputs = {
    ...inputs,
    report_chat_id: String(replyChatId),
    ...(msgId ? { progress_msg_id: String(msgId) } : {}),
  };
  const r = await dispatchWorkflow(env, fullInputs, wfOverride);
  if (!r.ok && msgId) {
    await tgCall(token, "editMessageText", {
      chat_id: replyChatId,
      message_id: msgId,
      text: `${title}\n❌ Gagal memicu workflow (HTTP ${r.status || "?"}).`,
      parse_mode: "HTML",
      disable_web_page_preview: true,
    });
  }
  return r;
}

async function loadRecentRuns(env) {
  if (!env.GH_TOKEN || !env.GH_REPO) return [];
  try {
    const res = await fetch(`${GH_API_BASE}/repos/${env.GH_REPO}/actions/runs?per_page=5`, {
      headers: ghHeaders(env),
    });
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data.workflow_runs) ? data.workflow_runs : [];
  } catch {
    return [];
  }
}

function buildHelpText() {
  return [
    "<b>📡 Perintah Scroll Fap Radar</b>",
    "<code>/watch a, b</code> — tambah tag/idol",
    "<code>/unwatch a</code> — hapus tag/idol",
    "<code>/tags</code> — lihat mode &amp; watchlist",
    "<code>/mode all</code> — semua postingan",
    "<code>/mode filter</code> — hanya tag/idol",
    "<code>/unpublic on|off</code> — tampil/sembunyikan unpublik",
    "<code>/check</code> — paksa cek website (live bar)",
    "<code>/digest [24|168]</code> — kirim rekap top post (live bar)",
    "<code>/archive status</code> — cek progres arsip Old Media",
    "<code>/archive both 2 5</code> — tarik arsip (live bar)",
    "<code>/jobs</code> — lihat antrean GitHub Actions",
    "<code>/stats [jam]</code> — jumlah post per channel (default 24j)",
    "<code>/status</code> — cek status site",
    "",
    "<i>⚡ Mode instan aktif (webhook).</i>",
  ].join("\n");
}

function computeChannelStats(state, hours = 24, nowMs = Date.now()) {
  const cs = state?.channelStats && typeof state.channelStats === "object" ? state.channelStats : {};
  const rawTotals = cs.totals && typeof cs.totals === "object" ? cs.totals : {};
  const totals = {
    sr: Number(rawTotals.sr || 0),
    if: Number(rawTotals.if || 0),
    fk: Number(rawTotals.fk || 0),
    fav: Number(rawTotals.fav || 0),
    oldMedia: Number(rawTotals.oldMedia || 0),
  };
  const windowMs = hours * 3600 * 1000;
  const cutoff = nowMs - windowMs;
  const recent = { sr: 0, if: 0, fk: 0, fav: 0, oldMedia: 0 };
  const events = Array.isArray(cs.events) ? cs.events : [];
  for (const e of events) {
    const t = Number(e?.t || 0);
    const c = String(e?.c || "");
    if (t >= cutoff && t <= nowMs && Object.prototype.hasOwnProperty.call(recent, c)) {
      recent[c] += 1;
    }
  }
  return { startedAt: cs.startedAt || "", totals, recent, cutoff };
}

function buildStatsText(state, hours = 24, now = new Date()) {
  const nowMs = now.getTime();
  const h = Math.max(1, Math.min(720, Math.round(Number(hours) || 24)));
  const { startedAt, totals, recent, cutoff } = computeChannelStats(state, h, nowMs);
  const label = h === 24 ? "24 jam terakhir" : `${h} jam terakhir`;
  const fromWib = formatWibTime(new Date(cutoff));
  const toWib = formatWibTime(now);
  const lines = [
    `<b>📊 Statistik Post per Channel</b>`,
    `Rentang: <b>${label}</b>`,
    `<code>${escapeHtml(fromWib)}</code> → <code>${escapeHtml(toWib)}</code>`,
    "",
    `<b>Utama (${label} / Total)</b>`,
    `• SR (Radar): <b>${recent.sr}</b> / <code>${totals.sr}</code>`,
    `• IF (Idolfap): <b>${recent.if}</b> / <code>${totals.if}</code>`,
    `• FK (Idolfake): <b>${recent.fk}</b> / <code>${totals.fk}</code>`,
    "",
    `<b>Lainnya (${label} / Total)</b>`,
    `• FAVORIT: <b>${recent.fav}</b> / <code>${totals.fav}</code>`,
    `• Old Media: <b>${recent.oldMedia}</b> / <code>${totals.oldMedia}</code>`,
  ];
  if (startedAt) {
    lines.push("", `<i>Mulai dicatat: ${escapeHtml(formatWibTime(new Date(startedAt)))}</i>`);
  } else {
    lines.push("", `<i>Belum ada post tercatat sejak tracking diaktifkan (baseline mulai dari 0).</i>`);
  }
  lines.push(`<i>Tips: pakai <code>/stats 6</code> atau <code>/stats 168</code> untuk rentang jam custom (maks 720).</i>`);
  return lines.join("\n");
}

function buildStatusText(prefs, state) {
  const modeLabel = prefs.mode === "filter" ? "Filter Tag/Idol" : "Semua Postingan";
  const unpubLabel = prefs.hideUnpublic ? "Disembunyikan" : "Ditampilkan";
  const wl = prefs.watchlist || [];
  const { totals, recent } = computeChannelStats(state, 24, Date.now());
  const lines = [
    "<b>📡 Status Scroll Fap Radar</b>",
    `Mode: <b>${modeLabel}</b> · Unpublik: <b>${unpubLabel}</b>`,
    `Watchlist (${wl.length}): ${wl.length ? escapeHtml(wl.join(", ")) : "<i>kosong</i>"}`,
    `Terakhir cek: <code>${state?.lastRunAt ? escapeHtml(formatWibTime(new Date(state.lastRunAt))) : "-"}</code>`,
    "",
    `<b>📊 Post (24j / Total)</b>`,
    `SR: <b>${recent.sr}</b>/<code>${totals.sr}</code> · IF: <b>${recent.if}</b>/<code>${totals.if}</code> · FK: <b>${recent.fk}</b>/<code>${totals.fk}</code>`,
    `FAV: <b>${recent.fav}</b>/<code>${totals.fav}</code> · Old: <b>${recent.oldMedia}</b>/<code>${totals.oldMedia}</code>`,
  ];
  if (state?.sites && typeof state.sites === "object") {
    lines.push("");
    for (const [host, s] of Object.entries(state.sites)) {
      const icon = s?.lastError ? "⚠️" : s?.initialized ? "✅" : "⏳";
      const seen = Array.isArray(s?.seenIds) ? s.seenIds.length : 0;
      lines.push(
        `${icon} <b>${escapeHtml(host)}</b> · seen: <code>${seen}</code>${
          s?.lastTopId ? ` · top: <code>${escapeHtml(s.lastTopId)}</code>` : ""
        }${s?.lastError ? `\n<blockquote>${escapeHtml(s.lastError)}</blockquote>` : ""}`,
      );
    }
  }
  lines.push("", `<i>🕒 ${escapeHtml(formatWibTime(new Date()))}</i>`);
  return lines.join("\n");
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === "GET") {
      if (url.pathname === "/api/prefs") {
        const expectedSecret = String(env.SYNC_SECRET || env.WEBHOOK_SECRET || "").trim();
        if (!expectedSecret) {
          return new Response(JSON.stringify({ ok: false, error: "SYNC_SECRET/WEBHOOK_SECRET belum diset" }), {
            status: 503,
            headers: { "Content-Type": "application/json" },
          });
        }
        const authHeader = request.headers.get("Authorization") || "";
        const bearer = authHeader.toLowerCase().startsWith("bearer ") ? authHeader.slice(7).trim() : "";
        const provided =
          url.searchParams.get("secret") || request.headers.get("X-Sync-Secret") || bearer || "";
        if (provided !== expectedSecret) {
          return new Response(JSON.stringify({ ok: false, error: "Forbidden" }), {
            status: 403,
            headers: { "Content-Type": "application/json" },
          });
        }
        const prefs = await loadPrefs(env);
        return new Response(JSON.stringify({ ok: true, ...prefs, updatedAt: new Date().toISOString() }), {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
            "Access-Control-Allow-Origin": "*",
          },
        });
      }
      return new Response("Scroll Fap Radar Webhook OK", { status: 200 });
    }
    if (request.method === "OPTIONS" && url.pathname === "/api/prefs") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, OPTIONS",
          "Access-Control-Allow-Headers": "Authorization, X-Sync-Secret",
        },
      });
    }
    if (request.method !== "POST") {
      return new Response("Method Not Allowed", { status: 405 });
    }

    if (env.WEBHOOK_SECRET) {
      const headerSecret = request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "";
      if (headerSecret !== env.WEBHOOK_SECRET) {
        return new Response("Forbidden", { status: 403 });
      }
    }

    const token = cleanToken(env.TG_RADAR_BOT_TOKEN);
    const targetChatId = String(env.TG_RADAR_CHAT_ID || "").trim();
    const controlChatId = String(env.TG_CONTROL_CHAT_ID || "").trim();
    if (!token) return new Response("Missing token", { status: 500 });

    let update;
    try {
      update = await request.json();
    } catch {
      return new Response("Bad Request", { status: 400 });
    }

    // Inline keyboard button actions (callback_query)
    if (update?.callback_query) {
      const cq = update.callback_query;
      const cqId = cq.id;
      const data = String(cq.data || "");
      const cqMsg = cq.message;
      const cqChat = cqMsg?.chat;
      const answer = (text, showAlert = false) =>
        tgCall(token, "answerCallbackQuery", {
          callback_query_id: cqId,
          text: String(text || "").slice(0, 190),
          show_alert: Boolean(showAlert),
        });

      const allowedCq = await isAuthorized(token, targetChatId, controlChatId, {
        chat: cqChat,
        from: cq.from,
      });
      if (!allowedCq) {
        await answer("Tidak diizinkan.", true);
        return new Response("ok", { status: 200 });
      }

      if (data === "sv") {
        const saveChatId = String(env.TG_SAVE_CHAT_ID || env.TG_CHAT_ID || "").trim();
        const saveToken = cleanToken(env.TG_SAVE_BOT_TOKEN) || token;
        if (!saveChatId) {
          await answer("Set TG_SAVE_CHAT_ID di Worker Cloudflare dulu.", true);
        } else if (!cqChat?.id || !cqMsg?.message_id) {
          await answer("Pesan sumber tidak ditemukan.", true);
        } else {
          const cp = await tgCall(saveToken, "copyMessage", {
            chat_id: saveChatId,
            from_chat_id: cqChat.id,
            message_id: cqMsg.message_id,
          });
          if (cp?.ok) {
            await answer("❤️ Disimpan ke channel Scroll Fap!");
          } else {
            await answer(`Gagal simpan: ${cp?.description || "cek akses admin bot"}`, true);
          }
        }
      } else if (data.startsWith("sva:")) {
        const [, startStr, countStr] = data.split(":");
        const firstId = parseInt(startStr || "", 10);
        const count = Math.max(1, Math.min(100, parseInt(countStr || "1", 10) || 1));
        const saveChatId = String(env.TG_SAVE_CHAT_ID || env.TG_CHAT_ID || "").trim();
        const saveToken = cleanToken(env.TG_SAVE_BOT_TOKEN) || token;
        if (!saveChatId) {
          await answer("Set TG_SAVE_CHAT_ID di Worker Cloudflare dulu.", true);
        } else if (!cqChat?.id || !Number.isFinite(firstId) || firstId <= 0) {
          await answer("Album sumber tidak ditemukan.", true);
        } else {
          const ids = Array.from({ length: count }, (_, i) => firstId + i);
          const cp = await tgCall(saveToken, "copyMessages", {
            chat_id: saveChatId,
            from_chat_id: cqChat.id,
            message_ids: ids,
          });
          if (cp?.ok) {
            await answer(`❤️ Seluruh album (${ids.length} media) disimpan ke Scroll Fap Save!`);
          } else {
            await answer(`Gagal simpan album: ${cp?.description || "cek akses admin bot"}`, true);
          }
        }
      } else if (data === "wopen" || data.startsWith("wp:")) {
        const targetDm = cq.from?.id || cqChat?.id;
        const sourceText = cqMsg?.reply_to_message?.caption || cqMsg?.reply_to_message?.text || cqMsg?.caption || cqMsg?.text || "";
        // Always parse full caption text when available so legacy wp: buttons still group into Grup / Member (paired) / Kreator.
        const parsedFromText = parseWatchCategoriesFromPostText(sourceText);
        const parsedTotal = parsedFromText.groups.length + parsedFromText.members.length + parsedFromText.creators.length;
        const cats = parsedTotal > 0
          ? parsedFromText
          : data.startsWith("wp:")
            ? {
                groups: [],
                members: data.slice(3).split("|").map((s) => s.trim()).filter((s) => s.length >= 2),
                creators: [],
              }
            : parsedFromText;
        const total = cats.groups.length + cats.members.length + cats.creators.length;
        if (total === 0) {
          await answer("Tidak ada tag grup/member/kreator yang terdeteksi pada post ini.", true);
        } else {
          const prefs = await loadPrefs(env);
          let replyToCopiedId = undefined;
          let copiedRange = null;
          const albumRange = extractAlbumRangeFromMarkup(cqMsg?.reply_markup);
          if (cqChat?.id && targetDm) {
            if (albumRange) {
              const ids = Array.from({ length: albumRange.count }, (_, i) => albumRange.firstId + i);
              const cpAlbum = await tgCall(token, "copyMessages", {
                chat_id: targetDm,
                from_chat_id: cqChat.id,
                message_ids: ids,
              });
              if (cpAlbum?.ok && Array.isArray(cpAlbum.result) && cpAlbum.result[0]?.message_id) {
                replyToCopiedId = cpAlbum.result[0].message_id;
                copiedRange = { firstId: replyToCopiedId, count: cpAlbum.result.length };
              }
            } else if (cqMsg?.message_id) {
              const cpSingle = await tgCall(token, "copyMessage", {
                chat_id: targetDm,
                from_chat_id: cqChat.id,
                message_id: cqMsg.message_id,
              });
              if (cpSingle?.ok && cpSingle.result?.message_id) {
                replyToCopiedId = cpSingle.result.message_id;
                copiedRange = { firstId: replyToCopiedId, count: 1 };
              }
            }
          }
          const kb = buildWatchPickerKeyboard(cats, prefs, copiedRange);
          const sent = await tgCall(token, "sendMessage", {
            chat_id: targetDm,
            text: [
              "<b>⭐ Watch Picker</b>",
              "Centang beberapa item lalu klik <b>💾 Simpan Pilihan</b>.",
              "<i>(Item bertanda ✅ sudah ada di watchlist)</i>",
            ].join("\n"),
            parse_mode: "HTML",
            ...(replyToCopiedId
              ? { reply_parameters: { message_id: replyToCopiedId, allow_sending_without_reply: true } }
              : {}),
            reply_markup: { inline_keyboard: kb },
          });
          if (sent?.ok) {
            const botUsername = String(env.TG_RADAR_BOT_USERNAME || "ScrollFapRadarBot").replace(/^@/, "");
            await tgCall(token, "answerCallbackQuery", {
              callback_query_id: cqId,
              url: `https://t.me/${botUsername}`,
            });
          } else {
            await answer("Mulai DM @ScrollFapRadarBot dulu lalu coba lagi.", true);
          }
        }
      } else if (data.startsWith("wt:")) {
        const rows = cqMsg?.reply_markup?.inline_keyboard;
        if (Array.isArray(rows) && cqChat?.id && cqMsg?.message_id) {
          const nextRows = rows.map((row) =>
            row.map((btn) => {
              if (btn.callback_data !== data) return btn;
              const isChecked = String(btn.text || "").startsWith("✅");
              const label = String(btn.text || "").replace(/^[✅⬜]\s*/, "");
              return { ...btn, text: `${isChecked ? "⬜" : "✅"} ${label}` };
            }),
          );
          await tgCall(token, "editMessageReplyMarkup", {
            chat_id: cqChat.id,
            message_id: cqMsg.message_id,
            reply_markup: { inline_keyboard: nextRows },
          });
          await answer("");
        } else {
          await answer("Tombol tidak ditemukan.", true);
        }
      } else if (data === "ws" || data.startsWith("ws:")) {
        const rangeSuffix = data.startsWith("ws:") ? data.slice(3) : "";
        const items = parsePickerStateFromMarkup(cqMsg?.reply_markup);
        if (items.length === 0) {
          await answer("Daftar pilihan kosong.", true);
        } else {
          const prefs = await loadPrefs(env);
          const mapKey = {
            groups: "watchGroups",
            members: "watchMembers",
            creators: "watchCreators",
          };
          const sectionLabel = {
            groups: "Grup",
            members: "Member",
            creators: "Kreator",
          };
          const added = [];
          const removed = [];
          for (const it of items) {
            const k = mapKey[it.section];
            const list = Array.isArray(prefs[k]) ? [...prefs[k]] : [];
            const itemNorm = it.label.toLowerCase();
            const itemParts = splitAliasEntry(it.label);
            const matchIdx = list.findIndex((x) => {
              const xn = x.toLowerCase();
              if (xn === itemNorm) return true;
              const xParts = splitAliasEntry(x);
              return itemParts.some((p) => xParts.includes(p));
            });
            if (it.checked && matchIdx === -1) {
              list.push(it.label);
              added.push(`${it.label} (${sectionLabel[it.section]})`);
            } else if (!it.checked && matchIdx !== -1) {
              list.splice(matchIdx, 1);
              removed.push(`${it.label} (${sectionLabel[it.section]})`);
            }
            prefs[k] = normalizeWatchList(list);
          }
          prefs.watchlist = buildFlatWatchlist(prefs.watchGroups, prefs.watchMembers, prefs.watchCreators);
          const changed = added.length > 0 || removed.length > 0;
          const saved = changed ? await savePrefs(env, prefs) : true;
          if (!saved) {
            await answer("Gagal menyimpan RADAR_PREFS.", true);
          } else {
            await deleteCopiedMediaRange(token, cqChat?.id, rangeSuffix, cqMsg?.reply_to_message?.message_id);
            const summary = ["<b>✅ Watchlist diperbarui!</b>"];
            if (added.length > 0) summary.push(`➕ Ditambah: ${escapeHtml(added.join(", "))}`);
            if (removed.length > 0) summary.push(`➖ Dihapus: ${escapeHtml(removed.join(", "))}`);
            if (!changed) summary.push("<i>Tidak ada perubahan.</i>");
            summary.push("", formatGroupedTagsText(prefs), "", "<i>🧹 Otomatis terhapus dalam 10 detik...</i>");
            await tgCall(token, "editMessageText", {
              chat_id: cqChat.id,
              message_id: cqMsg.message_id,
              text: summary.join("\n"),
              parse_mode: "HTML",
              disable_web_page_preview: true,
              reply_markup: {
                inline_keyboard: [[{ text: "✖ Tutup", callback_data: "del" }]],
              },
            });
            await answer(changed ? "✅ Watchlist disimpan!" : "Tidak ada perubahan.");
            if (ctx && typeof ctx.waitUntil === "function" && cqChat?.id && cqMsg?.message_id) {
              ctx.waitUntil(
                new Promise((resolve) => setTimeout(resolve, 10000)).then(() =>
                  tgCall(token, "deleteMessage", {
                    chat_id: cqChat.id,
                    message_id: cqMsg.message_id,
                  }).catch(() => {}),
                ),
              );
            }
          }
        }
      } else if (data === "wr") {
        const srcText = cqMsg?.reply_to_message?.caption || cqMsg?.reply_to_message?.text || "";
        const cats = parseWatchCategoriesFromPostText(srcText);
        const total = cats.groups.length + cats.members.length + cats.creators.length;
        if (total === 0) {
          await answer("Data media sumber tidak ditemukan.", true);
        } else {
          const prefs = await loadPrefs(env);
          const kb = buildWatchPickerKeyboard(cats, prefs);
          await tgCall(token, "editMessageText", {
            chat_id: cqChat.id,
            message_id: cqMsg.message_id,
            text: [
              "<b>⭐ Watch Picker</b>",
              "Centang beberapa item lalu klik <b>💾 Simpan Pilihan</b>.",
              "<i>(Item bertanda ✅ sudah ada di watchlist)</i>",
            ].join("\n"),
            parse_mode: "HTML",
            reply_markup: { inline_keyboard: kb },
          });
          await answer("Kembali ke pilihan.");
        }
      } else if (data === "noop") {
        await answer("Pilih item di bawah label ini.");
      } else if (data.startsWith("wla:")) {
        const additions = data
          .slice(4)
          .split("|")
          .map((s) => s.trim().toLowerCase())
          .filter((s) => s.length >= 2);
        if (additions.length === 0) {
          await answer("Daftar tidak valid.", true);
        } else {
          const prefs = await loadPrefs(env);
          let addedCount = 0;
          for (const a of additions) {
            const exists = (prefs.watchlist || []).includes(a);
            if (!exists) {
              if (KNOWN_KPOP_GROUPS_RE.test(a)) {
                prefs.watchGroups = normalizeWatchList([...(prefs.watchGroups || []), a]);
              } else {
                prefs.watchMembers = normalizeWatchList([...(prefs.watchMembers || []), a]);
              }
              addedCount++;
            }
          }
          prefs.watchlist = buildFlatWatchlist(prefs.watchGroups, prefs.watchMembers, prefs.watchCreators);
          const saved = addedCount === 0 ? true : await savePrefs(env, prefs);
          await answer(
            !saved
              ? "Gagal menyimpan RADAR_PREFS."
              : addedCount === 0
                ? "Semua aktor sudah ada di watchlist."
                : `⭐ ${addedCount} aktor ditambahkan ke watchlist!`,
            !saved,
          );
        }
      } else if (data === "del" || data.startsWith("del:")) {
        const rangeSuffix = data.startsWith("del:") ? data.slice(4) : "";
        await deleteCopiedMediaRange(token, cqChat?.id, rangeSuffix, cqMsg?.reply_to_message?.message_id);
        if (cqChat?.id && cqMsg?.message_id) {
          await tgCall(token, "deleteMessage", { chat_id: cqChat.id, message_id: cqMsg.message_id });
        }
        await answer("Ditutup & media dihapus.");
      } else if (data.startsWith("wl:")) {
        const term = data.slice(3).trim().toLowerCase();
        if (term.length < 2) {
          await answer("Tag tidak valid.", true);
        } else {
          const prefs = await loadPrefs(env);
          const already = (prefs.watchlist || []).includes(term);
          if (!already) {
            if (KNOWN_KPOP_GROUPS_RE.test(term)) {
              prefs.watchGroups = normalizeWatchList([...(prefs.watchGroups || []), term]);
            } else {
              prefs.watchMembers = normalizeWatchList([...(prefs.watchMembers || []), term]);
            }
            prefs.watchlist = buildFlatWatchlist(prefs.watchGroups, prefs.watchMembers, prefs.watchCreators);
          }
          const saved = already ? true : await savePrefs(env, prefs);
          await answer(
            !saved
              ? "Gagal menyimpan RADAR_PREFS."
              : already
                ? `⭐ "${term}" sudah ada di watchlist.`
                : `⭐ "${term}" ditambahkan ke watchlist!`,
            !saved,
          );
        }
      } else if (data.startsWith("rf:")) {
        const parts = data.split(":");
        const hostSlug = parts[1] || "";
        const postId = parts.slice(2).join(":");
        const host =
          hostSlug === "fk" ? "idolfake.org" : hostSlug === "if" ? "idolfap.com" : hostSlug;
        if (!host || !postId) {
          await answer("ID post tidak valid.", true);
        } else {
          const r = await dispatchWorkflow(env, { refresh_post: `${host}:${postId}` });
          await answer(
            r.ok
              ? "🔄 Refresh statistik dipicu (~30–60 dtk)."
              : `Gagal memicu refresh (HTTP ${r.status || "?"}).`,
            !r.ok,
          );
        }
      } else if (data === "jobstat") {
        const runs = await loadRecentRuns(env);
        const runningArch = runs.find((r) => r.status === "in_progress" && /backfill/i.test(r.name || ""));
        const activeRadar = runs.find((r) => r.status === "in_progress" && /radar/i.test(r.name || ""));
        const queuedCount = runs.filter((r) => ["pending", "queued", "waiting"].includes(r.status)).length;
        if (runningArch) {
          await answer("🟡 Masih antre — Arsip Old Media sedang berjalan. Tunggu sampai selesai (jangan /check ulang).", true);
        } else if (activeRadar) {
          await answer("🔵 Runner Radar sedang berjalan — bar akan update otomatis sebentar lagi.");
        } else if (queuedCount > 0) {
          await answer(`🟡 Ada ${queuedCount} job sedang antre menyiapkan runner.`);
        } else {
          await answer("🟢 Tidak ada job berjalan/antre — silakan kirim /jobs untuk detail.");
        }
      } else {
        await answer("Aksi tidak dikenal.");
      }
      return new Response("ok", { status: 200 });
    }

    const msg = update?.message || update?.channel_post;
    if (!msg || !msg.text) return new Response("ok", { status: 200 });

    const allowed = await isAuthorized(token, targetChatId, controlChatId, msg);
    if (!allowed) return new Response("ok", { status: 200 });

    const raw = String(msg.text || "").trim();
    const m = raw.match(/^\/([a-z]+)(?:@\w+)?(?:\s+([\s\S]*))?$/i);
    if (!m) return new Response("ok", { status: 200 });

    const cmd = m[1].toLowerCase();
    const arg = (m[2] || "").trim();
    const replyChatId = msg.chat.id;
    let reply = "";

    if (cmd === "help" || (cmd === "start" && !arg)) {
      reply = buildHelpText();
    } else if (cmd === "start" && arg) {
      if (arg.startsWith("sva_")) {
        const [, absChat, firstStr, countStr] = arg.split("_");
        const firstId = parseInt(firstStr || "", 10);
        const count = Math.max(1, Math.min(100, parseInt(countStr || "1", 10) || 1));
        const saveChatId = String(env.TG_SAVE_CHAT_ID || env.TG_CHAT_ID || "").trim();
        const saveToken = cleanToken(env.TG_SAVE_BOT_TOKEN) || token;
        if (!saveChatId) {
          reply = "⚠️ Set <code>TG_SAVE_CHAT_ID</code> di Worker Cloudflare dulu.";
        } else if (!/^\d+$/.test(absChat || "") || !Number.isFinite(firstId) || firstId <= 0) {
          reply = "⚠️ Link simpan album tidak valid.";
        } else {
          const ids = Array.from({ length: count }, (_, i) => firstId + i);
          const cp = await tgCall(saveToken, "copyMessages", {
            chat_id: saveChatId,
            from_chat_id: `-${absChat}`,
            message_ids: ids,
          });
          reply = cp?.ok
            ? `❤️ Seluruh album (<b>${ids.length} media</b>) disimpan ke <b>Scroll Fap Save</b>!`
            : `⚠️ Gagal simpan album: ${escapeHtml(cp?.description || "cek akses admin bot")}`;
        }
      } else if (arg.startsWith("wl_")) {
        const term = arg.slice(3).replace(/_/g, " ").trim().toLowerCase();
        if (term.length < 2) {
          reply = "⚠️ Tag tidak valid.";
        } else {
          const prefs = await loadPrefs(env);
          const already = (prefs.watchlist || []).includes(term);
          if (!already) {
            if (KNOWN_KPOP_GROUPS_RE.test(term)) {
              prefs.watchGroups = normalizeWatchList([...(prefs.watchGroups || []), term]);
            } else {
              prefs.watchMembers = normalizeWatchList([...(prefs.watchMembers || []), term]);
            }
            prefs.watchlist = buildFlatWatchlist(prefs.watchGroups, prefs.watchMembers, prefs.watchCreators);
          }
          const saved = already ? true : await savePrefs(env, prefs);
          reply = !saved
            ? "⚠️ Gagal menyimpan <code>RADAR_PREFS</code>."
            : already
              ? `⭐ <b>${escapeHtml(term)}</b> sudah ada di watchlist.`
              : `⭐ <b>${escapeHtml(term)}</b> ditambahkan ke watchlist!`;
        }
      } else if (arg.startsWith("rf_")) {
        const [, hostSlug, postId] = arg.split("_");
        const host = hostSlug === "fk" ? "idolfake.org" : hostSlug === "if" ? "idolfap.com" : "";
        if (!host || !postId) {
          reply = "⚠️ Link refresh tidak valid.";
        } else {
          const r = await dispatchWorkflow(env, { refresh_post: `${host}:${postId}` });
          reply = r.ok
            ? `🔄 Refresh statistik <code>${escapeHtml(host)} #${escapeHtml(postId)}</code> dipicu (~30–60 dtk).`
            : `⚠️ Gagal memicu refresh (HTTP ${r.status || "?"}).`;
        }
      } else if (arg === "wp") {
        // Silent landing when redirected from ⭐ Watch button (picker message is already sent).
        reply = "";
      } else {
        reply = buildHelpText();
      }
    } else if (cmd === "tags" || cmd === "watchlist") {
      const prefs = await loadPrefs(env);
      reply = formatGroupedTagsText(prefs);
    } else if (cmd === "watch" || cmd === "addtag") {
      const additions = arg
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter((s) => s.length >= 2);
      if (additions.length === 0) {
        reply = "Contoh: <code>/watch chaewon, minju</code>";
      } else {
        const prefs = await loadPrefs(env);
        for (const a of additions) {
          const isAllCaps = a.length >= 2 && a === a.toUpperCase() && /[A-Z]/.test(a);
          if (KNOWN_KPOP_GROUPS_RE.test(a) || isAllCaps) {
            prefs.watchGroups = normalizeWatchList([...(prefs.watchGroups || []), a]);
          } else {
            prefs.watchMembers = normalizeWatchList([...(prefs.watchMembers || []), a]);
          }
        }
        prefs.watchlist = buildFlatWatchlist(prefs.watchGroups, prefs.watchMembers, prefs.watchCreators);
        const saved = await savePrefs(env, prefs);
        reply = saved
          ? `✅ Watchlist diperbarui!\n\n${formatGroupedTagsText(prefs)}`
          : "⚠️ Gagal menyimpan ke GitHub Variable <code>RADAR_PREFS</code> (cek izin <code>GH_TOKEN</code>).";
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
        const prefs = await loadPrefs(env);
        const filterOut = (list) =>
          (Array.isArray(list) ? list : []).filter((entry) => {
            const parts = splitAliasEntry(entry);
            return !removals.has(entry.toLowerCase()) && !parts.some((p) => removals.has(p));
          });
        prefs.watchGroups = filterOut(prefs.watchGroups);
        prefs.watchMembers = filterOut(prefs.watchMembers);
        prefs.watchCreators = filterOut(prefs.watchCreators);
        prefs.watchlist = buildFlatWatchlist(prefs.watchGroups, prefs.watchMembers, prefs.watchCreators);
        const saved = await savePrefs(env, prefs);
        reply = saved
          ? `🗑 Watchlist diperbarui!\n\n${formatGroupedTagsText(prefs)}`
          : "⚠️ Gagal menyimpan ke GitHub Variable <code>RADAR_PREFS</code> (cek izin <code>GH_TOKEN</code>).";
      }
    } else if (cmd === "mode") {
      if (/^(?:filter|tag|tags|watchlist)$/i.test(arg)) {
        const prefs = await loadPrefs(env);
        prefs.mode = "filter";
        const saved = await savePrefs(env, prefs);
        reply = saved
          ? "🎯 Mode diubah ke <b>Filter Tag/Idol</b> (hanya kirim yang cocok watchlist)."
          : "⚠️ Gagal menyimpan ke GitHub Variable <code>RADAR_PREFS</code>.";
      } else if (/^(?:all|semua)$/i.test(arg)) {
        const prefs = await loadPrefs(env);
        prefs.mode = "all";
        const saved = await savePrefs(env, prefs);
        reply = saved
          ? "📢 Mode diubah ke <b>Semua Postingan</b> (unlock, lock, unpublik)."
          : "⚠️ Gagal menyimpan ke GitHub Variable <code>RADAR_PREFS</code>.";
      } else {
        reply = "Gunakan: <code>/mode all</code> atau <code>/mode filter</code>";
      }
    } else if (cmd === "unpublic") {
      if (/^(?:off|hide|sembunyi|0|false)$/i.test(arg)) {
        const prefs = await loadPrefs(env);
        prefs.hideUnpublic = true;
        const saved = await savePrefs(env, prefs);
        reply = saved
          ? "🙈 Postingan <b>Unpublik</b> sekarang <b>disembunyikan</b> (tidak akan dikirim ke IF/FK/SR)."
          : "⚠️ Gagal menyimpan ke GitHub Variable <code>RADAR_PREFS</code>.";
      } else if (/^(?:on|show|tampil|1|true)$/i.test(arg)) {
        const prefs = await loadPrefs(env);
        prefs.hideUnpublic = false;
        const saved = await savePrefs(env, prefs);
        reply = saved
          ? "👁‍🗨 Postingan <b>Unpublik</b> sekarang <b>ditampilkan</b> kembali."
          : "⚠️ Gagal menyimpan ke GitHub Variable <code>RADAR_PREFS</code>.";
      } else {
        reply = "Gunakan: <code>/unpublic off</code> (sembunyikan) atau <code>/unpublic on</code> (tampilkan)";
      }
    } else if (cmd === "check" || cmd === "sync") {
      await dispatchWithProgress(env, token, replyChatId, "<b>🔍 Mengecek Postingan Baru</b>");
      reply = "";
    } else if (cmd === "digest") {
      const rawHours = parseInt(arg || "24", 10);
      const hours = Number.isFinite(rawHours) ? Math.max(1, Math.min(336, rawHours)) : 24;
      await dispatchWithProgress(env, token, replyChatId, `<b>📊 Menyiapkan Digest ${hours} Jam</b>`, {
        send_digest: "true",
        digest_hours: String(hours),
      });
      reply = "";
    } else if (cmd === "jobs" || cmd === "queue") {
      const runs = await loadRecentRuns(env);
      if (runs.length === 0) {
        reply = "ℹ️ Tidak ada data job GitHub Actions (cek <code>GH_TOKEN</code>).";
      } else {
        const mapStatus = (run) => {
          const st = run.status === "completed" ? run.conclusion : run.status;
          if (st === "in_progress") return { icon: "🔵", label: "Berjalan" };
          if (st === "pending" || st === "queued" || st === "waiting") return { icon: "🟡", label: "Antre (Pending)" };
          if (st === "requested") return { icon: "🟡", label: "Diminta" };
          if (st === "success") return { icon: "🟢", label: "Selesai" };
          if (st === "failure" || st === "timed_out") return { icon: "🔴", label: st === "timed_out" ? "Timeout" : "Gagal" };
          if (st === "cancelled") return { icon: "🟠", label: "Dibatalkan" };
          if (st === "skipped") return { icon: "⚪", label: "Dilewati" };
          return { icon: "⚪", label: String(st || "unknown") };
        };
        const shortName = (name) => {
          const s = String(name || "Workflow");
          if (/backfill archive/i.test(s)) return "Arsip Old Media";
          if (/scroll fap radar/i.test(s)) return "Radar (IF/FK/SR)";
          if (/backfill edit/i.test(s)) return "Backfill Edit";
          return s;
        };
        const mapEvent = (ev) => (ev === "schedule" ? "cron" : ev === "workflow_dispatch" ? "manual" : String(ev || ""));
        const pendingCount = runs.filter((r) => ["pending", "queued", "waiting"].includes(r.status)).length;
        const cancelledCount = runs.filter((r) => r.conclusion === "cancelled").length;
        const runningArch = runs.find((r) => r.status === "in_progress" && /backfill archive/i.test(r.name || ""));
        const runningEdit = runs.find((r) => r.status === "in_progress" && /backfill edit/i.test(r.name || ""));
        const lines = ["<b>⚙️ Antrean &amp; Status Job Terbaru</b>", ""];
        if (runningArch) {
          lines.push("<blockquote>⚠️ <b>Arsip Old Media</b> sedang berjalan — job Radar ikut antre (1 grup antrean agar <code>state.json</code> tidak bentrok).</blockquote>", "");
        } else if (runningEdit) {
          lines.push("<blockquote>🔵 <b>Backfill Edit</b> sedang memperbarui pesan lama di IF/FK/SR. Job <b>Radar</b> tetap jalan normal secara terpisah.</blockquote>", "");
        } else if (pendingCount > 0 && cancelledCount >= 2) {
          lines.push("<blockquote>💡 Banyak run 🟠 <b>Dibatalkan</b> karena job sebelumnya masih berjalan (GitHub hanya simpan 1 job antre per grup).</blockquote>", "");
        }
        for (const run of runs) {
          const { icon, label } = mapStatus(run);
          const created = run.created_at ? formatWibTime(new Date(run.created_at)).slice(-12) : "-";
          const ev = mapEvent(run.event);
          const title = escapeHtml(shortName(run.name));
          const linked = run.html_url ? `<a href="${escapeHtml(run.html_url)}">${title}</a>` : title;
          let dur = "";
          if (run.run_started_at) {
            const startMs = Date.parse(run.run_started_at);
            const endMs = run.status === "completed" && run.updated_at ? Date.parse(run.updated_at) : Date.now();
            if (Number.isFinite(startMs) && endMs >= startMs) {
              const sec = Math.round((endMs - startMs) / 1000);
              dur = sec >= 60 ? ` · ${Math.floor(sec / 60)}m${sec % 60}d` : ` · ${sec}d`;
            }
          }
          lines.push(`${icon} <b>${label}</b> — ${linked}\n    <code>${escapeHtml(created)}${dur}</code>${ev ? ` · <i>${escapeHtml(ev)}</i>` : ""}`);
        }
        reply = lines.join("\n");
      }
    } else if (cmd === "archive") {
      const parts = arg.split(/\s+/).filter(Boolean);
      const sub = (parts[0] || "status").toLowerCase();
      if (sub === "status") {
        const state = await loadNotifierState(env);
        const arch = state?.archive && typeof state.archive === "object" ? state.archive : null;
        if (!arch || Object.keys(arch).length === 0) {
          reply = [
            "📦 <b>Status Arsip Old Media</b>",
            "<i>Belum ada ringkasan arsip tersimpan di state.</i>",
            "",
            "Mulai tarik arsip:",
            "<code>/archive both 2 5</code>",
            "<code>/archive idolfap 2 5 60</code>",
          ].join("\n");
        } else {
          const lines = ["📦 <b>Status Arsip Old Media</b>"];
          for (const [k, v] of Object.entries(arch)) {
            if (v && typeof v === "object") {
              const p = v.lastPage ?? v.page ?? "-";
              const c = v.sentCount ?? v.totalSent ?? "-";
              lines.push(`• <b>${escapeHtml(k)}</b>: hal terakhir <code>${escapeHtml(p)}</code> · terkirim <code>${escapeHtml(c)}</code>`);
            } else {
              lines.push(`• <b>${escapeHtml(k)}</b>: <code>${escapeHtml(String(v))}</code>`);
            }
          }
          lines.push("", "<i>Contoh:</i> <code>/archive idolfake 6 10</code>");
          reply = lines.join("\n");
        }
      } else {
        const siteMap = {
          both: "both",
          all: "both",
          if: "idolfap.com",
          idolfap: "idolfap.com",
          "idolfap.com": "idolfap.com",
          fk: "idolfake.org",
          idolfake: "idolfake.org",
          "idolfake.org": "idolfake.org",
        };
        const site = siteMap[sub];
        const pageFrom = parseInt(parts[1] || "", 10);
        const pageTo = parseInt(parts[2] || String(pageFrom || ""), 10);
        const maxPosts = parseInt(parts[3] || "60", 10);
        if (!site || !Number.isFinite(pageFrom) || pageFrom < 1 || !Number.isFinite(pageTo) || pageTo < pageFrom) {
          reply = "Format: <code>/archive &lt;both|idolfap|idolfake&gt; &lt;dari&gt; &lt;sampai&gt; [max]</code>\nContoh: <code>/archive both 2 5 60</code>";
        } else {
          const safeTo = Math.min(pageTo, pageFrom + 9);
          await dispatchWithProgress(
            env,
            token,
            replyChatId,
            `📦 <b>Backfill Old Media (${escapeHtml(site)} · hal ${pageFrom}–${safeTo})</b>`,
            {
              site,
              page_from: String(pageFrom),
              page_to: String(safeTo),
              max_posts: String(Math.max(1, Math.min(200, Number.isFinite(maxPosts) ? maxPosts : 60))),
              reset_channel: "false",
            },
            "backfill-archive.yml",
          );
          reply = "";
        }
      }
    } else if (cmd === "stats") {
      const state = await loadNotifierState(env);
      const rawHours = Number(String(arg || "").trim());
      const hours = Number.isFinite(rawHours) && rawHours > 0 ? Math.min(720, Math.round(rawHours)) : 24;
      reply = buildStatsText(state, hours, new Date());
    } else if (cmd === "status") {
      const [prefs, state] = await Promise.all([loadPrefs(env), loadNotifierState(env)]);
      reply = buildStatusText(prefs, state);
    }

    if (reply) {
      await tgCall(token, "sendMessage", {
        chat_id: replyChatId,
        text: reply,
        parse_mode: "HTML",
        disable_web_page_preview: true,
      });
    }

    // Always return 200 so Telegram doesn't retry endlessly.
    return new Response("ok", { status: 200 });
  },

  // Cloudflare Cron Trigger: fires ON TIME (no GitHub cron delay/skip), plus heartbeat & optional daily digest.
  async scheduled(event, env, ctx) {
    const task = async () => {
      const recentRuns = await loadRecentRuns(env);
      const archRunning = recentRuns.some((run) => run.status === "in_progress" && /backfill archive/i.test(run.name || ""));
      if (archRunning) {
        console.log("scheduled dispatch skipped: backfill workflow currently in_progress");
      } else {
        const r = await dispatchWorkflow(env);
        if (!r.ok) console.error("scheduled dispatch failed:", r.status, r.error);
      }

      // Optional daily digest via env DIGEST_HOUR_UTC (e.g. "14" for 21:00 WIB)
      if (env.DIGEST_HOUR_UTC !== undefined && String(env.DIGEST_HOUR_UTC).trim() !== "") {
        const targetHour = parseInt(String(env.DIGEST_HOUR_UTC).trim(), 10);
        const now = new Date(event?.scheduledTime || Date.now());
        if (Number.isFinite(targetHour) && now.getUTCHours() === targetHour && now.getUTCMinutes() < 5) {
          await dispatchWorkflow(env, { send_digest: "true", digest_hours: "24" });
        }
      }

      // Heartbeat alert if notifier state hasn't updated for > 45 minutes
      const alertToken = cleanToken(env.TG_ALERT_BOT_TOKEN);
      const alertChatId = String(env.TG_ALERT_CHAT_ID || "").trim();
      if (alertToken && alertChatId) {
        const state = await loadNotifierState(env);
        const lastRunMs = state?.lastRunAt ? Date.parse(state.lastRunAt) : 0;
        if (lastRunMs > 0 && Date.now() - lastRunMs > 45 * 60 * 1000) {
          const minsAgo = Math.round((Date.now() - lastRunMs) / 60000);
          await tgCall(alertToken, "sendMessage", {
            chat_id: alertChatId,
            text: `💓 <b>Heartbeat Alert — Scroll Fap Radar</b>\nState terakhir diperbarui <b>${minsAgo} menit lalu</b> (<code>${escapeHtml(formatWibTime(new Date(lastRunMs)))}</code>).\nCek GitHub Actions atau izin <code>GH_TOKEN</code>.`,
            parse_mode: "HTML",
            disable_web_page_preview: true,
          });
        }
      }
    };
    ctx.waitUntil(task());
  },
};
