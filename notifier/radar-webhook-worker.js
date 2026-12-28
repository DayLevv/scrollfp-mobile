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

async function loadPrefs(env) {
  const fallback = { mode: "all", watchlist: [], hideUnpublic: false };
  if (!env.GH_TOKEN || !env.GH_REPO) return fallback;
  const res = await fetch(`${GH_API_BASE}/repos/${env.GH_REPO}/actions/variables/${VAR_NAME}`, {
    headers: ghHeaders(env),
  });
  if (!res.ok) return fallback;
  try {
    const data = await res.json();
    const parsed = JSON.parse(data.value || "{}");
    return {
      mode: parsed.mode === "filter" ? "filter" : "all",
      watchlist: Array.isArray(parsed.watchlist)
        ? parsed.watchlist.map((s) => String(s).trim().toLowerCase()).filter(Boolean)
        : [],
      hideUnpublic: Boolean(parsed.hideUnpublic),
    };
  } catch {
    return fallback;
  }
}

async function savePrefs(env, prefs) {
  if (!env.GH_TOKEN || !env.GH_REPO) return false;
  const payload = JSON.stringify({
    mode: prefs.mode === "filter" ? "filter" : "all",
    watchlist: Array.isArray(prefs.watchlist) ? prefs.watchlist : [],
    hideUnpublic: Boolean(prefs.hideUnpublic),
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
    "<code>/status</code> — cek status site",
    "",
    "<i>⚡ Mode instan aktif (webhook).</i>",
  ].join("\n");
}

function buildStatusText(prefs, state) {
  const modeLabel = prefs.mode === "filter" ? "Filter Tag/Idol" : "Semua Postingan";
  const unpubLabel = prefs.hideUnpublic ? "Disembunyikan" : "Ditampilkan";
  const wl = prefs.watchlist || [];
  const lines = [
    "<b>📡 Status Scroll Fap Radar</b>",
    `Mode: <b>${modeLabel}</b> · Unpublik: <b>${unpubLabel}</b>`,
    `Watchlist (${wl.length}): ${wl.length ? escapeHtml(wl.join(", ")) : "<i>kosong</i>"}`,
    `Terakhir cek: <code>${state?.lastRunAt ? escapeHtml(formatWibTime(new Date(state.lastRunAt))) : "-"}</code>`,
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
  async fetch(request, env) {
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
      } else if (data.startsWith("wp:")) {
        const names = data
          .slice(3)
          .split("|")
          .map((s) => s.trim())
          .filter((s) => s.length >= 2);
        if (names.length === 0) {
          await answer("Daftar aktor kosong.", true);
        } else {
          const rows = names.map((n) => {
            const cb = `wl:${n.toLowerCase()}`;
            return [{ text: `⭐ ${n}`, callback_data: cb.slice(0, 64) }];
          });
          const allCb = `wla:${names.map((n) => n.toLowerCase()).join("|")}`;
          if (allCb.length <= 64) {
            rows.push([{ text: "⭐ Watch Semua", callback_data: allCb }]);
          }
          rows.push([{ text: "✖ Tutup", callback_data: "del" }]);
          const targetDm = cq.from?.id || cqChat?.id;
          const sent = await tgCall(token, "sendMessage", {
            chat_id: targetDm,
            text: "<b>⭐ Pilih Aktor / Idol untuk ditambahkan ke Watchlist:</b>",
            parse_mode: "HTML",
            reply_markup: { inline_keyboard: rows },
          });
          if (sent?.ok) {
            await answer("👆 Pilih aktor yang mau di-watch di DM @ScrollFapRadarBot!");
          } else {
            await answer(`Mulai DM @ScrollFapRadarBot dulu lalu coba lagi.`, true);
          }
        }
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
          const set = new Set(prefs.watchlist || []);
          let addedCount = 0;
          for (const a of additions) {
            if (!set.has(a)) {
              set.add(a);
              addedCount++;
            }
          }
          prefs.watchlist = [...set];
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
      } else if (data === "del") {
        if (cqChat?.id && cqMsg?.message_id) {
          await tgCall(token, "deleteMessage", { chat_id: cqChat.id, message_id: cqMsg.message_id });
        }
        await answer("Ditutup.");
      } else if (data.startsWith("wl:")) {
        const term = data.slice(3).trim().toLowerCase();
        if (term.length < 2) {
          await answer("Tag tidak valid.", true);
        } else {
          const prefs = await loadPrefs(env);
          const set = new Set(prefs.watchlist || []);
          const already = set.has(term);
          if (!already) set.add(term);
          prefs.watchlist = [...set];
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
          const set = new Set(prefs.watchlist || []);
          const already = set.has(term);
          if (!already) set.add(term);
          prefs.watchlist = [...set];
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
      } else {
        reply = buildHelpText();
      }
    } else if (cmd === "tags" || cmd === "watchlist") {
      const prefs = await loadPrefs(env);
      const wl = prefs.watchlist || [];
      reply = [
        `Mode: <b>${prefs.mode === "filter" ? "Filter Tag/Idol" : "Semua Postingan"}</b>`,
        `Unpublik: <b>${prefs.hideUnpublic ? "Disembunyikan" : "Ditampilkan"}</b>`,
        `Watchlist (${wl.length}): ${wl.length ? escapeHtml(wl.join(", ")) : "<i>kosong</i>"}`,
      ].join("\n");
    } else if (cmd === "watch" || cmd === "addtag") {
      const additions = arg
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter((s) => s.length >= 2);
      if (additions.length === 0) {
        reply = "Contoh: <code>/watch chaewon, minju</code>";
      } else {
        const prefs = await loadPrefs(env);
        const set = new Set(prefs.watchlist || []);
        for (const a of additions) set.add(a);
        prefs.watchlist = [...set];
        const saved = await savePrefs(env, prefs);
        reply = saved
          ? `✅ Watchlist diperbarui (${prefs.watchlist.length}):\n${escapeHtml(prefs.watchlist.join(", "))}\n\nMode: <b>${
              prefs.mode === "filter" ? "Filter Tag/Idol" : "Semua Postingan"
            }</b>`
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
        prefs.watchlist = (prefs.watchlist || []).filter((s) => !removals.has(s.toLowerCase()));
        const saved = await savePrefs(env, prefs);
        reply = saved
          ? `🗑 Watchlist sekarang (${prefs.watchlist.length}): ${
              prefs.watchlist.length ? escapeHtml(prefs.watchlist.join(", ")) : "<i>kosong</i>"
            }`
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
