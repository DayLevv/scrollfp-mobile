#!/usr/bin/env node
/**
 * Send clean status bubbles to the SF Update Sistem Telegram channel.
 * Usage:
 *   TG_RADAR_BOT_TOKEN=... TG_UPDATES_CHAT_ID=-100... node notifier/notify-update.mjs --stage doing --text "..."
 * Stages: doing | done | next
 */

function parseArgs(argv) {
  const out = { stage: "done", text: "" };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--stage" && argv[i + 1]) out.stage = argv[++i].toLowerCase();
    else if (argv[i] === "--text" && argv[i + 1]) out.text = argv[++i];
  }
  return out;
}

function cleanToken(raw) {
  return String(raw || "")
    .trim()
    .replace(/\s+/g, "")
    .replace(/^https?:\/\/api\.telegram\.org\/bot/i, "")
    .replace(/^bot(?=\d+:)/i, "");
}

const HEADERS = {
  doing: "🔧 <b>Sedang Dikerjakan</b>",
  done: "✅ <b>Update Selesai</b>",
  next: "⏭ <b>Langkah Selanjutnya</b>",
};

async function main() {
  const { stage, text } = parseArgs(process.argv.slice(2));
  const token = cleanToken(process.env.TG_RADAR_BOT_TOKEN || process.env.TG_BOT_TOKEN);
  const chatId = String(process.env.TG_UPDATES_CHAT_ID || process.env.TG_ALERT_CHAT_ID || "").trim();
  if (!token || !chatId || !text) {
    console.log("[notify-update] skipped (missing token, chatId, or text)");
    return;
  }
  const header = HEADERS[stage] || "ℹ️ <b>Info Update</b>";
  const body = String(text).replace(/\\n/g, "\n");
  const wib =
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
      .format(new Date())
      .replace(/\./g, ":") + " WIB";

  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text: `${header}\n${body}\n\n<i>🕒 ${wib}</i>`,
      parse_mode: "HTML",
      disable_web_page_preview: true,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) {
    console.error("[notify-update] failed:", res.status, data.description || "");
    process.exitCode = 1;
  } else {
    console.log("[notify-update] sent:", stage);
  }
}

main();
