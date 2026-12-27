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
 * - WEBHOOK_SECRET      : Matching secret_token passed to Telegram setWebhook
 *
 * GET /setup?secret=... -> helper endpoint to print setWebhook instructions (does not expose tokens).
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

async function dispatchWorkflow(env, inputs = {}) {
  if (!env.GH_TOKEN || !env.GH_REPO) return { ok: false, status: 0, error: "GH_TOKEN/GH_REPO belum diset" };
  const wfFile = env.GH_WORKFLOW || "post-notifier.yml";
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

function buildHelpText() {
  return [
    "<b>📡 Perintah Scroll Fap Radar</b>",
    "<code>/watch a, b</code> — tambah tag/idol",
    "<code>/unwatch a</code> — hapus tag/idol",
    "<code>/tags</code> — lihat mode &amp; watchlist",
    "<code>/mode all</code> — semua postingan",
    "<code>/mode filter</code> — hanya tag/idol",
    "<code>/unpublic on|off</code> — tampil/sembunyikan unpublik",
    "<code>/check</code> — paksa cek website sekarang",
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
      return new Response("Scroll Fap Radar Webhook OK", { status: 200 });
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

    if (cmd === "help" || cmd === "start") {
      reply = buildHelpText();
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
      const r = await dispatchWorkflow(env, { report_chat_id: String(replyChatId) });
      reply = r.ok
        ? "🔄 Mengecek <code>idolfap.com</code> &amp; <code>idolfake.org</code>... Hasilnya (ada / tidak ada post baru) akan masuk ±30–60 detik."
        : `⚠️ Gagal memicu workflow (HTTP ${r.status || "?"}). Pastikan izin <code>GH_TOKEN</code> sudah mencakup <b>Actions: Read and write</b>.`;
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

  // Cloudflare Cron Trigger: fires ON TIME (no GitHub cron delay/skip).
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(
      dispatchWorkflow(env).then((r) => {
        if (!r.ok) console.error("scheduled dispatch failed:", r.status, r.error);
      }),
    );
  },
};
